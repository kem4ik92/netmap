"""Тесты защиты и устойчивости: Host (DNS rebinding), кривые запросы, журнал при подборе PIN,
ошибки расписания без засорения журнала, пакетная запись опроса."""
import http.client
import json
import threading
import unittest

from netmap.auth import IP_MAX_FAILS, Auth, AuthError
from netmap.collector import Collector
from netmap.db import DB
from netmap.server import App, host_allowed, serve
from tests.test_core import FakeRouter


class HostAllowedTest(unittest.TestCase):
    def test_ip_and_localhost(self):
        for h in ("127.0.0.1:8080", "192.168.31.5:8080", "192.168.31.5", "[::1]:8080",
                  "localhost:8080", "LOCALHOST", "netmap.localhost:8080", None, ""):
            self.assertTrue(host_allowed(h), h)

    def test_foreign_names_rejected(self):
        for h in ("evil.example.com", "evil.example.com:8080", "127.0.0.1.evil.com"):
            self.assertFalse(host_allowed(h), h)

    def test_extra_names(self):
        self.assertTrue(host_allowed("netmap.home:8080", {"netmap.home"}))


class _HttpCase(unittest.TestCase):
    pin = None

    @classmethod
    def setUpClass(cls):
        db = cls.db = DB(":memory:")
        collector = Collector(db, FakeRouter())
        collector.poll(1.0)
        cls.httpd = serve(App(db, collector, Auth(cls.pin)), "127.0.0.1", 0)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.db.close()

    def raw(self, method, path, body=b"", headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            c.putrequest(method, path, skip_host="Host" in (headers or {}))
            headers = dict(headers or {})
            if body and "Content-Length" not in headers:
                headers["Content-Length"] = str(len(body))
            for k, v in headers.items():
                c.putheader(k, v)
            c.endheaders(body or None)
            r = c.getresponse()
            return r.status, json.loads(r.read() or b"{}"), r
        finally:
            c.close()


class NoPinHttpTest(_HttpCase):
    def test_dns_rebinding_rejected(self):
        status, _, _ = self.raw("GET", "/api/state", headers={"Host": "evil.example.com:8080"})
        self.assertEqual(status, 421)
        status, _, _ = self.raw("POST", "/api/block", json.dumps({"mac": "AA:BB:CC:00:00:01", "blocked": True}).encode(),
                                {"Host": "evil.example.com", "Content-Type": "application/json",
                                 "Origin": "http://evil.example.com"})
        self.assertEqual(status, 421)
        self.assertEqual(self.db.one("SELECT blocked FROM devices WHERE mac='AA:BB:CC:00:00:01'")["blocked"], 0)

    def test_security_headers(self):
        status, _, r = self.raw("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertIn("default-src 'self'", r.getheader("Content-Security-Policy"))

    def test_bad_bodies_give_400_not_crash(self):
        js = {"Content-Type": "application/json"}
        self.assertEqual(self.raw("POST", "/api/device", b"\xff\xfe", js)[0], 400)
        self.assertEqual(self.raw("POST", "/api/device", b"{", js)[0], 400)
        self.assertEqual(self.raw("POST", "/api/device", b"{}", {**js, "Content-Length": "abc"})[0], 400)
        self.assertEqual(self.raw("POST", "/api/device", b"", {**js, "Content-Length": "-1"})[0], 413)
        # имя не строкой — сохраняется как текст, а не 500
        body = json.dumps({"mac": "AA:BB:CC:00:00:01", "alias": 123}).encode()
        self.assertEqual(self.raw("POST", "/api/device", body, js)[0], 200)
        self.assertEqual(self.db.one("SELECT alias FROM devices WHERE mac='AA:BB:CC:00:00:01'")["alias"], "123")

    def test_login_without_pin(self):
        body = json.dumps({"pin": "1234"}).encode()
        self.assertEqual(self.raw("POST", "/api/login", body, {"Content-Type": "application/json"})[0], 400)


class PinHttpTest(_HttpCase):
    pin = "4821"

    def test_garbage_cookie_before_session(self):
        _, _, r = self.raw("POST", "/api/login", json.dumps({"pin": "4821"}).encode(),
                           {"Content-Type": "application/json"})
        token = r.getheader("Set-Cookie").split(";")[0]
        # чужая «кривая» cookie перед нашей не должна терять вход
        status, _, _ = self.raw("GET", "/api/state", headers={"Cookie": 'x="a\\"b; y=[1,2]; ' + token})
        self.assertEqual(status, 200)

    def test_locked_requests_do_not_flood_journal(self):
        js = {"Content-Type": "application/json"}
        body = json.dumps({"pin": "0000"}).encode()
        for _ in range(IP_MAX_FAILS + 10):
            self.raw("POST", "/api/login", body, js)
        n = self.db.one("SELECT COUNT(*) n FROM events WHERE text LIKE 'Неверный PIN%'")["n"]
        self.assertEqual(n, IP_MAX_FAILS)


class AuthAttemptFlagTest(unittest.TestCase):
    def test_attempt_flag(self):
        a = Auth("4821")
        flags = []
        for _ in range(IP_MAX_FAILS + 2):
            try:
                a.login("10.0.0.9", "0000")
            except AuthError as e:
                flags.append(e.attempt)
        self.assertEqual(flags, [True] * IP_MAX_FAILS + [False, False])


class UnsupportedRouter(FakeRouter):
    def set_blocked(self, mac, blocked):
        raise NotImplementedError("Блокировка — не поддерживается")


class ScheduleErrorTest(unittest.TestCase):
    def test_error_logged_once(self):
        db = DB(":memory:")
        self.addCleanup(db.close)
        c = Collector(db, UnsupportedRouter(), interval=5)
        t = 1_700_000_000.0
        c.poll(t)
        db.exec("INSERT INTO schedules (mac, days, start, end) VALUES (?,?,?,?)",
                ("AA:BB:CC:00:00:01", "0123456", "00:00", "23:59"))
        for i in range(1, 6):
            c.poll(t + i * 5)
        n = db.one("SELECT COUNT(*) n FROM events WHERE kind='error'")["n"]
        self.assertEqual(n, 1)


class BatchTest(unittest.TestCase):
    def test_rollback_on_error(self):
        db = DB(":memory:")
        self.addCleanup(db.close)
        with self.assertRaises(RuntimeError):
            with db.batch():
                db.event(1.0, None, "info", "x")
                raise RuntimeError
        self.assertIsNone(db.one("SELECT * FROM events"))
        with db.batch():
            db.event(1.0, None, "info", "y")
        self.assertEqual(db.one("SELECT text FROM events")["text"], "y")


if __name__ == "__main__":
    unittest.main()


class GlobalLockLocalTest(unittest.TestCase):
    def test_owner_on_pc_not_locked_out(self):
        from netmap.auth import GLOBAL_MAX_FAILS
        a = Auth("4821")
        for i in range(GLOBAL_MAX_FAILS):
            try:
                a.login(f"10.0.0.{i // 4 + 1}", "0000")
            except AuthError:
                pass
        with self.assertRaises(AuthError) as e:
            a.login("10.0.0.200", "4821")   # другой адрес в сети — общая блокировка
        self.assertEqual(e.exception.status, 429)
        self.assertTrue(a.check(a.login("127.0.0.1", "4821")))   # с самого ПК — можно


class HostnameCleanTest(unittest.TestCase):
    def test_clean(self):
        from netmap.collector import HOSTNAME_MAX, clean_hostname
        self.assertEqual(clean_hostname("TV\x00‮evil\n"), "TVevil")
        self.assertEqual(len(clean_hostname("x" * 500)), HOSTNAME_MAX)
        self.assertEqual(clean_hostname(None), "")
