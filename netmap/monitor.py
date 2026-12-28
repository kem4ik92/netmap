"""Наблюдение за интернетом: задержка, потери, обрывы — и оценка здоровья сети 0–100.

Проверка — обычное TCP-подключение к общедоступным DNS-серверам и к самому роутеру
(ping по ICMP требует прав администратора). Другие устройства сети не опрашиваются.
"""
import logging
import random
import socket
import statistics
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor

from .db import DB

log = logging.getLogger("netmap.monitor")

# Несколько независимых адресов: какой-то из них может быть закрыт у провайдера
TARGETS = [("77.88.8.8", 443), ("8.8.8.8", 443), ("1.1.1.1", 443)]
ROUTER_PORT = 80
TIMEOUT = 2.0
WINDOW = 15        # последних проверок для расчёта потерь (≈ 5 минут)
FAILS_TO_DOWN = 2  # подряд неудачных проверок, прежде чем поднимать тревогу


def tcp_ms(host: str, port: int, timeout: float = TIMEOUT) -> float | None:
    """Время подключения в мс или None, если не удалось."""
    t0 = time.perf_counter()
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return (time.perf_counter() - t0) * 1000
    except ConnectionRefusedError:   # порт закрыт, но адрес ответил — связь есть
        return (time.perf_counter() - t0) * 1000
    except OSError:
        return None


def real_probe(router_host: str):
    """probe() -> (время до каждого адреса в интернете, отвечает ли роутер)."""
    pool = ThreadPoolExecutor(max_workers=len(TARGETS) + 1, thread_name_prefix="probe")

    def probe():
        net = [pool.submit(tcp_ms, h, p) for h, p in TARGETS]
        router = pool.submit(tcp_ms, router_host, ROUTER_PORT)
        return [f.result() for f in net], router.result() is not None
    return probe


def mock_probe(outage=(180.0, 240.0)):
    """Тестовый режим: в сеть не ходим. Через 3 минуты — минутный «обрыв», чтобы показать тревогу."""
    start = time.time()

    def probe():
        if outage[0] <= time.time() - start < outage[1]:
            return [None] * 3, True
        return [None if random.random() < 0.01 else random.gauss(18, 3) + i * 4 for i in range(3)], True
    return probe


class Monitor:
    def __init__(self, db: DB, probe, traffic=lambda: None, interval: float = 20.0):
        """traffic() -> (загрузка, отдача) всей сети в байт/с или None, если роутер не отвечает."""
        self.db = db
        self.probe = probe
        self.traffic = traffic
        self.interval = interval
        self._stop = threading.Event()
        self._window: deque = deque(maxlen=WINDOW)
        self._fails = 0
        self._router_fails = 0
        self._last: float | None = None
        self.latency: float | None = None
        self.online: bool | None = None        # None — ещё не знаем
        self.router_ok: bool | None = None
        self.down_since: float | None = None
        self._first_fail: float | None = None

    def start(self):
        threading.Thread(target=self._run, name="monitor", daemon=True).start()

    def stop(self):
        self._stop.set()

    def _run(self):
        while not self._stop.is_set():
            try:
                self.check()
            except Exception:
                log.exception("Ошибка проверки интернета")
            self._stop.wait(self.interval)

    def check(self, now: float | None = None):
        times, router_ok = self.probe()
        now = time.time() if now is None else now
        if self._last is not None and now - self._last > self.interval * 5:
            # ПК спал: старые проверки ничего не говорят о том, что сейчас
            self._window.clear()
            self._fails = self._router_fails = 0
        self._last = now
        self._window.append(times)
        ok = [t for t in times if t is not None]
        self.latency = statistics.median(ok) if ok else None

        self._router_state(router_ok or bool(ok), now)   # интернет есть — значит, и роутер работает
        self._internet_state(bool(ok), now)

        rate = self.traffic()
        down, up = rate if rate else (None, None)
        self.db.exec("INSERT OR REPLACE INTO pulse (ts, latency, loss, down_bps, up_bps) VALUES (?,?,?,?,?)",
                     (int(now), self.latency, 0.0 if ok else 1.0, down, up))

    def _router_state(self, ok: bool, now: float):
        if ok:
            if self.router_ok is False:
                self.db.event(now, None, "info", "Роутер снова отвечает")
            self._router_fails, self.router_ok = 0, True
            return
        self._router_fails += 1
        if self._router_fails >= FAILS_TO_DOWN and self.router_ok is not False:
            self.router_ok = False
            self.db.event(now, None, "alert", "Роутер не отвечает")

    def _internet_state(self, ok: bool, now: float):
        if ok:
            if self.online is False and self.down_since:
                self.db.event(now, None, "info", f"Интернет вернулся, не было {duration(now - self.down_since)}")
            self._fails, self.online, self.down_since, self._first_fail = 0, True, None, None
            return
        if self._fails == 0:
            self._first_fail = now
        self._fails += 1
        if self._fails >= FAILS_TO_DOWN and self.online is not False:
            self.online, self.down_since = False, self._first_fail
            self.db.event(now, None, "alert", "Пропал интернет")

    def loss(self) -> float | None:
        """Доля потерянных проверок за окно. Адрес, который не ответил ни разу, пока отвечают
        другие, не считаем: он закрыт у провайдера, а не теряется."""
        rows = list(self._window)
        if not rows:
            return None
        cols = [c for c in zip(*rows) if any(t is not None for t in c)]
        if not cols:
            return 1.0
        cells = [t for c in cols for t in c]
        return sum(t is None for t in cells) / len(cells)

    def snapshot(self) -> dict:
        return {"online": self.online, "router_ok": self.router_ok, "latency_ms": self.latency,
                "loss": self.loss(), "down_since": self.down_since}

    def history(self, hours: int, now: float | None = None) -> list[dict]:
        """Точки для графика (не больше ~120), усреднённые по одинаковым отрезкам."""
        now = time.time() if now is None else now
        step = max(int(self.interval), hours * 3600 // 120)
        return self.db.query(
            "SELECT ts / ? * ? AS ts, AVG(latency) AS latency, AVG(loss) AS loss,"
            " AVG(down_bps) AS down, AVG(up_bps) AS up FROM pulse WHERE ts >= ? GROUP BY 1 ORDER BY 1",
            (step, step, int(now - hours * 3600)))


def duration(sec: float) -> str:
    m = int(sec // 60)
    if m < 1:
        return f"{int(sec)} с"
    if m < 60:
        return f"{m} мин"
    return f"{m // 60} ч {m % 60} мин"


def health(net: dict, router_error: str | None, info: dict | None, speed: dict | None, new_devices: int) -> dict:
    """Оценка 0–100: начинаем со 100 и вычитаем за каждую проблему. Возвращает и сами причины,
    чтобы было понятно, откуда взялось число."""
    if net["online"] is None:
        return {"score": None, "label": "Идёт проверка…", "issues": []}
    issues: list[dict] = []

    def minus(points: float, text: str):
        points = round(points)
        if points > 0:
            issues.append({"points": points, "text": text})

    if net["router_ok"] is False:
        minus(80, "Роутер не отвечает")
    elif net["online"] is False:
        minus(70, "Нет интернета")
    else:
        loss, lat = net["loss"] or 0, net["latency_ms"]
        minus(min(30, loss * 150), f"Потери связи: {loss * 100:.0f}%")
        if lat is not None and lat > 60:
            minus(min(20, (lat - 60) / 7 + 1), f"Высокая задержка: {lat:.0f} мс")
    if router_error and net["router_ok"] is not False:
        minus(15, "Нет данных от роутера: устройства и трафик не обновляются")
    info = info or {}
    if (info.get("cpu_pct") or 0) >= 85:
        minus(10, f"Процессор роутера загружен на {info['cpu_pct']:.0f}%")
    if (info.get("mem_pct") or 0) >= 90:
        minus(5, f"Память роутера занята на {info['mem_pct']:.0f}%")
    if (info.get("temp_c") or 0) >= 80:
        minus(10, f"Роутер горячий: {info['temp_c']:.0f} °C")
    if speed and speed.get("slow"):
        minus(15, "Скорость интернета ниже тарифа")
    if new_devices:
        minus(5, f"Незнакомые устройства: {new_devices}")

    issues.sort(key=lambda i: -i["points"])
    score = max(0, 100 - sum(i["points"] for i in issues))
    label = "Отлично" if score >= 90 else "Хорошо" if score >= 75 else "Есть проблемы" if score >= 50 else "Плохо"
    return {"score": score, "label": label, "issues": issues}
