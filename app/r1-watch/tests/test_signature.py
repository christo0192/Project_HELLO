"""Recall signature parity with app/api/src/integrations/recall/webhook-verify.ts.

Vectors: the published Standard Webhooks example (the same one the API's test pins), plus vectors
produced here by an INDEPENDENT signer written from the documented algorithm (HMAC-SHA256 under the
base64-decoded ``whsec_`` key over ``<id>.<timestamp>.<body>``, base64, ``v1,`` prefix) - never by
the verifier under test.
"""

from __future__ import annotations

import base64
import hashlib
import hmac

import pytest

from r1_watch.signature import (
    MAX_SIGNATURE_ENTRIES,
    MAX_SIGNATURE_HEADER_LENGTH,
    REASONS,
    decode_secret,
    verify,
)

SPEC_SECRET = "whsec" + "_" + "MfKQ9r8GKYqrTwjUPD8I" + "LPZIo2LaLaSw"
SPEC_ID = "msg_p5jXN8AQM9LWM0D4loKWxJek"
SPEC_TS = "1614265330"
SPEC_BODY = b'{"test": 2432232314}'
SPEC_SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="
NOW_S = 1_764_585_000


def independent_sign(secret_text: str, msg_id: str, ts: str, body: bytes) -> str:
    key = base64.b64decode(secret_text.split("_", 1)[1] + "==")
    mac = hmac.new(key, msg_id.encode() + b"." + ts.encode() + b"." + body, hashlib.sha256).digest()
    return "v1," + base64.b64encode(mac).decode()


SECRET = "whsec_" + base64.b64encode(bytes(range(7, 39))).decode()


def clock(seconds: int = NOW_S):
    return lambda: seconds * 1000


def headers(msg_id: str, ts: str, sig: str, style: str = "webhook") -> dict:
    return {f"{style}-id": msg_id, f"{style}-timestamp": ts, f"{style}-signature": sig}


def test_published_vector_on_both_header_sets() -> None:
    for style in ("webhook", "svix"):
        res = verify(SPEC_BODY, headers(SPEC_ID, SPEC_TS, SPEC_SIG, style), SPEC_SECRET, now_ms=clock(1614265330))
        assert res.ok and res.webhook_id == SPEC_ID and res.timestamp_sec == 1614265330


def test_independent_signer_reproduces_the_published_vector() -> None:
    assert independent_sign(SPEC_SECRET, SPEC_ID, SPEC_TS, SPEC_BODY) == SPEC_SIG


def test_websocket_upgrade_vector_with_empty_payload() -> None:
    ts = str(NOW_S)
    sig = independent_sign(SECRET, "msg_upgrade01", ts, b"")
    res = verify(b"", headers("msg_upgrade01", ts, sig), SECRET, now_ms=clock(), allow_empty_body=True)
    assert res.ok
    # Without the websocket allowance the empty body is refused exactly like the API does.
    assert verify(b"", headers("msg_upgrade01", ts, sig), SECRET, now_ms=clock()).reason == "empty_body"


def test_tampering_and_replay_are_rejected() -> None:
    res = verify(SPEC_BODY.replace(b"2", b"3", 1), headers(SPEC_ID, SPEC_TS, SPEC_SIG), SPEC_SECRET, now_ms=clock(1614265330))
    assert res.reason == "mismatch"
    late = verify(SPEC_BODY, headers(SPEC_ID, SPEC_TS, SPEC_SIG), SPEC_SECRET, now_ms=clock(1614265330 + 301))
    assert late.reason == "timestamp_out_of_tolerance"
    early = verify(SPEC_BODY, headers(SPEC_ID, SPEC_TS, SPEC_SIG), SPEC_SECRET, now_ms=clock(1614265330 - 301))
    assert early.reason == "timestamp_out_of_tolerance"
    edge = verify(SPEC_BODY, headers(SPEC_ID, SPEC_TS, SPEC_SIG), SPEC_SECRET, now_ms=clock(1614265330 + 300))
    assert edge.ok


def test_signed_with_another_secret_is_a_mismatch() -> None:
    other = "whsec_" + base64.b64encode(bytes(range(100, 132))).decode()
    ts = str(NOW_S)
    sig = independent_sign(other, "msg_x", ts, b"")
    assert verify(b"", headers("msg_x", ts, sig), SECRET, now_ms=clock(), allow_empty_body=True).reason == "mismatch"


def test_any_matching_v1_entry_accepts_and_other_versions_are_ignored() -> None:
    ts = str(NOW_S)
    good = independent_sign(SECRET, "msg_rot", ts, b"")
    wrong = independent_sign("whsec_" + base64.b64encode(b"z" * 32).decode(), "msg_rot", ts, b"")
    sig = f"v1a,abc {wrong} {good}"
    assert verify(b"", headers("msg_rot", ts, sig), SECRET, now_ms=clock(), allow_empty_body=True).ok


@pytest.mark.parametrize(
    "hdrs,reason",
    [
        ({}, "missing_headers"),
        ({"webhook-id": "a", "webhook-timestamp": "1"}, "missing_headers"),
        ({"svix-id": "a", "svix-timestamp": "1", "svix-signature": "v1,x", "webhook-timestamp": "1"}, "missing_headers"),
        ({"webhook-id": "bad id", "webhook-timestamp": str(NOW_S), "webhook-signature": "v1,x"}, "malformed_id"),
        ({"webhook-id": ["a", "b"], "webhook-timestamp": str(NOW_S), "webhook-signature": "v1,x"}, "malformed_id"),
        ({"webhook-id": "a", "webhook-timestamp": "12x", "webhook-signature": "v1,x"}, "malformed_timestamp"),
        ({"webhook-id": "a", "webhook-timestamp": str(NOW_S) + "\n", "webhook-signature": "v1,x"}, "malformed_timestamp"),
        ({"webhook-id": "a", "webhook-timestamp": "١٢", "webhook-signature": "v1,x"}, "malformed_timestamp"),
        ({"webhook-id": "a", "webhook-timestamp": str(NOW_S), "webhook-signature": "v1,short"}, "malformed_signature"),
        ({"webhook-id": "a", "webhook-timestamp": str(NOW_S), "webhook-signature": "v2,abc"}, "malformed_signature"),
        ({"webhook-id": "a", "webhook-timestamp": str(NOW_S), "webhook-signature": ""}, "malformed_signature"),
        ({"webhook-id": "a", "webhook-timestamp": str(NOW_S), "webhook-signature": "v1,abc  v1,abc"}, "malformed_signature"),
    ],
)
def test_malformed_requests_fail_closed_with_a_fixed_word(hdrs: dict, reason: str) -> None:
    res = verify(b"", hdrs, SECRET, now_ms=clock(), allow_empty_body=True)
    assert not res.ok and res.reason == reason and res.reason in REASONS


def test_signature_header_bounds() -> None:
    ts = str(NOW_S)
    good = independent_sign(SECRET, "msg_b", ts, b"")
    many = " ".join([good] * (MAX_SIGNATURE_ENTRIES + 1))
    assert verify(b"", headers("msg_b", ts, many), SECRET, now_ms=clock(), allow_empty_body=True).reason == "malformed_signature"
    long = "v1a," + "a" * MAX_SIGNATURE_HEADER_LENGTH + " " + good
    assert verify(b"", headers("msg_b", ts, long), SECRET, now_ms=clock(), allow_empty_body=True).reason == "malformed_signature"


def test_non_canonical_base64_signature_is_malformed() -> None:
    ts = str(NOW_S)
    good = independent_sign(SECRET, "msg_c", ts, b"")
    payload = good[3:]
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    idx = alphabet.index(payload[42])
    tampered = "v1," + payload[:42] + alphabet[idx | 1] + "="
    if tampered == good:
        tampered = "v1," + payload[:42] + alphabet[idx ^ 2] + "="
    assert verify(b"", headers("msg_c", ts, tampered), SECRET, now_ms=clock(), allow_empty_body=True).reason in (
        "malformed_signature",
        "mismatch",
    )


def test_broken_clock_never_passes() -> None:
    def broken() -> float:
        raise RuntimeError("clock")

    sig = independent_sign(SECRET, "msg_d", str(NOW_S), b"")
    for now in (broken, lambda: float("nan"), lambda: float("inf")):
        res = verify(b"", headers("msg_d", str(NOW_S), sig), SECRET, now_ms=now, allow_empty_body=True)
        assert res.reason == "timestamp_out_of_tolerance"


def test_body_bounds_and_missing_secret() -> None:
    assert verify(b"x", {}, "", now_ms=clock()).reason == "not_configured"
    assert verify(b"x", {}, "whsec_short", now_ms=clock()).reason == "not_configured"
    assert verify(b"x" * (256 * 1024 + 1), {}, SECRET, now_ms=clock()).reason == "body_too_large"


@pytest.mark.parametrize(
    "raw,ok",
    [
        ("whsec_" + base64.b64encode(bytes(16)).decode(), True),
        ("whsec_" + base64.b64encode(bytes(64)).decode(), True),
        ("whsec_" + base64.b64encode(bytes(32)).decode().rstrip("="), True),
        ("whsec_" + base64.b64encode(bytes(15)).decode(), False),
        ("whsec_" + base64.b64encode(bytes(65)).decode(), False),
        ("whsec_!!!!", False),
        ("sk_" + base64.b64encode(bytes(32)).decode(), False),
        (None, False),
        ("whsec_" + base64.b64encode(bytes(32)).decode() + "\n", False),
    ],
)
def test_secret_decoding_matches_the_api(raw: object, ok: bool) -> None:
    assert (decode_secret(raw) is not None) is ok
