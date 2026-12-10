"""Тесты определения производителя по MAC (база в формате IEEE, данные выдуманные)."""
import tempfile
import unittest
from pathlib import Path

from netmap.collector import Collector
from netmap.db import DB
from netmap.oui import OuiDB, icon_for_vendor, is_random, short_name, update
from netmap.routers.base import LAN, WIFI24, Device, Router
from netmap.server import App

HEADER = "Registry,Assignment,Organization Name,Organization Address\n"
ROWS = [
    'MA-L,001A2B,"Testvendor Communications Co., Ltd.","Somewhere 1, City CN"',
    "MA-L,00C0FE,Synology Incorporated,Taipei TW",
    "MA-L,0012AB,Bogus Corp,Nowhere US",
]


def write_db(path: Path, rows=ROWS, extra=0):
    lines = list(rows) + [f"MA-L,{0x100000 + i:06X},Filler {i} Inc.,X" for i in range(extra)]
    path.write_text(HEADER + "\n".join(lines) + "\n", encoding="utf-8")


class OuiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = Path(self.dir.name) / "oui.csv"

    def test_random_mac(self):
        self.assertTrue(is_random("9A:11:22:33:44:55"))    # 0x9A: бит 0x02 есть
        self.assertTrue(is_random("da:a1:19:00:00:01"))
        self.assertFalse(is_random("00:1A:2B:00:00:01"))
        self.assertFalse(is_random("мусор"))

    def test_short_name(self):
        self.assertEqual(short_name("Xiaomi Communications Co Ltd"), "Xiaomi")
        self.assertEqual(short_name("Apple, Inc."), "Apple")
        self.assertEqual(short_name("Synology Incorporated"), "Synology")
        self.assertEqual(short_name("Technologies Inc"), "Technologies Inc")   # не обрезать до пустоты

    def test_lookup(self):
        write_db(self.path)
        db = OuiDB(self.path)
        self.assertTrue(db.loaded)
        self.assertEqual(db.vendor("00:1a:2b:99:88:77"), "Testvendor")
        self.assertEqual(db.vendor("00-C0-FE-00-00-01"), "Synology")
        self.assertIsNone(db.vendor("00:99:99:00:00:01"))
        self.assertIsNone(db.vendor("02:1A:2B:00:00:01"))   # случайный MAC — производителя нет

    def test_missing_or_broken_file(self):
        self.assertFalse(OuiDB(self.path).loaded)
        self.path.write_bytes(b"\xff\xfe\x00 not a csv")
        self.assertFalse(OuiDB(self.path).loaded)

    def test_vendor_icon(self):
        self.assertEqual(icon_for_vendor("Synology"), "nas")
        self.assertEqual(icon_for_vendor("Sony Interactive Entertainment"), "console")
        self.assertIsNone(icon_for_vendor("Testvendor"))
        self.assertIsNone(icon_for_vendor(None))

    def test_update_replaces_only_valid_file(self):
        src = Path(self.dir.name) / "src.csv"
        write_db(src, extra=1200)
        write_db(self.path)                                    # старая база
        n = update(self.path, src.as_uri())
        self.assertGreater(n, 1000)
        self.assertEqual(OuiDB(self.path).vendor("00:1A:2B:00:00:01"), "Testvendor")
        # «скачалась» страница ошибки — старая база остаётся, временных файлов нет
        bad = Path(self.dir.name) / "bad.csv"
        bad.write_text("<html>Access denied</html>", encoding="utf-8")
        before = self.path.read_bytes()
        with self.assertRaises(RuntimeError):
            update(self.path, bad.as_uri())
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse([p for p in Path(self.dir.name).iterdir() if p.name.startswith(".oui-")])


class _Router(Router):
    name = "fake"

    def get_devices(self):
        return [Device("00:1A:2B:00:00:01", "10.0.0.2", "", WIFI24, 10.0, 1.0),       # без имени
                Device("00:C0:FE:00:00:02", "10.0.0.3", "storage", LAN, 10.0, 1.0),   # тип по производителю
                Device("9A:11:22:33:44:55", "10.0.0.4", "android-7f3a", WIFI24, 1.0, 1.0)]

    def set_limit(self, mac, down_kbps, up_kbps):
        pass

    def set_blocked(self, mac, blocked):
        pass


class OuiInAppTest(unittest.TestCase):
    def test_state_and_event(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        path = Path(d.name) / "oui.csv"
        write_db(path)
        oui = OuiDB(path)
        db = DB(":memory:")
        self.addCleanup(db.close)
        col = Collector(db, _Router(), oui=oui)
        col.poll(1.0)
        st = {x["mac"]: x for x in App(db, col, oui=oui).state()["devices"]}
        a, b, c = st["00:1A:2B:00:00:01"], st["00:C0:FE:00:00:02"], st["9A:11:22:33:44:55"]
        self.assertEqual(a["vendor"], "Testvendor")
        self.assertEqual(a["name"], "Testvendor …00:01")
        self.assertEqual(b["icon_auto"], "nas")
        self.assertTrue(c["random_mac"])
        self.assertIsNone(c["vendor"])
        texts = [e["text"] for e in db.query("SELECT text FROM events WHERE kind='new'")]
        self.assertTrue(any("Testvendor" in t for t in texts))
        self.assertTrue(any("случайный MAC" in t for t in texts))
        # без базы всё работает как раньше
        st0 = {x["mac"]: x for x in App(db, col).state()["devices"]}
        self.assertEqual(st0["00:1A:2B:00:00:01"]["name"], "00:1A:2B:00:00:01")


if __name__ == "__main__":
    unittest.main()
