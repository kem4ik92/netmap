"""Адаптер Xiaomi / Redmi Router AC2100 (родная прошивка MiWiFi).

СТАТУС: НЕ ПРОВЕРЕНО на реальном роутере. Написано по известному
неофициальному API MiWiFi. Проверить дома (см. TODO.md, этап 3).
"""
import hashlib
import json
import random
import re
import time
import urllib.parse
import urllib.request

from .base import LAN, WIFI5, WIFI24, Device, Router, RouterInfo

# Публичный ключ из JS страницы входа MiWiFi (одинаков у большинства прошивок;
# если на странице другой — берём со страницы).
_DEFAULT_KEY = "a2ffa5c9be07488bbb04a3a47d3c5f6a"
# Поле type в devicelist: 0 — кабель, 1 — 2.4 ГГц, 2 — 5 ГГц (проверить дома)
_TYPE_MAP = {0: LAN, 1: WIFI24, 2: WIFI5}


class XiaomiError(RuntimeError):
    pass


class XiaomiRouter(Router):
    name = "xiaomi"

    def __init__(self, host: str, password: str, timeout: float = 5.0):
        if not password:
            raise XiaomiError("Не задан ROUTER_PASSWORD в .env")
        self.base = f"http://{host}/cgi-bin/luci"
        self.password = password
        self.timeout = timeout
        self.token: str | None = None
        self._status: dict = {}

    # ---------- HTTP ----------
    def _get(self, url: str) -> str:
        with urllib.request.urlopen(url, timeout=self.timeout) as r:
            return r.read().decode("utf-8", "replace")

    def _post(self, url: str, data: dict) -> str:
        body = urllib.parse.urlencode(data).encode()
        with urllib.request.urlopen(url, body, timeout=self.timeout) as r:
            return r.read().decode("utf-8", "replace")

    # ---------- вход ----------
    def login(self) -> None:
        page = self._get(f"{self.base}/web")
        key = _find(page, r"key:\s*'([0-9a-f]+)'") or _DEFAULT_KEY
        device_id = _find(page, r"deviceId\s*=\s*'([^']+)'") or "00:00:00:00:00:00"
        new_mode = _find(page, r"newEncryptMode\s*[:=]\s*(\d)") == "1"
        h = hashlib.sha256 if new_mode else hashlib.sha1

        nonce = f"0_{device_id}_{int(time.time())}_{random.randint(0, 9999)}"
        pwd = h((nonce + h((self.password + key).encode()).hexdigest()).encode()).hexdigest()
        resp = json.loads(self._post(f"{self.base}/api/xqsystem/login",
                                     {"username": "admin", "password": pwd,
                                      "logtype": "2", "nonce": nonce}))
        if resp.get("code") != 0 or "token" not in resp:
            raise XiaomiError(f"Вход не удался: {resp}")
        self.token = resp["token"]

    def _api(self, path: str) -> dict:
        for attempt in range(2):
            if not self.token:
                self.login()
            data = json.loads(self._get(f"{self.base}/;stok={self.token}/api/{path}"))
            if data.get("code") == 0:
                return data
            self.token = None  # токен протух — войдём заново
        raise XiaomiError(f"API {path}: {data}")

    # ---------- данные ----------
    def get_devices(self) -> list[Device]:
        devlist = self._api("misystem/devicelist").get("list", [])
        self._status = self._api("misystem/status")
        status = self._status.get("dev", [])
        speeds = {d.get("mac", "").upper(): d for d in status}

        out = []
        for d in devlist:
            if not d.get("online", 1):
                continue
            mac = d.get("mac", "").upper()
            ips = d.get("ip") or [{}]
            ip = ips[0].get("ip", "") if isinstance(ips, list) else str(ips)
            s = speeds.get(mac, {})
            down = _num(s.get("downspeed", ips[0].get("downspeed") if isinstance(ips, list) else 0))
            up = _num(s.get("upspeed", ips[0].get("upspeed") if isinstance(ips, list) else 0))
            out.append(Device(
                mac=mac, ip=ip,
                hostname=d.get("name") or d.get("oname") or "",
                conn=_TYPE_MAP.get(int(d.get("type", 0) or 0), LAN),
                down_bps=down, up_bps=up,
            ))
        return out

    def get_info(self):
        """Состояние из того же ответа misystem/status (лишнего запроса нет). НЕ ПРОВЕРЕНО дома:
        имена полей — по известному API; чего нет в ответе, то в панели не показывается."""
        s = self._status
        hw, cpu, mem = (s.get(k) if isinstance(s.get(k), dict) else {} for k in ("hardware", "cpu", "mem"))
        return RouterInfo(
            model=str(hw.get("platform") or "") or None,
            firmware=str(hw.get("version") or "") or None,
            uptime_s=_num(s.get("upTime")) or None,
            cpu_pct=_pct(cpu.get("load")),
            mem_pct=_pct(mem.get("usage")),
            temp_c=_num(s.get("temperature")) or None,   # 0 = датчика нет
        )

    def set_limit(self, mac, down_kbps, up_kbps):
        raise NotImplementedError("Ограничение скорости для Xiaomi — этап 4, нужно проверить API дома")

    def set_blocked(self, mac, blocked):
        raise NotImplementedError("Блокировка для Xiaomi — этап 4, нужно проверить API дома")


def _find(text: str, pattern: str) -> str | None:
    m = re.search(pattern, text)
    return m.group(1) if m else None


def _pct(v) -> float | None:
    """Доля 0…1 → проценты; нет значения или вне диапазона → None."""
    if v is None:
        return None
    n = _num(v)
    return n * 100 if 0 <= n <= 1 else None


def _num(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0
