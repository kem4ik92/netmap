"""Тесты PIN-кода: логика и настоящий HTTP-сервер на свободном порту."""
import json
import threading
import unittest
import urllib.error
import urllib.request

from netmap.auth import IP_LOCK_SECONDS, IP_MAX_FAILS, SESSION_MAX_SECONDS, Auth, AuthError
from netmap.collector import Collector
from netmap.db import DB
from netmap.server import App, serve
from tests.test_core import FakeRouter


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class AuthLogicTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.auth = Auth("4821", clock=self.clock)

    def test_bad_pin_format(self):
        for bad in ("12", "123456789", "12ab", ""):
            with self.assertRaises(ValueError):
                Auth(bad)

    def test_disabled_allows_all(self):
        self.assertTrue(Auth(None).check(None))

    def test_login_and_logout(self):
        self.assertFalse(self.auth.check(None))
        token = self.auth.login("10.0.0.5", "4821")
        self.assertTrue(self.auth.check(token))
        self.assertFalse(self.auth.check("чужой-токен"))
        self.auth.logout(token)
        self.assertFalse(self.auth.check(token))

    def test_session_expires(self):
        token = self.auth.login("10.0.0.5", "4821")
        self.clock.t += SESSION_MAX_SECONDS + 1
        self.assertFalse(self.auth.check(token))

    def test_lockout_per_ip(self):
        for _ in range(IP_MAX_FAILS - 1):
            with self.assertRaises(AuthError) as e:
                self.auth.login("10.0.0.5", "0000")
            self.assertEqual(e.exception.status, 401)
        with self.assertRaises(AuthError) as e:
            self.auth.login("10.0.0.5", "0000")
        self.assertEqual(e.exception.status, 429)
        # даже верный PIN не принимается, пока адрес закрыт
        with self.assertRaises(AuthError):
            self.auth.login("10.0.0.5", "4821")
        # другой адрес не затронут
        self.assertTrue(self.auth.check(self.auth.login("10.0.0.6", "4821")))
        # после паузы снова можно
        self.clock.t += IP_LOCK_SECONDS + 1
        self.assertTrue(self.auth.check(self.auth.login("10.0.0.5", "4821")))


class AuthHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db = cls.db = DB(":memory:")
        collector = Collector(db, FakeRouter())
        collector.poll(1.0)
        cls.httpd = serve(App(db, collector, Auth("4821")), "127.0.0.1", 0)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.db.close()

    def req(self, path, body=None, cookie=None):
        data = None if body is None else json.dumps(body).encode()
        r = urllib.request.Request(self.base + path, data=data)
        if body is not None:
            r.add_header("Content-Type", "application/json")
        if cookie:
            r.add_header("Cookie", cookie)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.status, json.loads(resp.read() or b"{}"), resp.headers
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), e.headers

    def test_page_open_api_closed(self):
        with urllib.request.urlopen(self.base + "/") as resp:
            self.assertEqual(resp.status, 200)   # страница входа доступна
        for path in ("/api/state", "/api/usage?mac=AA:BB:CC:00:00:01", "/api/schedules"):
            self.assertEqual(self.req(path)[0], 401, path)
        status, _, _ = self.req("/api/block", {"mac": "AA:BB:CC:00:00:01", "blocked": True})
        self.assertEqual(status, 401)

    def test_login_flow(self):
        status, _, _ = self.req("/api/login", {"pin": "1111"}, )
        self.assertEqual(status, 401)
        status, _, headers = self.req("/api/login", {"pin": "4821"})
        self.assertEqual(status, 200)
        set_cookie = headers["Set-Cookie"]
        self.assertIn("HttpOnly", set_cookie)
        self.assertIn("SameSite=Strict", set_cookie)
        self.assertNotIn("Max-Age", set_cookie)   # до закрытия браузера
        cookie = set_cookie.split(";")[0]

        status, data, _ = self.req("/api/state", cookie=cookie)
        self.assertEqual(status, 200)
        self.assertTrue(data["auth"])

        self.req("/api/logout", {}, cookie=cookie)
        self.assertEqual(self.req("/api/state", cookie=cookie)[0], 401)


if __name__ == "__main__":
    unittest.main()
