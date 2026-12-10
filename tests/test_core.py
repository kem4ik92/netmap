"""Тесты без сети: python -m unittest discover tests"""
import unittest
from datetime import datetime

from netmap.collector import Collector, schedule_active
from netmap.db import DB
from netmap.routers.base import LAN, WIFI5, Device, Router
from netmap.server import ApiError, App


class FakeRouter(Router):
    name = "fake"

    def __init__(self):
        self.devices = [Device("AA:BB:CC:00:00:01", "10.0.0.2", "LG-webOS-TV", WIFI5, 1000.0, 100.0),
                        Device("AA:BB:CC:00:00:02", "10.0.0.3", "DESKTOP", LAN, 500.0, 50.0)]
        self.blocked = {}

    def get_devices(self):
        return list(self.devices)

    def set_limit(self, mac, d, u):
        pass

    def set_blocked(self, mac, blocked):
        self.blocked[mac] = blocked


class CollectorTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)
        self.r = FakeRouter()
        self.c = Collector(self.db, self.r, interval=5)

    def test_new_device_event_and_usage(self):
        t = 1_700_000_000.0
        self.c.poll(t)
        self.c.poll(t + 5)
        events = [e["kind"] for e in self.db.query("SELECT kind FROM events")]
        self.assertEqual(events.count("new"), 2)
        u = self.db.one("SELECT SUM(down_bytes) d FROM usage WHERE mac='AA:BB:CC:00:00:01'")
        self.assertAlmostEqual(u["d"], 5000.0)  # 1000 байт/с × 5 с

    def test_gap_not_counted_fully(self):
        t = 1_700_000_000.0
        self.c.poll(t)
        self.c.poll(t + 3600)  # ПК спал час — считаем не больше 3 интервалов
        u = self.db.one("SELECT SUM(down_bytes) d FROM usage WHERE mac='AA:BB:CC:00:00:01'")
        self.assertAlmostEqual(u["d"], 1000.0 * 15)

    def test_offline(self):
        self.c.poll(1.0)
        self.r.devices.pop()
        self.c.poll(6.0)
        d = self.db.one("SELECT online FROM devices WHERE mac='AA:BB:CC:00:00:02'")
        self.assertEqual(d["online"], 0)


class ScheduleTest(unittest.TestCase):
    def test_overnight(self):
        # 2026-12-14 — понедельник
        mon_23 = datetime(2026, 12, 14, 23, 30)
        tue_06 = datetime(2026, 12, 15, 6, 59)
        tue_07 = datetime(2026, 12, 15, 7, 0)
        self.assertTrue(schedule_active("0", "23:00", "07:00", mon_23))
        self.assertTrue(schedule_active("0", "23:00", "07:00", tue_06))  # хвост ночи понедельника
        self.assertFalse(schedule_active("0", "23:00", "07:00", tue_07))
        self.assertFalse(schedule_active("1", "23:00", "07:00", tue_06))

    def test_daytime(self):
        self.assertTrue(schedule_active("0123456", "09:00", "18:00", datetime(2026, 12, 14, 12, 0)))
        self.assertFalse(schedule_active("0123456", "09:00", "18:00", datetime(2026, 12, 14, 18, 0)))


class AppTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)
        self.r = FakeRouter()
        self.c = Collector(self.db, self.r)
        self.c.poll(1.0)
        self.app = App(self.db, self.c)

    def test_state_and_icon_guess(self):
        s = self.app.state()
        tv = next(d for d in s["devices"] if d["mac"] == "AA:BB:CC:00:00:01")
        self.assertEqual(tv["icon_auto"], "tv")

    def test_block_and_rename(self):
        self.app.set_block({"mac": "aa:bb:cc:00:00:01", "blocked": True})
        self.assertTrue(self.r.blocked["AA:BB:CC:00:00:01"])
        self.app.update_device({"mac": "AA:BB:CC:00:00:01", "alias": "ТВ в зале", "icon": "tv", "known": True})
        d = self.db.one("SELECT alias, known FROM devices WHERE mac='AA:BB:CC:00:00:01'")
        self.assertEqual((d["alias"], d["known"]), ("ТВ в зале", 1))

    def test_bad_input(self):
        with self.assertRaises(ApiError):
            self.app.set_block({"mac": "zzz"})
        with self.assertRaises(ApiError):
            self.app.add_schedule({"mac": "AA:BB:CC:00:00:01", "days": "0", "start": "25:00", "end": "07:00"})


if __name__ == "__main__":
    unittest.main()
