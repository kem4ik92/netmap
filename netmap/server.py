"""HTTP-сервер: веб-панель и JSON API. Только стандартная библиотека."""
import ipaddress
import json
import math
import logging
import os
import re
import socket
import time
from dataclasses import asdict
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from .auth import COOKIE, Auth, AuthError
from .collector import Collector
from .db import DB
from .monitor import Monitor, health
from .icons import ICONS, guess_icon
from .oui import OuiDB, icon_for_vendor, is_random
from .speedtest import EVERY, SpeedTester

log = logging.getLogger("netmap.server")
STATIC = Path(__file__).parent / "static"
MAC_RE = re.compile(r"^[0-9A-F]{2}(:[0-9A-F]{2}){5}$")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
MONTH_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")
# Content-Security-Policy: страница берёт скрипты и стили только со своего адреса.
# Если в имени устройства (его задаёт кто угодно в Wi-Fi) окажется HTML — он не выполнится,
# даже если где-то в панели закрадётся ошибка вывода.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
       "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
CTYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}


class ApiError(Exception):
    def __init__(self, status: int, msg: str):
        super().__init__(msg)
        self.status = status


class App:
    """Логика API, отделённая от HTTP — удобно тестировать."""

    def __init__(self, db: DB, collector: Collector, auth: Auth | None = None, save_pin=None, oui: OuiDB | None = None,
                 monitor: Monitor | None = None, speed: SpeedTester | None = None):
        self.db = db
        self.collector = collector
        self.auth = auth or Auth(None)
        self.monitor = monitor or Monitor(db, lambda: ([], False))   # не запущен — «Идёт проверка…»
        self.speed = speed or SpeedTester(db)
        self.oui = oui   # None — база производителей не используется (тесты)
        # save_pin(new) -> предупреждение или None; по умолчанию новый PIN живёт только в памяти
        self.save_pin = save_pin or (lambda new: "Новый PIN действует до перезапуска программы.")

    @property
    def router(self):
        return self.collector.router

    # ---------- сведения об устройстве ----------
    def _vendor(self, mac: str) -> str | None:
        return self.oui.vendor(mac) if self.oui else None

    def _icon_auto(self, mac: str, hostname: str | None) -> str:
        icon = guess_icon(hostname)
        if icon == "unknown":
            icon = icon_for_vendor(self._vendor(mac)) or icon
        return icon

    def _name(self, mac: str, alias: str | None, hostname: str | None) -> str:
        """Своё имя → имя в сети → «Производитель …44:55» → MAC."""
        if alias or hostname:
            return alias or hostname
        vendor = self._vendor(mac)
        return f"{vendor} …{mac[-5:]}" if vendor else mac

    # ---------- чтение ----------
    def state(self) -> dict:
        midnight = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        today = {r["mac"]: r for r in self.db.query(
            "SELECT mac, SUM(down_bytes) d, SUM(up_bytes) u FROM usage WHERE hour >= ? GROUP BY mac",
            (int(midnight // 3600 * 3600),))}
        layout = {r["mac"]: {"x": r["x"], "y": r["y"]} for r in self.db.query("SELECT * FROM layout")}
        devices = []
        for d in self.db.query("SELECT * FROM devices ORDER BY online DESC, down_bps DESC"):
            t = today.get(d["mac"], {})
            d["today_down"] = t.get("d") or 0
            d["today_up"] = t.get("u") or 0
            d["vendor"] = self._vendor(d["mac"])
            d["random_mac"] = is_random(d["mac"])
            d["icon_auto"] = self._icon_auto(d["mac"], d["hostname"])
            d["name"] = self._name(d["mac"], d["alias"], d["hostname"])
            d["pos"] = layout.get(d["mac"])
            devices.append(d)
        events = self.db.query("SELECT * FROM events ORDER BY id DESC LIMIT 100")
        net, speed = self.monitor.snapshot(), self.speed.snapshot()
        info = asdict(self.collector.router_info) if self.collector.router_info else None
        return {"net": net, "speed": speed, "router_info": info,
                "health": health(net, self.collector.last_error, info, speed, sum(not d["known"] for d in devices)),
                "router": self.router.name, "error": self.collector.last_error, "auth": self.auth.enabled,
                "oui": bool(self.oui and self.oui.loaded),
                "now": time.time(), "devices": devices, "events": events, "icons": ICONS}

    def pulse(self, hours: int) -> list[dict]:
        return self.monitor.history(max(1, min(hours, 24 * 7)))

    def usage(self, mac: str, hours: int) -> list[dict]:
        self._device(mac)
        hours = max(1, min(hours, 24 * 62))
        since = int((time.time() - hours * 3600) // 3600 * 3600)
        return self.db.query("SELECT hour, down_bytes, up_bytes FROM usage WHERE mac=? AND hour>=? ORDER BY hour",
                             (mac, since))

    def month(self, month: str | None, now: float | None = None) -> dict:
        """Итог трафика за календарный месяц (по местному времени). month = 'ГГГГ-ММ'."""
        today = datetime.fromtimestamp(time.time() if now is None else now)
        if month:
            m = MONTH_RE.match(month)
            if not m:
                raise ApiError(400, "месяц в формате ГГГГ-ММ")
            year, mon = int(m.group(1)), int(m.group(2))
        else:
            year, mon = today.year, today.month
        start_dt = datetime(year, mon, 1)
        end_dt = datetime(year + (mon == 12), mon % 12 + 1, 1)
        start, end = start_dt.timestamp(), end_dt.timestamp()

        rows = self.db.query(
            "SELECT u.mac, SUM(u.down_bytes) AS down, SUM(u.up_bytes) AS up,"
            " d.alias, d.hostname, d.icon"
            " FROM usage u LEFT JOIN devices d ON d.mac = u.mac"
            " WHERE u.hour >= ? AND u.hour < ? GROUP BY u.mac", (start, end))
        total_down = sum(r["down"] or 0 for r in rows)
        total_up = sum(r["up"] or 0 for r in rows)
        total = total_down + total_up
        devices = []
        for r in rows:
            both = (r["down"] or 0) + (r["up"] or 0)
            devices.append({
                "mac": r["mac"], "name": self._name(r["mac"], r["alias"], r["hostname"]),
                "icon": r["icon"] or self._icon_auto(r["mac"], r["hostname"]),
                "down": r["down"] or 0, "up": r["up"] or 0,
                "share": both / total if total else 0,
            })
        devices.sort(key=lambda d: d["down"] + d["up"], reverse=True)

        # За сколько дней месяца есть данные (ПК мог быть выключен)
        hours = self.db.query("SELECT DISTINCT hour FROM usage WHERE hour >= ? AND hour < ?", (start, end))
        days_with_data = len({datetime.fromtimestamp(h["hour"]).date() for h in hours})
        days_in_month = (end_dt - start_dt).days
        is_current = (year, mon) == (today.year, today.month)
        days_so_far = today.day if is_current else days_in_month

        return {
            "month": f"{year:04d}-{mon:02d}", "current": is_current,
            "total_down": total_down, "total_up": total_up,
            "days_with_data": days_with_data, "days_in_month": days_in_month, "days_so_far": days_so_far,
            "devices": devices, "months": self._months(today),
        }

    def _months(self, today: datetime) -> list[str]:
        """Все месяцы от первого с данными до текущего, новые сверху."""
        first = self.db.one("SELECT MIN(hour) AS h FROM usage")
        if not first or first["h"] is None:
            return [f"{today.year:04d}-{today.month:02d}"]
        d = datetime.fromtimestamp(first["h"])
        y, m = d.year, d.month
        out = []
        while (y, m) <= (today.year, today.month):
            out.append(f"{y:04d}-{m:02d}")
            y, m = y + (m == 12), m % 12 + 1
        return out[::-1]

    def schedules(self, mac: str | None) -> list[dict]:
        if mac:
            return self.db.query("SELECT * FROM schedules WHERE mac=? ORDER BY id", (mac,))
        return self.db.query("SELECT * FROM schedules ORDER BY id")

    # ---------- изменения ----------
    def update_device(self, b: dict) -> dict:
        mac = self._device(b.get("mac"))["mac"]
        if "alias" in b:
            alias = str(b["alias"] or "").strip()[:60] or None
            self.db.exec("UPDATE devices SET alias=? WHERE mac=?", (alias, mac))
        if "icon" in b:
            icon = b["icon"] or None
            if icon is not None and icon not in ICONS:
                raise ApiError(400, "неизвестная иконка")
            self.db.exec("UPDATE devices SET icon=? WHERE mac=?", (icon, mac))
        if "known" in b:
            self.db.exec("UPDATE devices SET known=? WHERE mac=?", (1 if b["known"] else 0, mac))
        return {"ok": True}

    def mark_all_known(self) -> dict:
        self.db.exec("UPDATE devices SET known=1")
        return {"ok": True}

    def set_limit(self, b: dict) -> dict:
        mac = self._device(b.get("mac"))["mac"]
        down = _opt_int(b.get("down_kbps"))
        up = _opt_int(b.get("up_kbps"))
        self._router_call(lambda: self.router.set_limit(mac, down, up))
        self.db.exec("UPDATE devices SET limit_down=?, limit_up=? WHERE mac=?", (down, up, mac))
        txt = "ограничение снято" if down is None and up is None else \
            f"ограничение: ↓ {down or '∞'} / ↑ {up or '∞'} кбит/с"
        self.db.event(time.time(), mac, "action", txt)
        return {"ok": True}

    def set_block(self, b: dict) -> dict:
        d = self._device(b.get("mac"))
        blocked = bool(b.get("blocked"))
        self._router_call(lambda: self.router.set_blocked(d["mac"], blocked or bool(d["sched_block"])))
        self.db.exec("UPDATE devices SET blocked=? WHERE mac=?", (int(blocked), d["mac"]))
        if blocked:  # не ждать следующего опроса роутера
            self.db.exec("UPDATE devices SET down_bps=0, up_bps=0 WHERE mac=?", (d["mac"],))
        self.db.event(time.time(), d["mac"], "action", "заблокировано вручную" if blocked else "разблокировано")
        return {"ok": True}

    def add_schedule(self, b: dict) -> dict:
        mac = self._device(b.get("mac"))["mac"]
        days = "".join(sorted(set(c for c in str(b.get("days", "")) if c in "0123456")))
        start, end = b.get("start", ""), b.get("end", "")
        if not days or not TIME_RE.match(start) or not TIME_RE.match(end) or start == end:
            raise ApiError(400, "укажите дни и время в формате ЧЧ:ММ (начало ≠ конец)")
        sid = self.db.exec("INSERT INTO schedules (mac, days, start, end) VALUES (?,?,?,?)", (mac, days, start, end))
        self.collector.apply_schedules(time.time())
        return {"ok": True, "id": sid}

    def delete_schedule(self, b: dict) -> dict:
        self.db.exec("DELETE FROM schedules WHERE id=?", (_opt_int(b.get("id")),))
        self.collector.apply_schedules(time.time())
        return {"ok": True}

    def run_speedtest(self, b: dict) -> dict:
        if not self.speed.start_test():
            raise ApiError(409, "тест уже идёт")
        return {"ok": True}

    def speed_settings(self, b: dict) -> dict:
        every, pct = _opt_int(b.get("every")) or 0, _opt_int(b.get("alert_pct")) or 0
        plan = _opt_float(b.get("plan"))
        if every not in EVERY:
            raise ApiError(400, "неизвестная частота теста")
        if not 10 <= pct <= 100:
            raise ApiError(400, "порог тревоги — от 10 до 100%")
        if plan is not None and not 1 <= plan <= 10000:
            raise ApiError(400, "скорость по тарифу — от 1 до 10000 Мбит/с")
        self.speed.save_settings(every, plan, pct)
        return {"ok": True}

    def set_layout(self, b: dict) -> dict:
        mac = self._device(b.get("mac"))["mac"]
        x, y = _opt_float(b.get("x")), _opt_float(b.get("y"))
        if x is None or y is None or abs(x) > 5000 or abs(y) > 5000:
            raise ApiError(400, "неверное место на карте")
        self.db.exec("INSERT OR REPLACE INTO layout (mac, x, y) VALUES (?,?,?)", (mac, x, y))
        return {"ok": True}

    def reset_layout(self, b: dict) -> dict:
        self.db.exec("DELETE FROM layout")
        return {"ok": True}

    # ---------- помощники ----------
    def _device(self, mac) -> dict:
        mac = str(mac or "").upper()
        if not MAC_RE.match(mac):
            raise ApiError(400, "неверный MAC")
        d = self.db.one("SELECT * FROM devices WHERE mac=?", (mac,))
        if not d:
            raise ApiError(404, "устройство не найдено")
        return d

    @staticmethod
    def _router_call(fn):
        try:
            fn()
        except NotImplementedError as e:
            raise ApiError(501, str(e))
        except Exception as e:
            raise ApiError(502, f"роутер не выполнил команду: {e}")


def host_allowed(host_header: str | None, extra: set[str] | None = None) -> bool:
    """Защита от DNS rebinding: чужой сайт может подменить свой адрес на 127.0.0.1 и читать
    панель из браузера (без PIN — и управлять). Поэтому принимаем только запросы, в которых
    Host — IP-адрес, localhost, имя этого компьютера или имя из NETMAP_ALLOWED_HOSTS."""
    if not host_header:
        return True   # HTTP/1.0 без Host — браузеры так не делают
    host = host_header.strip().lower()
    if host.startswith("["):                       # [::1]:8080
        host = host[1:host.find("]")] if "]" in host else host[1:]
    elif host.count(":") == 1:                     # 192.168.31.5:8080
        host = host.split(":")[0]
    host = host.rstrip(".")
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        pass
    if host == "localhost" or host.endswith(".localhost"):
        return True
    me = socket.gethostname().lower()
    if host == me or host.split(".")[0] == me.split(".")[0]:   # desktop-home, desktop-home.lan
        return True
    return host in (extra or set())


def _allowed_hosts_env() -> set[str]:
    return {h.strip().lower() for h in os.environ.get("NETMAP_ALLOWED_HOSTS", "").split(",") if h.strip()}


def _opt_int(v):
    if v in (None, "", 0, "0"):
        return None
    try:
        n = int(v)
    except (TypeError, ValueError):
        raise ApiError(400, f"ожидалось число: {v!r}")
    if n < 0:
        raise ApiError(400, "число должно быть положительным")
    return n


def _opt_float(v):
    if v in (None, ""):
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        n = math.nan
    if not math.isfinite(n):
        raise ApiError(400, f"ожидалось число: {v!r}")
    return n


def make_handler(app: App):
    allowed_extra = _allowed_hosts_env()

    class Handler(BaseHTTPRequestHandler):
        server_version = "NetMap"
        timeout = 15   # медленное или зависшее соединение не держит поток вечно

        def log_message(self, fmt, *args):
            log.debug(fmt, *args)

        def _send(self, status: int, body: bytes, ctype: str, headers: dict | None = None):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy", CSP)
            self.send_header("Referrer-Policy", "no-referrer")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, obj, headers: dict | None = None):
            self._send(status, json.dumps(obj, ensure_ascii=False).encode(), "application/json; charset=utf-8", headers)

        # ---------- PIN ----------
        def _token(self) -> str | None:
            # Разбираем вручную: SimpleCookie молча отбрасывает все cookie после первой «кривой»
            # (их могут оставить другие программы на том же адресе) — и вход терялся бы.
            for part in (self.headers.get("Cookie") or "").split(";"):
                k, sep, v = part.strip().partition("=")
                if sep and k == COOKIE and v:
                    return v.strip('"')
            return None

        def _host_ok(self) -> bool:
            """True — Host допустим; иначе ответ 421 уже отправлен."""
            if host_allowed(self.headers.get("Host"), allowed_extra):
                return True
            log.warning("Отклонён запрос с Host=%r от %s", self.headers.get("Host"), self.client_address[0])
            self._json(421, {"error": "Неизвестное имя сервера. Откройте панель по IP-адресу "
                                      "или добавьте имя в NETMAP_ALLOWED_HOSTS в .env"})
            return False

        def _fail(self, where: str):
            """Неожиданная ошибка: в журнал и понятный ответ вместо оборванного соединения."""
            log.exception("Ошибка обработки %s %s", where, self.path)
            try:
                self._json(500, {"error": "внутренняя ошибка, подробности в журнале программы"})
            except OSError:
                pass

        def _need_pin(self) -> bool:
            """True — запрос не авторизован, ответ 401 уже отправлен."""
            if app.auth.check(self._token()):
                return False
            self._json(401, {"error": "Введите PIN-код", "login": True})
            return True

        def _login(self, body: dict):
            ip = self.client_address[0]
            try:
                token = app.auth.login(ip, str(body.get("pin", "")))
            except AuthError as e:
                if e.attempt:
                    app.db.event(time.time(), None, "error", f"Неверный PIN с адреса {ip}")
                return self._json(e.status, {"error": str(e)})
            # Без Max-Age/Expires — cookie живёт до закрытия браузера
            cookie = f"{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict"
            self._json(200, {"ok": True}, {"Set-Cookie": cookie})

        def _change_pin(self, body: dict):
            ip = self.client_address[0]
            try:
                app.auth.change_pin(self._token(), ip, str(body.get("current", "")), str(body.get("new", "")))
            except AuthError as e:
                if e.attempt:
                    app.db.event(time.time(), None, "error", f"Неверный текущий PIN при смене PIN с адреса {ip}")
                return self._json(e.status, {"error": str(e)})
            warning = app.save_pin(app.auth.pin)
            app.db.event(time.time(), None, "action",
                         f"PIN-код изменён с адреса {ip}; на других устройствах выполнен выход")
            self._json(200, {"ok": True, "warning": warning})

        def _logout(self):
            app.auth.logout(self._token())
            self._json(200, {"ok": True}, {"Set-Cookie": f"{COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"})

        def do_GET(self):
            if not self._host_ok():
                return
            u = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            try:
                if u.path == "/":
                    return self._static("index.html")
                if u.path.startswith("/static/"):
                    return self._static(u.path[len("/static/"):])
                if u.path.startswith("/api/") and self._need_pin():
                    return
                if u.path == "/api/state":
                    return self._json(200, app.state())
                if u.path == "/api/usage":
                    return self._json(200, app.usage(q.get("mac", "").upper(), int(q.get("hours", 24))))
                if u.path == "/api/schedules":
                    return self._json(200, app.schedules(q.get("mac", "").upper() or None))
                if u.path == "/api/month":
                    return self._json(200, app.month(q.get("month") or None))
                if u.path == "/api/pulse":
                    return self._json(200, app.pulse(int(q.get("hours", 1))))
                if u.path == "/api/speedtests":
                    return self._json(200, app.speed.history())
                self._json(404, {"error": "не найдено"})
            except ApiError as e:
                self._json(e.status, {"error": str(e)})
            except ValueError as e:
                self._json(400, {"error": str(e)})
            except Exception:
                self._fail("GET")

        def do_POST(self):
            if not self._host_ok():
                return
            # Защита от запросов с чужих сайтов: только JSON (браузер тогда делает
            # CORS-preflight, который мы не разрешаем) и только с того же адреса.
            if not (self.headers.get("Content-Type") or "").startswith("application/json"):
                return self._json(415, {"error": "нужен application/json"})
            origin = self.headers.get("Origin")
            if origin and urlparse(origin).netloc != self.headers.get("Host"):
                return self._json(403, {"error": "чужой источник"})
            try:
                n = int(self.headers.get("Content-Length") or 0)
                if n < 0 or n > 65536:   # отрицательная длина подвесила бы чтение до закрытия соединения
                    return self._json(413, {"error": "слишком большой запрос"})
                body = json.loads(self.rfile.read(n) or b"{}")
                body = body if isinstance(body, dict) else {}
                path = urlparse(self.path).path
                if path == "/api/login":
                    return self._login(body)
                if path == "/api/logout":
                    return self._logout()
                if self._need_pin():
                    return
                if path == "/api/pin":
                    return self._change_pin(body)
                routes = {
                    "/api/device": app.update_device,
                    "/api/known_all": lambda b: app.mark_all_known(),
                    "/api/limit": app.set_limit,
                    "/api/block": app.set_block,
                    "/api/schedules": app.add_schedule,
                    "/api/speedtest": app.run_speedtest,
                    "/api/speedtest/settings": app.speed_settings,
                    "/api/layout": app.set_layout,
                    "/api/layout/reset": app.reset_layout,
                    "/api/schedules/delete": app.delete_schedule,
                }
                fn = routes.get(path)
                if not fn:
                    return self._json(404, {"error": "не найдено"})
                self._json(200, fn(body))
            except ApiError as e:
                self._json(e.status, {"error": str(e)})
            except (ValueError, RecursionError):   # JSONDecodeError, кодировка, Content-Length, [[[[…
                self._json(400, {"error": "неверный JSON"})
            except Exception:
                self._fail("POST")

        def _static(self, name: str):
            path = (STATIC / name).resolve()
            if STATIC.resolve() not in path.parents or not path.is_file():
                return self._json(404, {"error": "не найдено"})
            self._send(200, path.read_bytes(), CTYPES.get(path.suffix, "application/octet-stream"))

    return Handler


class _Server(ThreadingHTTPServer):
    # В Windows SO_REUSEADDR (его включает HTTPServer) позволяет второй программе занять тот же порт:
    # второй NetMap запустился бы молча, а чужая программа могла бы перехватить порт панели.
    # Поэтому в Windows порт закрепляется монопольно.
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def serve(app: App, host: str, port: int) -> ThreadingHTTPServer:
    return _Server((host, port), make_handler(app))
