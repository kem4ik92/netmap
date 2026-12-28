"""Хранилище SQLite. Одно соединение на процесс, доступ под замком."""
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
    mac         TEXT PRIMARY KEY,
    ip          TEXT,
    hostname    TEXT,
    conn        TEXT,
    alias       TEXT,              -- своё имя
    icon        TEXT,              -- своя иконка (код типа)
    known       INTEGER DEFAULT 0, -- 0 = новое, ещё не подтверждено
    blocked     INTEGER DEFAULT 0, -- ручная блокировка
    sched_block INTEGER DEFAULT 0, -- блокировка по расписанию (сейчас действует)
    limit_down  INTEGER,           -- кбит/с, NULL = без ограничения
    limit_up    INTEGER,
    first_seen  REAL,
    last_seen   REAL,
    online      INTEGER DEFAULT 0,
    down_bps    REAL DEFAULT 0,
    up_bps      REAL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS usage (
    mac        TEXT,
    hour       INTEGER,            -- начало часа, unix-время
    down_bytes REAL DEFAULT 0,
    up_bytes   REAL DEFAULT 0,
    PRIMARY KEY (mac, hour)
);
CREATE TABLE IF NOT EXISTS events (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    ts   REAL,
    mac  TEXT,
    kind TEXT,                     -- new / online / offline / action / error
    text TEXT
);
CREATE TABLE IF NOT EXISTS schedules (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    mac     TEXT,
    days    TEXT,                  -- дни недели, 0=пн … 6=вс, например "01234"
    start   TEXT,                  -- "23:00"
    end     TEXT,                  -- "07:00"
    enabled INTEGER DEFAULT 1
);
-- Итоги за день/месяц и чистка выбирают по времени по всем устройствам сразу
CREATE INDEX IF NOT EXISTS usage_hour ON usage(hour);
-- пульс сети: одна строка на проверку интернета (≈ раз в 20 с)
CREATE TABLE IF NOT EXISTS pulse (
    ts       INTEGER PRIMARY KEY,
    latency  REAL,                 -- мс, NULL = нет ответа
    loss     REAL,                 -- 0 или 1 за одну проверку
    down_bps REAL,                 -- вся сеть, байт/с; NULL = роутер не ответил
    up_bps   REAL
);
CREATE TABLE IF NOT EXISTS speedtests (
    ts       REAL,
    down_bps REAL,                 -- бит/с (в отличие от остальных таблиц)
    up_bps   REAL,
    ping_ms  REAL,
    error    TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
-- своё место устройства на карте; нет строки = автораскладка
CREATE TABLE IF NOT EXISTS layout (mac TEXT PRIMARY KEY, x REAL, y REAL);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
"""


class DB:
    def __init__(self, path: str | Path):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        self._batch = False
        with self.lock:
            self.conn.executescript(SCHEMA)
            self.conn.commit()

    def close(self) -> None:
        with self.lock:
            self.conn.close()

    def query(self, sql: str, args=()) -> list[dict]:
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    def one(self, sql: str, args=()) -> dict | None:
        rows = self.query(sql, args)
        return rows[0] if rows else None

    def exec(self, sql: str, args=()) -> int:
        with self.lock:
            cur = self.conn.execute(sql, args)
            if not self._batch:
                self.conn.commit()
            return cur.lastrowid

    @contextmanager
    def batch(self):
        """Несколько изменений одной записью на диск (один commit в конце).
        Опрос роутера раз в 5 с иначе делал бы по 2–3 commit на каждое устройство.
        При исключении изменения откатываются."""
        with self.lock:
            if self._batch:      # вложенный batch — часть внешнего
                yield
                return
            self._batch = True
            try:
                yield
                self.conn.commit()
            except BaseException:
                self.conn.rollback()
                raise
            finally:
                self._batch = False

    def event(self, ts: float, mac: str | None, kind: str, text: str) -> None:
        self.exec("INSERT INTO events (ts, mac, kind, text) VALUES (?,?,?,?)", (ts, mac, kind, text))
