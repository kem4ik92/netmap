"""Обзор: проверка интернета, оценка сети, тест скорости, состояние роутера, своя карта."""
import http.server
import threading
import time
import unittest

from netmap import speedtest
from netmap.collector import Collector
from netmap.db import DB
from netmap.monitor import Monitor, duration, health
from netmap.retention import cleanup
from netmap.routers.mock import MockRouter
from netmap.routers.xiaomi import XiaomiRouter
from netmap.server import ApiError, App
from netmap.speedtest import SpeedTester

OK = ([10.0, 20.0, 30.0], True)
NO_NET = ([None] * 3, True)
NO_ROUTER = ([None] * 3, False)


def events(db, kind=None):
    return [e["text"] for e in db.query("SELECT * FROM events ORDER BY id") if kind in (None, e["kind"])]


class MonitorTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)
        self.m = Monitor(self.db, lambda: self.reply, traffic=lambda: (100.0, 10.0))

    def feed(self, *replies, start=1000):
        for i, r in enumerate(replies):
            self.reply = r
            self.m.check(start + i * 20)

    def test_outage_alert_once_and_recovery(self):
        self.feed(OK, NO_NET)
        self.assertEqual(events(self.db), [])       # одна неудача — ещё не тревога
        self.feed(NO_NET, NO_NET, NO_NET, OK, start=1040)
        self.assertEqual(events(self.db, "alert"), ["Пропал интернет"])
        self.assertEqual(events(self.db, "info"), ["Интернет вернулся, не было 1 мин"])   # 1020 → 1100
        self.assertTrue(self.m.online)

    def test_router_down(self):
        self.feed(OK, NO_ROUTER, NO_ROUTER)
        self.assertIn("Роутер не отвечает", events(self.db, "alert"))
        self.assertIs(self.m.router_ok, False)

    def test_blocked_target_is_not_loss(self):
        self.feed(*[([None, 20.0, 30.0], True)] * 5)
        self.assertEqual(self.m.loss(), 0)
        self.assertEqual(self.m.latency, 25.0)

    def test_sleep_resets_window(self):
        self.feed(NO_NET)
        self.feed(NO_NET, start=9000)
        self.assertEqual(events(self.db), [])

    def test_history_and_cleanup(self):
        self.feed(*[OK] * 10)
        rows = self.m.history(1, now=1200)
        self.assertEqual(rows[0]["down"], 100.0)
        self.assertLessEqual(len(self.m.history(168, now=1200)), 1)
        cleanup(self.db, 1000 + 9 * 86400)
        self.assertEqual(self.db.query("SELECT * FROM pulse"), [])

    def test_duration(self):
        self.assertEqual([duration(5), duration(130), duration(3700)], ["5 с", "2 мин", "1 ч 1 мин"])


class HealthTest(unittest.TestCase):
    net = {"online": True, "router_ok": True, "latency_ms": 20, "loss": 0}

    def score(self, err=None, info=None, speed=None, new=0, **net):
        return health({**self.net, **net}, err, info, speed, new)

    def test_scores(self):
        self.assertEqual(self.score()["score"], 100)
        self.assertIsNone(self.score(online=None)["score"])
        self.assertEqual(self.score(online=False)["score"], 30)
        self.assertEqual(self.score(online=False, router_ok=False)["score"], 20)
        r = self.score(err="x", loss=0.5, latency_ms=900, new=2, speed={"slow": True},
                       info={"cpu_pct": 99, "mem_pct": 95, "temp_c": 90})
        self.assertEqual(r["score"], 0)
        self.assertEqual(r["score"], max(0, 100 - sum(i["points"] for i in r["issues"])))

    def test_missing_router_values(self):
        self.assertEqual(self.score(info={"cpu_pct": None, "mem_pct": None, "temp_c": None})["score"], 100)


class SpeedTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)

    def test_slow_alert_and_schedule(self):
        s = SpeedTester(self.db)
        self.assertFalse(s.due(1e9))
        s.save_settings(6, 100, 50)
        self.assertTrue(s.due(1e9))
        s.record({"down_bps": 60e6}, now=1e9)
        self.assertEqual(events(self.db), [])
        s.record({"down_bps": 40e6}, now=1e9 + 1)
        self.assertEqual(events(self.db, "alert"), ["Скорость ниже тарифа: 40 Мбит/с вместо 100 Мбит/с"])
        self.assertTrue(s.snapshot(1e9 + 2)["slow"])
        self.assertFalse(s.snapshot(1e9 + 90000)["slow"])
        self.assertFalse(s.due(1e9 + 3600))
        self.assertTrue(s.due(1e9 + 1 + 6 * 3600))

    def test_error_keeps_last_result(self):
        s = SpeedTester(self.db)
        s.record({"down_bps": 1e6}, now=1)
        s.record({}, "нет ответа", now=2)
        snap = s.snapshot(3)
        self.assertEqual((snap["last"]["down_bps"], snap["error"]), (1e6, "нет ответа"))

    def test_only_one_at_a_time(self):
        gate = threading.Event()
        s = SpeedTester(self.db, lambda: gate.wait(5) and {"down_bps": 1.0})
        self.assertTrue(s.start_test())
        self.assertFalse(s.start_test())
        gate.set()
        for _ in range(100):
            if not s.running:
                break
            time.sleep(0.02)
        self.assertFalse(s.running)
        self.assertEqual(len(s.history()), 1)

    def test_measures_known_rate(self):
        """Локальный сервер отдаёт с известной скоростью — замер должен её показать."""
        rate = 2_000_000   # байт/с на поток

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                t0, sent = time.perf_counter(), 0
                try:
                    while time.perf_counter() - t0 < 5:
                        self.wfile.write(b"x" * 20000)
                        sent += 20000
                        time.sleep(max(0, sent / rate - (time.perf_counter() - t0)))
                except OSError:
                    pass

            def do_POST(self):
                try:
                    while self.rfile.read(65536):
                        pass
                except OSError:
                    pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        url = f"http://127.0.0.1:{srv.server_port}/"
        r = speedtest.run_real(url, url, seconds=2, warmup=0.5)
        want = rate * 8 * speedtest.STREAMS
        self.assertAlmostEqual(r["down_bps"], want, delta=want * 0.25)
        self.assertGreater(r["up_bps"], 0)
        self.assertIsNotNone(r["ping_ms"])

    def test_dead_server(self):
        with self.assertRaises(speedtest.SpeedError):
            speedtest.run_real("http://127.0.0.1:1/", "", seconds=0.5, warmup=0.1)


class AppTest(unittest.TestCase):
    def setUp(self):
        self.db = DB(":memory:")
        self.addCleanup(self.db.close)
        self.c = Collector(self.db, MockRouter())
        self.c.poll(1000.0)
        self.app = App(self.db, self.c)

    def test_state_has_overview(self):
        s = self.app.state()
        self.assertEqual(s["router_info"]["model"], "Тестовый роутер")
        self.assertIsNone(s["health"]["score"])
        self.assertIsNone(s["devices"][0]["pos"])

    def test_layout(self):
        mac = self.app.state()["devices"][0]["mac"]
        self.app.set_layout({"mac": mac, "x": 12.5, "y": -300})
        self.assertEqual(next(d for d in self.app.state()["devices"] if d["mac"] == mac)["pos"], {"x": 12.5, "y": -300})
        for bad in ({"x": "nan", "y": 1}, {"x": 1}, {"x": 9e9, "y": 0}, {"x": [], "y": 0}):
            with self.assertRaises(ApiError):
                self.app.set_layout({"mac": mac, **bad})
        self.app.reset_layout({})
        self.assertTrue(all(d["pos"] is None for d in self.app.state()["devices"]))

    def test_speed_settings_validation(self):
        self.app.speed_settings({"every": 12, "plan": 100, "alert_pct": 70})
        self.assertEqual(self.app.speed.settings(), {"every": 12, "plan": 100.0, "alert_pct": 70})
        for bad in ({"every": 5, "alert_pct": 50}, {"alert_pct": 5}, {"alert_pct": 50, "plan": -1}):
            with self.assertRaises(ApiError):
                self.app.speed_settings(bad)

    def test_info_failure_keeps_devices(self):
        self.c.router.get_info = lambda: 1 / 0
        self.c.poll(1005.0)
        self.assertIsNone(self.c.router_info)
        self.assertTrue(self.app.state()["devices"])


class XiaomiInfoTest(unittest.TestCase):
    def test_info(self):
        r = XiaomiRouter("127.0.0.1", "x")
        r._status = {"hardware": {"platform": "RM2100", "version": "2.0.23"}, "upTime": "3600.5",
                     "cpu": {"load": 0.25}, "mem": {"usage": 0.5}, "temperature": 0}
        i = r.get_info()
        self.assertEqual((i.model, i.firmware, i.uptime_s, i.cpu_pct, i.mem_pct, i.temp_c),
                         ("RM2100", "2.0.23", 3600.5, 25.0, 50.0, None))
        r._status = {"hardware": "?", "cpu": None}
        self.assertIsNone(r.get_info().model)


if __name__ == "__main__":
    unittest.main()
