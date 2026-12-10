"""Тесты смены PIN без перезапуска и записи в .env."""
import os
import tempfile
import threading
import unittest
from pathlib import Path

from netmap.auth import IP_MAX_FAILS, Auth, AuthError
from netmap.collector import Collector
from netmap.db import DB
from netmap.envfile import load_env, set_env_value
from netmap.server import App, serve
from tests import test_auth   # модуль, а не класс — иначе его тесты запустятся второй раз
from tests.test_core import FakeRouter


class ChangePinLogicTest(unittest.TestCase):
    def setUp(self):
        self.auth = Auth("4821")
        self.a = self.auth.login("10.0.0.5", "4821")
        self.b = self.auth.login("10.0.0.6", "4821")

    def test_change_logs_out_others(self):
        self.auth.change_pin(self.a, "10.0.0.5", "4821", "135790")
        self.assertTrue(self.auth.check(self.a))     # текущий вход остаётся
        self.assertFalse(self.auth.check(self.b))    # остальные — выход
        with self.assertRaises(AuthError):
            self.auth.login("10.0.0.7", "4821")      # старый PIN больше не подходит
        self.assertTrue(self.auth.check(self.auth.login("10.0.0.7", "135790")))

    def test_wrong_current_is_403_and_counts_as_attempt(self):
        for _ in range(IP_MAX_FAILS - 1):
            with self.assertRaises(AuthError) as e:
                self.auth.change_pin(self.a, "10.0.0.5", "0000", "135790")
            self.assertEqual(e.exception.status, 403)
            self.assertIn("текущий", str(e.exception))
        with self.assertRaises(AuthError) as e:
            self.auth.change_pin(self.a, "10.0.0.5", "0000", "135790")
        self.assertEqual(e.exception.status, 429)
        self.assertEqual(self.auth.pin, "4821")

    def test_validation(self):
        for new in ("12", "123456789", "12ab", "4821"):
            with self.assertRaises(AuthError) as e:
                self.auth.change_pin(self.a, "10.0.0.5", "4821", new)
            self.assertEqual(e.exception.status, 400, new)
        with self.assertRaises(AuthError) as e:
            self.auth.change_pin("чужой", "10.0.0.5", "4821", "135790")
        self.assertEqual(e.exception.status, 401)
        with self.assertRaises(AuthError) as e:
            Auth(None).change_pin(None, "10.0.0.5", "", "135790")
        self.assertEqual(e.exception.status, 400)


class EnvFileTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = Path(self.dir.name) / ".env"

    def test_replace_keeps_other_lines(self):
        self.path.write_text("# комментарий\nROUTER_PASSWORD=secret\nPANEL_PIN=4821\nPOLL_SECONDS=5\n", encoding="utf-8")
        set_env_value(self.path, "PANEL_PIN", "135790")
        self.assertEqual(self.path.read_text(encoding="utf-8"),
                         "# комментарий\nROUTER_PASSWORD=secret\nPANEL_PIN=135790\nPOLL_SECONDS=5\n")
        self.assertEqual([p.name for p in Path(self.dir.name).iterdir()], [".env"])   # временных файлов нет

    def test_append_when_missing(self):
        self.path.write_text("ROUTER_PASSWORD=secret", encoding="utf-8")
        set_env_value(self.path, "PANEL_PIN", "135790")
        self.assertEqual(self.path.read_text(encoding="utf-8"), "ROUTER_PASSWORD=secret\nPANEL_PIN=135790\n")

    def test_load_env_reports_keys_from_file(self):
        self.path.write_text("NETMAP_TEST_A=1\nNETMAP_TEST_B=2\n", encoding="utf-8")
        os.environ["NETMAP_TEST_B"] = "из окружения"
        self.addCleanup(lambda: [os.environ.pop(k, None) for k in ("NETMAP_TEST_A", "NETMAP_TEST_B")])
        taken = load_env(self.path)
        self.assertEqual(taken, {"NETMAP_TEST_A"})
        self.assertEqual(os.environ["NETMAP_TEST_B"], "из окружения")


class PinSaverTest(unittest.TestCase):
    def setUp(self):
        import netmap.__main__ as main
        self.main = main
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.old_path = main.ENV_PATH
        main.ENV_PATH = Path(self.dir.name) / ".env"
        self.addCleanup(lambda: setattr(main, "ENV_PATH", self.old_path))

    def test_saves_to_env_when_pin_came_from_file(self):
        self.main.ENV_PATH.write_text("PANEL_PIN=4821\n", encoding="utf-8")
        self.assertIsNone(self.main.make_pin_saver(True)("135790"))
        self.assertEqual(self.main.ENV_PATH.read_text(encoding="utf-8"), "PANEL_PIN=135790\n")

    def test_warns_when_pin_came_from_environment(self):
        warning = self.main.make_pin_saver(False)("135790")
        self.assertIn("переменной окружения", warning)
        self.assertFalse(self.main.ENV_PATH.exists())   # .env не создаётся


class ChangePinHttpTest(unittest.TestCase):
    req = test_auth.AuthHttpTest.req

    @classmethod
    def setUpClass(cls):
        cls.db = DB(":memory:")
        collector = Collector(cls.db, FakeRouter())
        collector.poll(1.0)
        cls.saved = []
        app = App(cls.db, collector, Auth("4821"), save_pin=lambda new: cls.saved.append(new))
        cls.httpd = serve(app, "127.0.0.1", 0)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.db.close()

    def login(self, pin):
        status, _, headers = self.req("/api/login", {"pin": pin})
        self.assertEqual(status, 200)
        return headers["Set-Cookie"].split(";")[0]

    def test_change_via_http(self):
        a, b = self.login("4821"), self.login("4821")
        self.assertEqual(self.req("/api/pin", {"current": "4821", "new": "135790"})[0], 401)   # без входа
        status, data, _ = self.req("/api/pin", {"current": "1111", "new": "135790"}, cookie=a)
        self.assertEqual(status, 403)

        status, data, _ = self.req("/api/pin", {"current": "4821", "new": "135790"}, cookie=a)
        self.assertEqual(status, 200)
        self.assertIsNone(data["warning"])
        self.assertEqual(self.saved, ["135790"])
        self.assertEqual(self.req("/api/state", cookie=a)[0], 200)
        self.assertEqual(self.req("/api/state", cookie=b)[0], 401)
        self.assertEqual(self.req("/api/login", {"pin": "4821"})[0], 401)
        self.login("135790")
        events = [e["text"] for e in self.db.query("SELECT text FROM events WHERE kind='action'")]
        self.assertTrue(any("PIN-код изменён" in t for t in events))


if __name__ == "__main__":
    unittest.main()
