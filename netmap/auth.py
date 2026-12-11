"""PIN-код панели: сессии и защита от подбора."""
import hmac
import re
import secrets
import threading
import time

PIN_RE = re.compile(r"^\d{4,8}$")
COOKIE = "netmap_session"

# Защита от подбора
IP_MAX_FAILS = 5            # неверных попыток с одного адреса…
IP_LOCK_SECONDS = 300       # …и вход с него закрыт на 5 минут
GLOBAL_MAX_FAILS = 20       # неверных попыток со всех адресов за час…
GLOBAL_LOCK_SECONDS = 900   # …и вход закрыт для всех на 15 минут
# Cookie живёт до закрытия браузера, но некоторые браузеры восстанавливают
# сессии после перезапуска — поэтому сервер сам забывает вход через сутки.
SESSION_MAX_SECONDS = 24 * 3600


class AuthError(Exception):
    def __init__(self, status: int, msg: str, attempt: bool = False):
        super().__init__(msg)
        self.status = status
        # True — это была настоящая попытка с неверным PIN (её стоит записать в журнал).
        # Запросы во время блокировки — нет, иначе подбор засорял бы журнал без ограничений.
        self.attempt = attempt


class Auth:
    def __init__(self, pin: str | None, clock=time.time):
        if pin is not None and not PIN_RE.match(pin):
            raise ValueError("PANEL_PIN должен состоять из 4–8 цифр")
        self.pin = pin
        self.clock = clock
        self._sessions: dict[str, float] = {}       # токен → когда создан
        self._fails: dict[str, list[float]] = {}    # адрес → времена ошибок
        self._locked_until: dict[str, float] = {}   # адрес → до когда закрыт
        self._global_fails: list[float] = []
        self._global_locked_until = 0.0
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return self.pin is not None

    def check(self, token: str | None) -> bool:
        if not self.enabled:
            return True
        if not token:
            return False
        with self._lock:
            created = self._sessions.get(token)
            if created is None:
                return False
            if self.clock() - created > SESSION_MAX_SECONDS:
                del self._sessions[token]
                return False
            return True

    def login(self, ip: str, pin: str) -> str:
        """Возвращает токен сессии или бросает AuthError."""
        if not self.enabled:
            raise AuthError(400, "PIN не задан — вход не нужен")
        with self._lock:
            self._verify(ip, pin)
            token = secrets.token_urlsafe(32)
            self._sessions[token] = self.clock()
            return token

    def change_pin(self, token: str | None, ip: str, current: str, new: str) -> None:
        """Смена PIN: нужен действующий вход и текущий PIN. Все другие входы закрываются."""
        if not self.enabled:
            raise AuthError(400, "PIN не задан. Включить его можно в .env (PANEL_PIN) с перезапуском")
        if not self.check(token):
            raise AuthError(401, "Сначала войдите")
        new = str(new or "")
        if not PIN_RE.match(new):
            raise AuthError(400, "Новый PIN должен состоять из 4–8 цифр")
        with self._lock:
            try:
                # та же защита от подбора, что и при входе
                self._verify(ip, current)
            except AuthError as e:
                # 401 в панели означает «нужно войти» — здесь это просто неверный текущий PIN
                raise AuthError(403 if e.status == 401 else e.status,
                                str(e).replace("Неверный PIN", "Неверный текущий PIN"), e.attempt)
            if hmac.compare_digest(new.encode(), self.pin.encode()):
                raise AuthError(400, "Новый PIN совпадает с текущим")
            self.pin = new
            self._sessions = {token: self._sessions[token]} if token in self._sessions else {}

    def _verify(self, ip: str, pin: str) -> None:
        """Проверка PIN с защитой от подбора. Вызывать под self._lock."""
        now = self.clock()
        self._purge(now)
        # Общая блокировка не действует на вход с самого ПК: иначе гость с нескольких адресов
        # мог бы бесконечно не пускать владельца. Защита по адресу при этом остаётся.
        local = ip in ("127.0.0.1", "::1")
        if now < self._global_locked_until and not local:
            raise AuthError(429, f"Слишком много неверных попыток. Вход закрыт ещё на {_left(self._global_locked_until - now)}")
        if now < self._locked_until.get(ip, 0):
            raise AuthError(429, f"Слишком много неверных попыток. Попробуйте через {_left(self._locked_until[ip] - now)}")

        if hmac.compare_digest(str(pin or "").encode(), self.pin.encode()):
            self._fails.pop(ip, None)
            return

        fails = [t for t in self._fails.get(ip, []) if now - t < IP_LOCK_SECONDS] + [now]
        self._fails[ip] = fails
        if not local:
            self._global_fails = [t for t in self._global_fails if now - t < 3600] + [now]
        if len(self._global_fails) >= GLOBAL_MAX_FAILS:
            self._global_locked_until = now + GLOBAL_LOCK_SECONDS
            self._global_fails = []
        if len(fails) >= IP_MAX_FAILS:
            self._locked_until[ip] = now + IP_LOCK_SECONDS
            self._fails.pop(ip, None)
            raise AuthError(429, f"Неверный PIN. Слишком много попыток — вход закрыт на {_left(IP_LOCK_SECONDS)}",
                            attempt=True)
        raise AuthError(401, f"Неверный PIN (осталось попыток: {IP_MAX_FAILS - len(fails)})", attempt=True)

    def _purge(self, now: float) -> None:
        """Забыть просроченные входы, ошибки и блокировки (словари не растут бесконечно)."""
        self._sessions = {t: c for t, c in self._sessions.items() if now - c <= SESSION_MAX_SECONDS}
        self._locked_until = {ip: u for ip, u in self._locked_until.items() if u > now}
        self._fails = {ip: f for ip, f in self._fails.items() if f and now - f[-1] < IP_LOCK_SECONDS}

    def logout(self, token: str | None) -> None:
        with self._lock:
            self._sessions.pop(token or "", None)


def _left(seconds: float) -> str:
    m = int(seconds + 59) // 60
    return f"{m} мин."
