"""Производитель устройства по MAC-адресу (база OUI от IEEE).

Базу не храним в репозитории: её скачивает сам пользователь командой
    python -m netmap.oui --update
в файл data/oui.csv (папка data/ не попадает в git). Без базы программа работает как раньше,
но всё равно распознаёт «случайные» (личные) MAC-адреса, которые телефоны используют
для защиты приватности — у них производителя узнать нельзя в принципе.
"""
import csv
import logging
import os
import re
import sys
import tempfile
import urllib.request
from pathlib import Path

log = logging.getLogger("netmap.oui")

IEEE_URL = "https://standards-oui.ieee.org/oui/oui.csv"
DEFAULT_PATH = Path(__file__).resolve().parent.parent / "data" / "oui.csv"
_HEX6 = re.compile(r"^[0-9A-F]{6}$")

# Тип устройства по производителю — только там, где производитель делает почти исключительно такие вещи.
# Используется, лишь если по имени устройства тип угадать не удалось.
_VENDOR_ICON = [
    ("console", r"sony interactive|nintendo"),
    ("vacuum", r"roborock|dreame|ecovacs|irobot"),
    ("nas", r"synology|qnap"),
    ("camera", r"hikvision|dahua|ezviz|reolink"),
    ("printer", r"seiko epson|brother industries"),
    ("speaker", r"sonos"),
    ("tv", r"roku"),
    ("lamp", r"yeelight"),
    ("iot", r"espressif|tuya"),
]

# Хвосты юридических названий, которые не нужны в панели
_SUFFIX = re.compile(
    r"[\s,.]*\b(co\.?,?\s*ltd|company\s+limited|corporation|corp|incorporated|inc|ltd|limited|llc|gmbh|"
    r"s\.?a\.?s?|b\.?v|ag|oy|ab|plc|pte|technologies|technology|electronics|communications?)\b\.?",
    re.IGNORECASE)


def is_random(mac: str) -> bool:
    """«Локально назначенный» MAC (второй бит первого байта): так телефоны прячут настоящий адрес."""
    try:
        return bool(int(mac.replace("-", ":").split(":")[0], 16) & 0x02)
    except (ValueError, IndexError):
        return False


def short_name(org: str) -> str:
    """'Xiaomi Communications Co Ltd' → 'Xiaomi'; 'Apple, Inc.' → 'Apple'."""
    s = org.strip()
    for _ in range(3):   # хвостов может быть несколько: «… Technologies Co., Ltd.»
        t = _SUFFIX.sub("", s).strip(" ,.")
        if not t or t == s:
            break
        s = t
    return s or org.strip()


class OuiDB:
    def __init__(self, path: Path | str | None = None):
        self.path = Path(path) if path else DEFAULT_PATH
        self._map: dict[str, str] = {}
        self.load()

    def load(self) -> int:
        self._map = {}
        if not self.path.exists():
            return 0
        try:
            with open(self.path, encoding="utf-8", newline="") as f:
                for row in csv.reader(f):
                    # IEEE: Registry, Assignment (6 hex), Organization Name, Organization Address
                    if len(row) < 3:
                        continue
                    prefix = row[1].strip().upper()
                    if _HEX6.match(prefix) and row[2].strip():
                        self._map[prefix] = short_name(row[2])
        except (OSError, UnicodeDecodeError, csv.Error) as e:
            log.warning("База производителей %s не прочитана: %s", self.path, e)
            self._map = {}
        if self._map:
            log.info("База производителей: %d записей", len(self._map))
        return len(self._map)

    @property
    def loaded(self) -> bool:
        return bool(self._map)

    def vendor(self, mac: str) -> str | None:
        if not mac or is_random(mac):
            return None
        return self._map.get(mac.replace(":", "").replace("-", "").upper()[:6])


def icon_for_vendor(vendor: str | None) -> str | None:
    if not vendor:
        return None
    v = vendor.lower()
    for icon, pattern in _VENDOR_ICON:
        if re.search(pattern, v):
            return icon
    return None


def update(path: Path | str = DEFAULT_PATH, url: str = IEEE_URL) -> int:
    """Скачать свежую базу IEEE. Пишем во временный файл и подменяем атомарно."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "NetMap-home-network-map"})
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".oui-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(req, timeout=60) as resp:
            while chunk := resp.read(1 << 16):
                out.write(chunk)
        n = OuiDB(tmp).load()
        if n < 1000:   # что-то не то (страница ошибки, обрезанный файл) — старую базу не трогаем
            raise RuntimeError(f"в скачанном файле всего {n} записей — похоже, это не база IEEE")
        os.replace(tmp, path)
        return n
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


if __name__ == "__main__":
    if "--update" not in sys.argv:
        print("Использование: python -m netmap.oui --update   (скачать базу производителей в data/oui.csv)")
        sys.exit(0)
    print(f"Скачиваю {IEEE_URL} …")
    try:
        count = update()
    except Exception as e:
        print(f"Не получилось: {e}")
        sys.exit(1)
    print(f"Готово: {count} производителей в {DEFAULT_PATH}. Перезапустите NetMap.")
