"""The download allow-list: only signed read links of the recordings bucket on the one storage host.

Allowed: `https://<ALLOWED_AUDIO_HOST>/storage/v1/object/sign/recordings_v2/<object>?<query>`, with the host
written exactly (no port, no userinfo), no fragment, no dot segments, no encoded slash, dot or backslash,
no whitespace or control character. Redirects are never followed (download.py), so a link cannot move to
another host either.
"""

from __future__ import annotations

import urllib.parse

from .config import MAX_URL_CHARS, SIGNED_PATH_PREFIX

_FORBIDDEN_IN_PATH = ("%2f", "%2e", "%5c", "\\", "%00")


def url_allowed(url: object, host: str | None) -> bool:
    if not isinstance(url, str) or not host or not url or len(url) > MAX_URL_CHARS:
        return False
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F or ord(ch) > 0x7E for ch in url):
        return False
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    if parts.scheme != "https":
        return False
    if "@" in parts.netloc or parts.username is not None or parts.password is not None:
        return False
    if port is not None or parts.netloc != host:
        return False
    if parts.fragment or "#" in url:
        return False
    path = parts.path
    if not path.startswith(SIGNED_PATH_PREFIX) or len(path) == len(SIGNED_PATH_PREFIX):
        return False
    lowered = path.lower()
    if any(bad in lowered for bad in _FORBIDDEN_IN_PATH):
        return False
    segments = path[len(SIGNED_PATH_PREFIX):].split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        return False
    return True
