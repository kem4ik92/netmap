"""Угадывание типа устройства по имени (подсказка; пользователь может сменить)."""
import re

ICONS = ["pc", "laptop", "phone", "tablet", "tv", "speaker", "console", "nas",
         "camera", "vacuum", "lamp", "iot", "printer", "unknown"]

_RULES = [
    ("console", r"playstation|ps[45]|xbox|nintendo|switch"),  # раньше speaker: «PlayStation» содержит «station»
    ("tv", r"tv|webos|tizen|bravia|androidtv|chromecast|mibox|smarttv"),
    ("speaker", r"station|alice|алиса|echo|alexa|homepod|sonos|speaker|marusya|sber.?box|sberboom"),
    ("nas", r"nas|synology|diskstation|qnap"),
    ("vacuum", r"vacuum|robot|roborock|dreame"),
    ("lamp", r"lamp|light|bulb|yeelight|лампа"),
    ("camera", r"cam|camera|ipc"),
    ("printer", r"print|epson|canon|hp-|brother"),
    ("tablet", r"ipad|tab|pad"),
    ("laptop", r"macbook|laptop|notebook|thinkpad"),
    ("phone", r"iphone|android|redmi|galaxy|pixel|xiaomi|poco|honor|huawei|oneplus|phone"),
    ("pc", r"desktop|pc|win|imac|mac-mini"),
]


def guess_icon(hostname: str | None) -> str:
    name = (hostname or "").lower()
    for icon, pattern in _RULES:
        if re.search(pattern, name):
            return icon
    return "unknown"
