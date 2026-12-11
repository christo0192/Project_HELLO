"""Recall.ai request signature verification (Svix / Standard Webhooks scheme).

A line-for-line port of ``app/api/src/integrations/recall/webhook-verify.ts`` and of
``decodeRecallWebhookSecret`` in ``app/api/src/integrations/recall/settings.ts``, with one
addition the websocket needs: ``allow_empty_body``. Recall signs a websocket upgrade over
``<id>.<timestamp>.`` with an EMPTY payload (design 1.1), so the upgrade is verified with an empty
body, while every other rule (header set, id and timestamp formats, the +-300 s window, the
signature list grammar and the constant-time compare) is identical to the API's.

Fail-closed order, as in the TypeScript: secret -> body empty/size -> header set -> id ->
timestamp format -> tolerance -> signature parse -> constant-time compare. Every reason is a fixed
closed word, safe to log. The secret, the body and the signatures are never logged or returned.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Union

SECRET_PREFIX = "whsec_"
_SECRET_BODY = re.compile(r"^[A-Za-z0-9+/]{22,88}={0,2}\Z")
SECRET_MIN_BYTES = 16
SECRET_MAX_BYTES = 64

DEFAULT_MAX_BYTES = 256 * 1024
HARD_MAX_BYTES = 1024 * 1024
DEFAULT_TOLERANCE_SEC = 300
MIN_TOLERANCE_SEC = 1
MAX_TOLERANCE_SEC = 600
MAX_SIGNATURE_HEADER_LENGTH = 2048
MAX_SIGNATURE_ENTRIES = 10

_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}\Z")
_TIMESTAMP_RE = re.compile(r"^[0-9]{1,12}\Z")
_ENTRY_RE = re.compile(r"^([A-Za-z0-9]{1,16}),([\x21-\x7e]+)\Z")
_V1_RE = re.compile(r"^[A-Za-z0-9+/]{43}=\Z")
_SHA256_BYTES = 32

REASONS = (
    "not_configured",
    "empty_body",
    "body_too_large",
    "missing_headers",
    "malformed_id",
    "malformed_timestamp",
    "timestamp_out_of_tolerance",
    "malformed_signature",
    "mismatch",
)

HeaderValue = Union[str, Sequence[str], None]


@dataclass(frozen=True)
class VerifyResult:
    ok: bool
    reason: str | None = None
    webhook_id: str | None = None
    timestamp_sec: int | None = None


def _b64_canonical(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def decode_secret(raw: object) -> bytes | None:
    """The HMAC key of a ``whsec_<base64>`` secret: 16..64 bytes, canonical base64, else None."""
    if not isinstance(raw, str) or not raw.startswith(SECRET_PREFIX):
        return None
    body = raw[len(SECRET_PREFIX) :]
    if not _SECRET_BODY.match(body):
        return None
    padded = body + "=" * (-len(body) % 4)
    try:
        decoded = base64.b64decode(padded, validate=True)
    except (binascii.Error, ValueError):
        return None
    if len(decoded) < SECRET_MIN_BYTES or len(decoded) > SECRET_MAX_BYTES:
        return None
    canonical = _b64_canonical(decoded)
    if body != canonical and body != canonical.rstrip("="):
        return None
    return decoded


def _bounded_int(value: object, fallback: int, lo: int, hi: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return fallback
    return min(hi, max(lo, value))


def _bounded_max_bytes(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        return DEFAULT_MAX_BYTES
    return min(value, HARD_MAX_BYTES)


def _header(headers: Mapping[str, HeaderValue], name: str) -> HeaderValue:
    return headers[name] if name in headers else None


def _select_header_set(headers: Mapping[str, HeaderValue]) -> tuple[HeaderValue, HeaderValue, HeaderValue] | None:
    use_standard = _header(headers, "webhook-id") is not None
    prefix = "webhook-" if use_standard else "svix-"
    hid = _header(headers, f"{prefix}id")
    ts = _header(headers, f"{prefix}timestamp")
    sig = _header(headers, f"{prefix}signature")
    if hid is None or ts is None or sig is None:
        return None
    if not use_standard and (_header(headers, "webhook-timestamp") is not None or _header(headers, "webhook-signature") is not None):
        return None
    return hid, ts, sig


def _decode_v1(text: str) -> bytes | None:
    if not _V1_RE.match(text):
        return None
    try:
        raw = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        return None
    if len(raw) != _SHA256_BYTES or _b64_canonical(raw) != text:
        return None
    return raw


def _parse_signature_header(value: HeaderValue) -> list[bytes] | None:
    if not isinstance(value, str) or len(value) == 0 or len(value) > MAX_SIGNATURE_HEADER_LENGTH:
        return None
    entries = value.split(" ")
    if len(entries) > MAX_SIGNATURE_ENTRIES:
        return None
    candidates: list[bytes] = []
    for entry in entries:
        m = _ENTRY_RE.match(entry)
        if not m:
            return None
        if m.group(1) != "v1":
            continue
        raw = _decode_v1(m.group(2))
        if raw is None:
            return None
        candidates.append(raw)
    return candidates or None


def sign(key: bytes, webhook_id: str, timestamp: str, body: bytes) -> str:
    """The ``v1,<base64>`` entry for a delivery (used by tools and tests, never on the hot path)."""
    mac = hmac.new(key, f"{webhook_id}.{timestamp}.".encode() + body, hashlib.sha256).digest()
    return "v1," + _b64_canonical(mac)


def verify(
    raw_body: bytes,
    headers: Mapping[str, HeaderValue],
    secret: object,
    *,
    now_ms: Callable[[], float],
    allow_empty_body: bool = False,
    max_bytes: int | None = None,
    tolerance_sec: int | None = None,
) -> VerifyResult:
    """Verify a Recall request. ``headers`` keys are lower-case; a repeated header is a list.

    ``secret`` is the ``whsec_`` text (or already-decoded key bytes). Never raises.
    """
    key = secret if isinstance(secret, bytes) and SECRET_MIN_BYTES <= len(secret) <= SECRET_MAX_BYTES else decode_secret(secret)
    if not key:
        return VerifyResult(False, "not_configured")
    if not isinstance(raw_body, (bytes, bytearray)):
        return VerifyResult(False, "empty_body")
    if len(raw_body) == 0 and not allow_empty_body:
        return VerifyResult(False, "empty_body")
    if len(raw_body) > _bounded_max_bytes(max_bytes):
        return VerifyResult(False, "body_too_large")
    if not isinstance(headers, Mapping):
        return VerifyResult(False, "missing_headers")
    selected = _select_header_set(headers)
    if selected is None:
        return VerifyResult(False, "missing_headers")
    hid, ts, sig = selected
    if not isinstance(hid, str) or not _ID_RE.match(hid):
        return VerifyResult(False, "malformed_id")
    if not isinstance(ts, str) or not _TIMESTAMP_RE.match(ts):
        return VerifyResult(False, "malformed_timestamp")
    timestamp_sec = int(ts)
    tolerance_ms = _bounded_int(tolerance_sec, DEFAULT_TOLERANCE_SEC, MIN_TOLERANCE_SEC, MAX_TOLERANCE_SEC) * 1000
    try:
        now = float(now_ms())
    except Exception:  # a broken clock must not turn the window check into a pass
        now = math.nan
    if not math.isfinite(now) or abs(now - timestamp_sec * 1000) > tolerance_ms:
        return VerifyResult(False, "timestamp_out_of_tolerance")
    candidates = _parse_signature_header(sig)
    if candidates is None:
        return VerifyResult(False, "malformed_signature")
    expected = hmac.new(key, f"{hid}.{ts}.".encode() + bytes(raw_body), hashlib.sha256).digest()
    matched = False
    for candidate in candidates:  # compare every entry: timing does not depend on which matched
        if hmac.compare_digest(expected, candidate):
            matched = True
    if not matched:
        return VerifyResult(False, "mismatch")
    return VerifyResult(True, None, hid, timestamp_sec)


def headers_from_multidict(get_all: Callable[[str], list[str]], names: Sequence[str]) -> dict[str, HeaderValue]:
    """Lower-case header map in the shape ``verify`` expects: absent, one string, or a list."""
    out: dict[str, HeaderValue] = {}
    for name in names:
        values = get_all(name)
        if not values:
            continue
        out[name] = values[0] if len(values) == 1 else list(values)
    return out


SIGNATURE_HEADER_NAMES = (
    "webhook-id",
    "webhook-timestamp",
    "webhook-signature",
    "svix-id",
    "svix-timestamp",
    "svix-signature",
)
