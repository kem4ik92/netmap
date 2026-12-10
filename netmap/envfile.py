"""Чтение и запись файла .env (KEY=VALUE)."""
import os
import tempfile
from pathlib import Path


def load_env(path: Path) -> set[str]:
    """Кладёт значения из .env в os.environ, не перезаписывая уже заданные.
    Возвращает ключи, которые действительно взяты из файла."""
    taken = set()
    if not path.exists():
        return taken
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            k = k.strip()
            if k not in os.environ:
                os.environ[k] = v.strip().strip('"').strip("'")
                taken.add(k)
    return taken


def set_env_value(path: Path, key: str, value: str) -> None:
    """Заменяет строку KEY=… в .env (или дописывает её), остальное не трогает.
    Запись атомарная: сначала во временный файл, потом замена."""
    lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    out, done = [], False
    for line in lines:
        s = line.strip()
        if not done and not s.startswith("#") and "=" in s and s.split("=", 1)[0].strip() == key:
            out.append(f"{key}={value}")
            done = True
        else:
            out.append(line)
    if not done:
        out.append(f"{key}={value}")

    fd, tmp = tempfile.mkstemp(prefix=".env.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write("\n".join(out) + "\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
