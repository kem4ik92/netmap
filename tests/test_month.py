"""Тесты итога трафика за календарный месяц."""
import unittest
from datetime import datetime

from netmap.collector import Collector
from netmap.db import DB
from netmap.server import ApiError, App
from tests.test_core import FakeRouter

TV, PC = "AA:BB:CC:00:00:01", "AA:BB:CC:00:00:02"


def hour(*args) -> int:
    """Начало часа по местному времени, как его пишет сборщик."""
    return int(datetime(*args).timestamp() // 3600 * 3600)


class MonthTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)
        c = Collector(self.db, FakeRouter())
        c.poll(1.0)
        self.app = App(self.db, c)
        self.db.exec("UPDATE devices SET alias='Телевизор' WHERE mac=?", (TV,))
        add = lambda mac, h, d, u: self.db.exec(
            "INSERT INTO usage (mac, hour, down_bytes, up_bytes) VALUES (?,?,?,?)", (mac, h, d, u))
        add(TV, hour(2026, 11, 30, 23), 999, 0)          # ноябрь — не должен попасть
        add(TV, hour(2026, 12, 1, 0), 600, 0)            # 1 декабря, полночь
        add(TV, hour(2026, 12, 5, 20), 200, 100)
        add(PC, hour(2026, 12, 5, 21), 50, 50)
        add(PC, hour(2027, 1, 1, 0), 777, 0)             # январь — не должен попасть
        self.now = datetime(2026, 12, 10, 12).timestamp()

    def test_current_month_totals(self):
        m = self.app.month(None, now=self.now)
        self.assertEqual(m["month"], "2026-12")
        self.assertTrue(m["current"])
        self.assertEqual((m["total_down"], m["total_up"]), (850, 150))
        self.assertEqual([d["mac"] for d in m["devices"]], [TV, PC])   # по убыванию
        tv = m["devices"][0]
        self.assertEqual(tv["name"], "Телевизор")
        self.assertEqual(tv["icon"], "tv")
        self.assertAlmostEqual(tv["share"], 0.9)
        self.assertAlmostEqual(sum(d["share"] for d in m["devices"]), 1.0)

    def test_days_with_data(self):
        m = self.app.month(None, now=self.now)
        self.assertEqual(m["days_with_data"], 2)     # 1 и 5 декабря
        self.assertEqual(m["days_in_month"], 31)
        self.assertEqual(m["days_so_far"], 10)

    def test_past_month_and_list(self):
        m = self.app.month("2026-11", now=self.now)
        self.assertFalse(m["current"])
        self.assertEqual(m["total_down"], 999)
        self.assertEqual(m["days_so_far"], 30)
        # от первого месяца с данными до текущего, новые сверху
        self.assertEqual(m["months"], ["2026-12", "2026-11"])

    def test_empty_month(self):
        m = self.app.month("2025-03", now=self.now)
        self.assertEqual(m["devices"], [])
        self.assertEqual(m["days_with_data"], 0)

    def test_bad_month(self):
        for bad in ("2026-13", "2026-1", "декабрь", "2026-00"):
            with self.assertRaises(ApiError):
                self.app.month(bad, now=self.now)


if __name__ == "__main__":
    unittest.main()
