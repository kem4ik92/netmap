"""Тесты чистки старой истории."""
import unittest
from datetime import datetime

from netmap.collector import Collector
from netmap.db import DB
from netmap.retention import cleanup
from netmap.server import App
from tests.test_core import FakeRouter

MAC = "AA:BB:CC:00:00:01"
NOW = datetime(2026, 12, 10, 12).timestamp()


def ts(*args) -> float:
    return datetime(*args).timestamp()


class RetentionTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)
        self.add = lambda mac, h, d, u=0: self.db.exec(
            "INSERT INTO usage (mac, hour, down_bytes, up_bytes) VALUES (?,?,?,?)", (mac, int(h), d, u))

    def usage(self, mac=MAC):
        return self.db.query("SELECT hour, down_bytes, up_bytes FROM usage WHERE mac=? ORDER BY hour", (mac,))

    def test_old_hours_rolled_into_days(self):
        # 1 июля 2026 — старше 90 дней: три часа одного дня
        for h, d in ((0, 100), (13, 200), (23, 300)):
            self.add(MAC, ts(2026, 7, 1, h), d, 10)
        self.add(MAC, ts(2026, 7, 2, 5), 50)          # другой старый день
        self.add(MAC, ts(2026, 12, 1, 10), 7)         # свежий час — не трогаем

        stats = cleanup(self.db, NOW)
        self.assertEqual((stats["rolled_rows"], stats["rolled_days"]), (4, 2))
        rows = self.usage()
        self.assertEqual([(r["hour"], r["down_bytes"], r["up_bytes"]) for r in rows], [
            (ts(2026, 7, 1), 600, 30),
            (ts(2026, 7, 2), 50, 0),
            (int(ts(2026, 12, 1, 10)), 7, 0),
        ])

    def test_idempotent(self):
        for h in (1, 2, 3):
            self.add(MAC, ts(2026, 7, 1, h), 10)
        cleanup(self.db, NOW)
        before = self.usage()
        stats = cleanup(self.db, NOW)
        self.assertEqual(stats["rolled_rows"], 0)
        self.assertEqual(self.usage(), before)

    def test_month_total_unchanged(self):
        c = Collector(self.db, FakeRouter())
        c.poll(1.0)
        app = App(self.db, c)
        for day in (1, 15, 31):
            for h in (0, 12, 23):
                self.add(MAC, ts(2026, 7, day, h), 1000, 100)
        before = app.month("2026-07", now=NOW)
        cleanup(self.db, NOW)
        after = app.month("2026-07", now=NOW)
        for k in ("total_down", "total_up", "days_with_data"):
            self.assertEqual(before[k], after[k], k)

    def test_events_deleted(self):
        self.db.event(ts(2026, 8, 1), None, "online", "старое")
        self.db.event(ts(2026, 12, 1), None, "online", "свежее")
        cleanup(self.db, NOW)
        texts = [e["text"] for e in self.db.query("SELECT text FROM events WHERE kind='online'")]
        self.assertEqual(texts, ["свежее"])

    def test_devices_deleted_only_without_settings(self):
        old = ts(2026, 8, 1)
        ins = lambda mac, **kw: self.db.exec(
            "INSERT INTO devices (mac, hostname, online, last_seen, alias, blocked, limit_down, known)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (mac, "x", kw.get("online", 0), kw.get("last_seen", old), kw.get("alias"),
             kw.get("blocked", 0), kw.get("limit_down"), kw.get("known", 0)))
        ins("00:00:00:00:00:01")                          # гость — удалить
        ins("00:00:00:00:00:02", alias="Дача")            # своё имя — оставить
        ins("00:00:00:00:00:03", blocked=1)               # заблокирован — оставить
        ins("00:00:00:00:00:04", limit_down=1000)         # лимит — оставить
        ins("00:00:00:00:00:05", last_seen=ts(2026, 12, 1))  # недавно был — оставить
        ins("00:00:00:00:00:06")
        self.db.exec("INSERT INTO schedules (mac, days, start, end) VALUES (?,?,?,?)",
                     ("00:00:00:00:00:06", "0", "23:00", "07:00"))   # расписание — оставить
        ins("00:00:00:00:00:07", known=1)                 # «Это моё» — оставить
        self.add("00:00:00:00:00:01", ts(2026, 12, 1, 10), 5)

        stats = cleanup(self.db, NOW)
        self.assertEqual(stats["devices"], 1)
        left = {r["mac"] for r in self.db.query("SELECT mac FROM devices")}
        self.assertNotIn("00:00:00:00:00:01", left)
        self.assertIn("00:00:00:00:00:07", left)
        self.assertEqual(len(left), 6)
        # история трафика удалённого устройства сохраняется
        self.assertEqual(len(self.usage("00:00:00:00:00:01")), 1)

    def test_info_event_only_when_something_cleaned(self):
        cleanup(self.db, NOW)
        self.assertEqual(self.db.query("SELECT * FROM events WHERE kind='info'"), [])
        self.add(MAC, ts(2026, 7, 1, 1), 1)
        self.add(MAC, ts(2026, 7, 1, 2), 1)
        cleanup(self.db, NOW)
        self.assertEqual(len(self.db.query("SELECT * FROM events WHERE kind='info'")), 1)


if __name__ == "__main__":
    unittest.main()
