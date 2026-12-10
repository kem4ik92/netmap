"""Запуск: python -m netmap [--mock] [--host 0.0.0.0] [--port 8080]"""
import argparse
import logging
import os
from pathlib import Path

from .auth import Auth
from .collector import Collector
from .db import DB
from .routers import make_router
from .server import App, serve

ROOT = Path(__file__).resolve().parent.parent


def load_env(path: Path) -> None:
    """Простейший разбор .env: KEY=VALUE, строки с # пропускаются."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def main():
    load_env(ROOT / ".env")
    p = argparse.ArgumentParser(prog="netmap", description="Карта домашней сети")
    p.add_argument("--mock", action="store_true", help="фейковый роутер (для разработки без домашней сети)")
    p.add_argument("--host", default="127.0.0.1",
                   help="адрес панели; 0.0.0.0 — чтобы открывать с телефона в домашней сети")
    p.add_argument("--port", type=int, default=8080)
    p.add_argument("--db", default=None, help="путь к базе (по умолчанию data/netmap.db или data/mock.db)")
    a = p.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    kind = "mock" if a.mock else os.environ.get("ROUTER_TYPE", "xiaomi")
    try:
        router = make_router(kind, host=os.environ.get("ROUTER_HOST", "192.168.31.1"),
                             password=os.environ.get("ROUTER_PASSWORD", ""))
    except Exception as e:  # нет пароля, неизвестный тип роутера и т.п.
        p.exit(2, f"Ошибка настройки: {e}\n"
                  "Скопируйте .env.example в .env и заполните его (см. README.md),\n"
                  "или запустите тестовый режим: python -m netmap --mock\n")
    pin = os.environ.get("PANEL_PIN", "").strip() or None
    try:
        auth = Auth(pin)
    except ValueError as e:
        p.exit(2, f"Ошибка настройки: {e}\n")
    if not auth.enabled and a.host not in ("127.0.0.1", "localhost", "::1"):
        p.exit(2, f"Панель открыта для сети (--host {a.host}), но PIN-код не задан.\n"
                  "Впишите в .env строку PANEL_PIN=<4–8 цифр> или запускайте без --host.\n")

    # Отдельная база для mock, чтобы тестовые данные не смешались с настоящими
    db = DB(a.db or ROOT / "data" / ("mock.db" if kind == "mock" else "netmap.db"))
    collector = Collector(db, router, float(os.environ.get("POLL_SECONDS", 5)))
    collector.start()

    httpd = serve(App(db, collector, auth), a.host, a.port)
    shown = "127.0.0.1" if a.host in ("0.0.0.0", "") else a.host
    logging.info("NetMap: роутер=%s, панель http://%s:%d, PIN %s  (Ctrl+C — выход)",
                 kind, shown, a.port, "включён" if auth.enabled else "не задан")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        collector.stop()
        httpd.server_close()


if __name__ == "__main__":
    main()
