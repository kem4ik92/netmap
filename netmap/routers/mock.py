"""Фейковый роутер для разработки без доступа к домашней сети."""
import random
import time

from .base import LAN, WIFI5, WIFI24, Device, Router, RouterInfo

# mac, ip, hostname, conn, средняя скорость загрузки (КБ/с), вероятность быть онлайн
_PROFILES = [
    ("A4:83:E7:10:00:01", "192.168.31.10", "DESKTOP-HOME", LAN, 400, 0.95),
    ("70:85:C2:10:00:02", "192.168.31.11", "NAS", LAN, 50, 1.0),
    ("C8:7F:54:10:00:03", "192.168.31.20", "LG-webOS-TV", WIFI5, 2500, 0.8),
    ("44:65:0D:10:00:04", "192.168.31.21", "Yandex-Station", WIFI24, 40, 1.0),
    ("F0:18:98:10:00:05", "192.168.31.30", "iPhone", WIFI5, 300, 0.9),
    ("D8:CE:3A:10:00:06", "192.168.31.31", "Redmi-Note-12", WIFI5, 250, 0.85),
    ("3C:22:FB:10:00:07", "192.168.31.32", "MacBook-Air", WIFI5, 600, 0.7),
    ("28:6C:07:10:00:08", "192.168.31.40", "Mi-Robot-Vacuum", WIFI24, 2, 1.0),
    ("B0:4A:39:10:00:09", "192.168.31.41", "Xiaomi-Lamp", WIFI24, 1, 1.0),
    ("00:D8:61:10:00:0A", "192.168.31.12", "PlayStation", LAN, 1200, 0.5),
    ("5C:E5:0C:10:00:0B", "192.168.31.42", "", WIFI24, 5, 1.0),
]
# «Незнакомец», который подключится через ~минуту работы
_STRANGER = ("9A:11:22:33:44:55", "192.168.31.99", "android-7f3a", WIFI24, 150, 1.0)


class MockRouter(Router):
    name = "mock"

    def __init__(self, stranger_after: float = 60.0):
        self._start = time.time()
        self._stranger_after = stranger_after
        self._online = {p[0]: True for p in _PROFILES}
        self._limits: dict[str, tuple] = {}
        self._blocked: set[str] = set()

    def get_devices(self) -> list[Device]:
        profiles = list(_PROFILES)
        if time.time() - self._start > self._stranger_after:
            profiles.append(_STRANGER)
        out = []
        for mac, ip, host, conn, avg_kb, p_online in profiles:
            # иногда устройство уходит из сети / возвращается
            if random.random() < 0.03:
                self._online[mac] = random.random() < p_online
            if not self._online.get(mac, True):
                continue
            down = max(0.0, random.gauss(avg_kb, avg_kb * 0.5)) * 1024
            up = down * random.uniform(0.05, 0.2)
            if mac in self._blocked:
                down = up = 0.0
            elif mac in self._limits:
                ld, lu = self._limits[mac]
                if ld:  # кбит/с → байт/с
                    down = min(down, ld * 1000 / 8)
                if lu:
                    up = min(up, lu * 1000 / 8)
            out.append(Device(mac, ip, host, conn, down, up))
        return out

    def get_info(self):
        return RouterInfo(model="Тестовый роутер", firmware="0.0.0-mock",
                          uptime_s=time.time() - self._start + 11 * 86400 + 5 * 3600,
                          cpu_pct=random.uniform(8, 35), mem_pct=random.uniform(46, 50), temp_c=random.uniform(51, 54))

    def set_limit(self, mac, down_kbps, up_kbps):
        if down_kbps is None and up_kbps is None:
            self._limits.pop(mac, None)
        else:
            self._limits[mac] = (down_kbps, up_kbps)

    def set_blocked(self, mac, blocked):
        (self._blocked.add if blocked else self._blocked.discard)(mac)
