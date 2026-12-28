"""Фоновый сбор данных с роутера: устройства, онлайн/офлайн, трафик, расписания."""
import logging
import re
import threading
import time
from datetime import datetime

from .db import DB
from .oui import is_random
from .retention import cleanup
from .routers import Router

log = logging.getLogger("netmap.collector")
CLEANUP_EVERY = 6 * 3600   # секунд между чистками истории
HOSTNAME_MAX = 64
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]")


def clean_hostname(name: str | None) -> str:
    """Имя устройства задаёт кто угодно в Wi‑Fi: убираем управляющие и «невидимые» символы
    (в т.ч. смену направления текста) и обрезаем до HOSTNAME_MAX."""
    return _CONTROL.sub("", name or "").strip()[:HOSTNAME_MAX]


class Collector:
    def __init__(self, db: DB, router: Router, interval: float = 5.0, oui=None):
        self.db = db
        self.router = router
        self.interval = interval
        self.oui = oui   # OuiDB или None — для подписи производителя в событии «новое устройство»
        self._last_poll: float | None = None
        self._stop = threading.Event()
        self._last_cleanup = 0.0
        self.last_error: str | None = None
        self.router_info = None                            # RouterInfo или None
        self.rate: tuple[float, float] | None = None       # вся сеть сейчас, байт/с (загрузка, отдача)
        # apply_schedules вызывается и из потока опроса, и из HTTP-запросов
        self._sched_lock = threading.Lock()
        # Ошибки расписания, о которых уже написали в журнал: mac → текст.
        # Иначе при неподдерживаемой блокировке запись появлялась бы каждые 5 с.
        self._sched_errors: dict[str, str] = {}

    # ---------- цикл ----------
    def start(self) -> threading.Thread:
        t = threading.Thread(target=self._run, name="collector", daemon=True)
        t.start()
        return t

    def stop(self):
        self._stop.set()

    def _maybe_cleanup(self):
        """Чистка истории при запуске и затем раз в CLEANUP_EVERY секунд."""
        now = time.time()
        if now - self._last_cleanup < CLEANUP_EVERY:
            return
        self._last_cleanup = now
        try:
            cleanup(self.db, now)
        except Exception as e:  # чистка не должна останавливать сбор данных
            log.warning("Ошибка чистки истории: %s", e)

    def _run(self):
        while not self._stop.is_set():
            self._maybe_cleanup()
            try:
                self.poll()
                self.last_error = None
            except Exception as e:  # роутер недоступен и т.п. — не падаем
                if str(e) != self.last_error:
                    log.warning("Ошибка опроса роутера: %s", e)
                    self.db.event(time.time(), None, "error", f"Ошибка опроса роутера: {e}")
                self.last_error = str(e)
                self._last_poll = None
                self.rate = self.router_info = None
            self._stop.wait(self.interval)

    # ---------- один опрос ----------
    def poll(self, now: float | None = None):
        now = time.time() if now is None else now
        devices = self.router.get_devices()

        # Сколько секунд «покрывает» этот замер. Если ПК спал / программа не работала —
        # не выдумываем трафик за пропуск: берём не больше 3 интервалов.
        dt = 0.0 if self._last_poll is None else min(now - self._last_poll, self.interval * 3)
        self._last_poll = now
        hour = int(now // 3600 * 3600)

        with self.db.batch():
            self._store(devices, now, dt, hour)
        self.rate = (sum(d.down_bps for d in devices), sum(d.up_bps for d in devices))
        try:
            self.router_info = self.router.get_info()
        except Exception as e:   # состояние роутера — не повод терять список устройств
            log.debug("Состояние роутера не получено: %s", e)
            self.router_info = None
        self.apply_schedules(now)

    def _store(self, devices, now: float, dt: float, hour: int):
        seen = set()
        for d in devices:
            d.hostname = clean_hostname(d.hostname)
            seen.add(d.mac)
            row = self.db.one("SELECT online FROM devices WHERE mac=?", (d.mac,))
            if row is None:
                self.db.exec(
                    "INSERT INTO devices (mac, ip, hostname, conn, first_seen, last_seen, online, down_bps, up_bps)"
                    " VALUES (?,?,?,?,?,?,1,?,?)",
                    (d.mac, d.ip, d.hostname, d.conn, now, now, d.down_bps, d.up_bps))
                vendor = self.oui.vendor(d.mac) if self.oui else None
                extra = ", случайный MAC" if is_random(d.mac) else (f", {vendor}" if vendor else "")
                self.db.event(now, d.mac, "new", f"Новое устройство: {d.hostname or d.mac} ({d.ip}{extra})")
            else:
                if not row["online"]:
                    self.db.event(now, d.mac, "online", "в сети")
                self.db.exec(
                    "UPDATE devices SET ip=?, hostname=COALESCE(NULLIF(?, ''), hostname), conn=?,"
                    " last_seen=?, online=1, down_bps=?, up_bps=? WHERE mac=?",
                    (d.ip, d.hostname, d.conn, now, d.down_bps, d.up_bps, d.mac))
            if dt > 0:
                self.db.exec(
                    "INSERT INTO usage (mac, hour, down_bytes, up_bytes) VALUES (?,?,?,?)"
                    " ON CONFLICT(mac, hour) DO UPDATE SET"
                    " down_bytes = down_bytes + excluded.down_bytes, up_bytes = up_bytes + excluded.up_bytes",
                    (d.mac, hour, d.down_bps * dt, d.up_bps * dt))

        for row in self.db.query("SELECT mac FROM devices WHERE online=1"):
            if row["mac"] not in seen:
                self.db.exec("UPDATE devices SET online=0, down_bps=0, up_bps=0 WHERE mac=?", (row["mac"],))
                self.db.event(now, row["mac"], "offline", "вышло из сети")

    # ---------- расписания ----------
    def apply_schedules(self, now: float):
        """Включает/снимает блокировку по расписанию. Работает, пока программа запущена."""
        with self._sched_lock:
            dt = datetime.fromtimestamp(now)
            active: set[str] = set()
            for s in self.db.query("SELECT * FROM schedules WHERE enabled=1"):
                if schedule_active(s["days"], s["start"], s["end"], dt):
                    active.add(s["mac"])

            for d in self.db.query("SELECT mac, blocked, sched_block FROM devices"):
                mac = d["mac"]
                want = 1 if mac in active else 0
                if want == d["sched_block"]:
                    self._sched_errors.pop(mac, None)
                    continue
                try:
                    self.router.set_blocked(mac, bool(want or d["blocked"]))
                except Exception as e:  # не умеет (501) или роутер недоступен — попробуем на следующем опросе
                    text = str(e) if isinstance(e, NotImplementedError) else f"расписание: роутер не выполнил команду: {e}"
                    if self._sched_errors.get(mac) != text:
                        self._sched_errors[mac] = text
                        self.db.event(now, mac, "error", text)
                    continue
                self._sched_errors.pop(mac, None)
                self.db.exec("UPDATE devices SET sched_block=? WHERE mac=?", (want, mac))
                self.db.event(now, mac, "action",
                              "заблокировано по расписанию" if want else "расписание закончилось, доступ открыт")


def schedule_active(days: str, start: str, end: str, dt: datetime) -> bool:
    """Действует ли расписание в момент dt. Поддерживает интервалы через полночь (23:00–07:00):
    тогда утренняя часть относится к дню, в который интервал начался."""
    cur = dt.hour * 60 + dt.minute
    s = _minutes(start)
    e = _minutes(end)
    wd = dt.weekday()
    if s <= e:
        return str(wd) in days and s <= cur < e
    # через полночь
    if cur >= s:
        return str(wd) in days
    if cur < e:
        return str((wd - 1) % 7) in days
    return False


def _minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)
