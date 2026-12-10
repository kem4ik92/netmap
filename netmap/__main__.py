"""Запуск: python -m netmap [--mock] [--host 0.0.0.0] [--port 8080]"""
import argparse
import logging
import os
from pathlib import Path

from .auth import Auth
from .collector import Collector
from .db import DB
from .envfile import load_env, set_env_value
from .oui import OuiDB
from .routers import make_router
from .server import App, serve

ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = ROOT / ".env"


def make_pin_saver(pin_in_file: bool):
    """Как сохранять новый PIN. Возвращает предупреждение или None, если всё сохранено."""
    def save(new_pin: str) -> str | None:
        if not pin_in_file:
            return ("PIN задан переменной окружения PANEL_PIN, а не в .env. Новый PIN действует "
                    "до перезапуска программы — обновите переменную окружения.")
        try:
            set_env_value(ENV_PATH, "PANEL_PIN", new_pin)
            return None
        except OSError as e:
            return f"Не удалось записать .env ({e}). Новый PIN действует до перезапуска программы."
    return save


def main():
    from_file = load_env(ENV_PATH)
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
    oui = OuiDB()   # data/oui.csv, если пользователь скачал базу (python -m netmap.oui --update)
    if not oui.loaded:
        logging.info("База производителей не загружена — чтобы видеть производителя устройств, "
                     "выполните: python -m netmap.oui --update")
    collector = Collector(db, router, float(os.environ.get("POLL_SECONDS", 5)), oui=oui)
    collector.start()

    app = App(db, collector, auth, save_pin=make_pin_saver("PANEL_PIN" in from_file), oui=oui)
    httpd = serve(app, a.host, a.port)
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
