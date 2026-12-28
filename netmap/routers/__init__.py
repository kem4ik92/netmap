from .base import Device, Router, RouterInfo


def make_router(kind: str, **cfg) -> Router:
    if kind == "mock":
        from .mock import MockRouter
        return MockRouter()
    if kind == "xiaomi":
        from .xiaomi import XiaomiRouter
        return XiaomiRouter(cfg["host"], cfg["password"])
    raise ValueError(f"Неизвестный тип роутера: {kind}")


__all__ = ["Device", "Router", "RouterInfo", "make_router"]
