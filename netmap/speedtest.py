"""Тест скорости интернета: по кнопке и по расписанию. Только стандартная библиотека.

По умолчанию — открытый сервис Cloudflare (speed.cloudflare.com). Если он у провайдера
закрыт или замедлен, свой адрес задаётся в .env (SPEEDTEST_DOWN_URL / SPEEDTEST_UP_URL).
Измеряется скорость ЭТОГО компьютера: по Wi‑Fi она может быть ниже, чем даёт провайдер.
"""
import logging
import os
import random
import statistics
import threading
import time
import urllib.request
from urllib.parse import urlparse

from .db import DB
from .monitor import tcp_ms

log = logging.getLogger("netmap.speedtest")

DOWN_URL = "https://speed.cloudflare.com/__down?bytes=50000000"
UP_URL = "https://speed.cloudflare.com/__up"
STREAMS = 4
SECONDS = 8.0      # на каждое направление
WARMUP = 1.5       # разгон соединения в расчёт не берём
CHUNK = 64 * 1024
UP_SIZE = 25_000_000
EVERY = (0, 6, 12, 24)            # часов между автотестами, 0 — выключено
RETRY_AFTER_ERROR = 3600
HEADERS = {"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"}


class SpeedError(RuntimeError):
    pass


class _Meter:
    """Считает байты всех потоков; скорость — по участку после разгона."""

    def __init__(self, seconds: float, warmup: float):
        self.start = time.perf_counter()
        self.warm = self.start + warmup
        self.end = self.start + seconds
        self.lock = threading.Lock()
        self.total = self.after = 0
        self.last = self.start
        self.error: Exception | None = None

    def add(self, n: int) -> bool:
        """False — время вышло."""
        now = time.perf_counter()
        with self.lock:
            if now >= self.end:
                return False
            self.total += n
            self.last = now
            if now >= self.warm:
                self.after += n
        return True

    def bps(self) -> float:
        """бит/с"""
        span = self.last - self.warm
        if self.after and span > 0.5:
            return self.after * 8 / span
        span = self.last - self.start          # очень медленный канал или короткий тест
        return self.total * 8 / span if span > 0 else 0.0


class _Upload:
    """Тело запроса, которое «кончается», когда вышло время."""

    def __init__(self, meter: _Meter, size: int):
        self.meter, self.left, self.block = meter, size, os.urandom(CHUNK)

    def read(self, n: int = CHUNK) -> bytes:
        n = min(n if n and n > 0 else CHUNK, CHUNK, self.left)
        if n and not self.meter.add(n):
            raise TimeoutError("время теста вышло")
        self.left -= n
        return self.block[:n]


def _parallel(work, seconds: float, warmup: float) -> float:
    m = _Meter(seconds, warmup)

    def loop():
        try:
            while time.perf_counter() < m.end:
                work(m)
        except Exception as e:
            if time.perf_counter() < m.end:    # после срока обрыв ожидаем
                m.error = e
    threads = [threading.Thread(target=loop, daemon=True) for _ in range(STREAMS)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(max(0.1, m.end - time.perf_counter()) + 2)
    if not m.total:
        raise SpeedError(f"сервер теста недоступен: {m.error or 'нет ответа'}")
    return m.bps()


def _download(url: str):
    def work(m: _Meter):
        with urllib.request.urlopen(urllib.request.Request(url, headers=HEADERS), timeout=5) as r:
            got = False
            while chunk := r.read(CHUNK):
                got = True
                if not m.add(len(chunk)):
                    return
            if not got:
                raise SpeedError("пустой ответ")
    return work


def _upload(url: str):
    def work(m: _Meter):
        req = urllib.request.Request(url, data=_Upload(m, UP_SIZE), method="POST", headers={
            **HEADERS, "Content-Type": "application/octet-stream", "Content-Length": str(UP_SIZE)})
        with urllib.request.urlopen(req, timeout=5) as r:
            r.read()
    return work


def run_real(down_url: str = DOWN_URL, up_url: str = UP_URL, seconds: float = SECONDS, warmup: float = WARMUP) -> dict:
    u = urlparse(down_url)
    port = u.port or (443 if u.scheme == "https" else 80)
    pings = [t for t in (tcp_ms(u.hostname, port) for _ in range(5)) if t is not None]
    down = _parallel(_download(down_url), seconds, warmup)
    up = _parallel(_upload(up_url), seconds, warmup) if up_url else None
    return {"down_bps": down, "up_bps": up, "ping_ms": statistics.median(pings) if pings else None}


def run_from_env() -> dict:
    down = os.environ.get("SPEEDTEST_DOWN_URL", "").strip()
    if down:   # свой сервер: отдача — только если задан и её адрес
        return run_real(down, os.environ.get("SPEEDTEST_UP_URL", "").strip())
    return run_real()


def run_mock() -> dict:
    time.sleep(3)
    return {"down_bps": random.gauss(92e6, 6e6), "up_bps": random.gauss(88e6, 6e6), "ping_ms": random.gauss(14, 2)}


class SpeedTester:
    def __init__(self, db: DB, runner=run_from_env):
        self.db = db
        self.runner = runner
        self.running = False
        self._lock = threading.Lock()
        self._stop = threading.Event()

    # ---------- настройки ----------
    def settings(self) -> dict:
        s = {r["key"]: r["value"] for r in self.db.query("SELECT key, value FROM settings WHERE key LIKE 'speed_%'")}
        return {"every": int(s.get("speed_every", 0)), "plan": float(s.get("speed_plan", 0)) or None,
                "alert_pct": int(s.get("speed_alert_pct", 50))}

    def save_settings(self, every: int, plan: float | None, alert_pct: int):
        with self.db.batch():
            for k, v in (("speed_every", every), ("speed_plan", plan or 0), ("speed_alert_pct", alert_pct)):
                self.db.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)", (k, str(v)))

    # ---------- запуск ----------
    def start_test(self) -> bool:
        """Запустить тест в фоне. False — уже идёт."""
        with self._lock:
            if self.running:
                return False
            self.running = True
        threading.Thread(target=self._test, name="speedtest", daemon=True).start()
        return True

    def _test(self):
        try:
            res, err = {}, None
            try:
                res = self.runner()
            except Exception as e:
                err = str(e) or type(e).__name__
                log.warning("Тест скорости не удался: %s", err)
            self.record(res, err)
        finally:
            self.running = False

    def record(self, res: dict, err: str | None = None, now: float | None = None):
        now = time.time() if now is None else now
        self.db.exec("INSERT INTO speedtests (ts, down_bps, up_bps, ping_ms, error) VALUES (?,?,?,?,?)",
                     (now, res.get("down_bps"), res.get("up_bps"), res.get("ping_ms"), err))
        if err:
            return self.db.event(now, None, "error", f"Тест скорости не удался: {err}")
        s = self.settings()
        if self._slow(res, s):
            self.db.event(now, None, "alert", f"Скорость ниже тарифа: {res['down_bps'] / 1e6:.0f} Мбит/с"
                                              f" вместо {s['plan']:g} Мбит/с")

    @staticmethod
    def _slow(row: dict, s: dict) -> bool:
        return bool(s["plan"] and row.get("down_bps") and row["down_bps"] / 1e6 < s["plan"] * s["alert_pct"] / 100)

    # ---------- чтение ----------
    def snapshot(self, now: float | None = None) -> dict:
        now = time.time() if now is None else now
        s = self.settings()
        last = self.db.one("SELECT * FROM speedtests WHERE error IS NULL ORDER BY ts DESC LIMIT 1")
        latest = self.db.one("SELECT ts, error FROM speedtests ORDER BY ts DESC LIMIT 1")
        # замер старше суток об «сейчас» уже не говорит — на оценку сети не влияет
        slow = bool(last and now - last["ts"] < 86400 and self._slow(last, s))
        return {"running": self.running, "last": last, "slow": slow, "settings": s,
                "error": latest["error"] if latest else None}

    def history(self, limit: int = 30) -> list[dict]:
        return self.db.query("SELECT ts, down_bps, up_bps, ping_ms FROM speedtests WHERE error IS NULL"
                             " ORDER BY ts DESC LIMIT ?", (limit,))[::-1]

    # ---------- расписание ----------
    def due(self, now: float) -> bool:
        every = self.settings()["every"]
        if not every:
            return False
        last = self.db.one("SELECT ts, error FROM speedtests ORDER BY ts DESC LIMIT 1")
        if not last:
            return True
        return now - last["ts"] >= (RETRY_AFTER_ERROR if last["error"] else every * 3600)

    def start(self):
        threading.Thread(target=self._run, name="speed-schedule", daemon=True).start()

    def stop(self):
        self._stop.set()

    def _run(self):
        while not self._stop.wait(60):   # первую минуту после запуска не мешаем
            try:
                if self.due(time.time()):
                    self.start_test()
            except Exception:
                log.exception("Ошибка расписания теста скорости")
