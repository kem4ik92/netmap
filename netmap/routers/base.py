from dataclasses import dataclass

# Тип подключения устройства
LAN, WIFI24, WIFI5 = "lan", "wifi24", "wifi5"


@dataclass
class Device:
    mac: str            # всегда в верхнем регистре, AA:BB:CC:DD:EE:FF
    ip: str
    hostname: str
    conn: str           # LAN / WIFI24 / WIFI5
    down_bps: float     # текущая скорость загрузки, байт/с
    up_bps: float       # текущая скорость отдачи, байт/с


@dataclass
class RouterInfo:
    """Состояние самого роутера. None — роутер этого не сообщает."""
    model: str | None = None
    firmware: str | None = None
    uptime_s: float | None = None
    cpu_pct: float | None = None
    mem_pct: float | None = None
    temp_c: float | None = None


class Router:
    """Общий интерфейс адаптера роутера."""

    name = "router"

    def get_devices(self) -> list[Device]:
        """Устройства, которые сейчас в сети."""
        raise NotImplementedError

    def get_info(self) -> RouterInfo | None:
        """Состояние роутера. Вызывается сразу после get_devices(). None — не поддерживается."""
        return None

    def set_limit(self, mac: str, down_kbps: int | None, up_kbps: int | None) -> None:
        """Ограничить скорость (None = без ограничения)."""
        raise NotImplementedError

    def set_blocked(self, mac: str, blocked: bool) -> None:
        """Полностью закрыть или открыть устройству доступ в интернет."""
        raise NotImplementedError
