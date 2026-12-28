"""Чистка старой истории.

- Почасовой трафик старше HOURLY_DAYS сворачивается в одну запись на устройство за день
  (в той же таблице usage, со временем = местная полночь). Поэтому итоги за месяц
  и график «7 дней» продолжают работать без изменений.
- Журнал событий старше EVENTS_DAYS удаляется.
- Пульс сети (задержка, общий трафик) хранится PULSE_DAYS, тесты скорости — SPEED_DAYS.
- Устройства, которых не было в сети DEVICE_DAYS, удаляются, если пользователь
  ничего для них не настраивал (отметка «Это моё», имя, иконка, лимит, блокировка, расписание).
"""
import time
from datetime import datetime, timedelta

from .db import DB

HOURLY_DAYS = 90
EVENTS_DAYS = 90
DEVICE_DAYS = 90
PULSE_DAYS = 8      # график «7 дней» с запасом
SPEED_DAYS = 365


def local_midnight(ts: float) -> float:
    d = datetime.fromtimestamp(ts)
    return datetime(d.year, d.month, d.day).timestamp()


def cleanup(db: DB, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    stats = {"rolled_rows": 0, "rolled_days": 0, "events": 0, "devices": 0}

    # Граница — местная полночь, чтобы сворачивались только целые дни
    cutoff_dt = datetime.fromtimestamp(now) - timedelta(days=HOURLY_DAYS)
    cutoff = datetime(cutoff_dt.year, cutoff_dt.month, cutoff_dt.day).timestamp()

    with db.lock:
        conn = db.conn
        rows = conn.execute(
            "SELECT mac, hour, down_bytes, up_bytes FROM usage WHERE hour < ?", (cutoff,)).fetchall()
        groups: dict[tuple, list] = {}
        for r in rows:
            groups.setdefault((r["mac"], local_midnight(r["hour"])), []).append(r)

        for (mac, day), items in groups.items():
            if len(items) == 1 and items[0]["hour"] == day:
                continue  # этот день уже свёрнут
            down = sum(i["down_bytes"] for i in items)
            up = sum(i["up_bytes"] for i in items)
            conn.executemany("DELETE FROM usage WHERE mac=? AND hour=?", [(mac, i["hour"]) for i in items])
            conn.execute("INSERT INTO usage (mac, hour, down_bytes, up_bytes) VALUES (?,?,?,?)", (mac, day, down, up))
            stats["rolled_rows"] += len(items)
            stats["rolled_days"] += 1

        stats["events"] = conn.execute(
            "DELETE FROM events WHERE ts < ?", (now - EVENTS_DAYS * 86400,)).rowcount

        stats["devices"] = conn.execute(
            "DELETE FROM devices WHERE online = 0 AND last_seen < ?"
            " AND known = 0"  # «Это моё» — тоже защищает от удаления
            " AND alias IS NULL AND icon IS NULL AND blocked = 0 AND sched_block = 0"
            " AND limit_down IS NULL AND limit_up IS NULL"
            " AND mac NOT IN (SELECT mac FROM schedules)",
            (now - DEVICE_DAYS * 86400,)).rowcount
        conn.execute("DELETE FROM pulse WHERE ts < ?", (now - PULSE_DAYS * 86400,))
        conn.execute("DELETE FROM speedtests WHERE ts < ?", (now - SPEED_DAYS * 86400,))
        conn.execute("DELETE FROM layout WHERE mac NOT IN (SELECT mac FROM devices)")
        conn.commit()

    if stats["rolled_rows"] or stats["events"] or stats["devices"]:
        parts = []
        if stats["rolled_rows"]:
            parts.append(f"почасовых записей свёрнуто в дни: {stats['rolled_rows']} → {stats['rolled_days']}")
        if stats["events"]:
            parts.append(f"старых событий удалено: {stats['events']}")
        if stats["devices"]:
            parts.append(f"давно не появлявшихся устройств удалено: {stats['devices']}")
        db.event(now, None, "info", "Чистка истории: " + "; ".join(parts))
    return stats
