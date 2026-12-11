"""Contract helpers, configuration refusal, closed-word logging and the bearer/limiter checks."""

from __future__ import annotations

import io
import json

import pytest
from conftest import INBOUND_SECRET, SERVICE_SECRET, TEST_SECRET

from r1_watch.config import ConfigError, load_settings, upload_url_allowed
from r1_watch.contracts import (
    RULE_DEFAULTS,
    WATCHER_RULE_IDS,
    BindParseError,
    clean_flat,
    effective_rule,
    effective_rules,
    is_closed_word,
    is_uuid,
    iso_ms,
    parse_bind,
    parse_iso_ms,
)
from r1_watch.log import EVENTS, StructuredLogger
from r1_watch.security import FailureLimiter, bearer_ok

BOOKING = "11111111-2222-4333-8444-555555555555"


# ── contracts ──────────────────────────────────────────────────────────────


def test_iso_round_trip_and_zones() -> None:
    assert iso_ms(1_765_704_605_123) == "2025-12-14T09:30:05.123Z"
    assert parse_iso_ms("2025-12-14T09:30:05.123Z") == 1_765_704_605_123
    assert parse_iso_ms("2025-12-14T09:30:05.123456789Z") == 1_765_704_605_123
    assert parse_iso_ms("2025-12-14T15:00:05.123+05:30") == 1_765_704_605_123
    assert parse_iso_ms("2025-12-14T09:30:05Z") == 1_765_704_605_000
    for bad in ("2025-12-14 09:30:05Z", "2025-13-14T09:30:05Z", "2025-12-14T09:30:05.123Z\n", None, 5, "x" * 50):
        assert parse_iso_ms(bad) is None


def test_closed_words_and_uuids() -> None:
    assert is_closed_word("face_absent") and not is_closed_word("Face") and not is_closed_word("a-b")
    assert not is_closed_word("face_absent\n") and not is_closed_word("https://x")
    lettered = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    assert is_uuid(lettered) and not is_uuid(lettered.upper()) and not is_uuid(lettered + "\n")


def test_clean_flat_keeps_only_numbers_bools_and_closed_words() -> None:
    out = clean_flat(
        {
            "a": 1,
            "b": 2.123456,
            "c": True,
            "d": "word",
            "e": "Free Text",
            "f": {"x": 1},
            "g": float("nan"),
            "Bad-Key": 1,
            "h": BOOKING,
            "i": 10**13,
        }
    )
    assert out == {"a": 1, "b": 2.1235, "c": True, "d": "word"}
    big = clean_flat({f"k{i}": 123456.789 for i in range(400)})
    assert len(json.dumps(big, separators=(",", ":"))) < 4000


def test_section_7_defaults_are_the_fallback() -> None:
    rules = effective_rules({})
    assert set(rules) == set(WATCHER_RULE_IDS)
    assert rules["face_absent"].thresholds == {"absent_s": 5, "min_frame_coverage": 0.7, "absent_ratio": 0.9}
    assert rules["face_absent"].action == "record_and_speak"
    assert rules["faces_multiple"].thresholds == {"min_conf": 0.6, "min_height_ratio": 0.06, "hits": 5, "window": 6}
    assert rules["eyes_away_while_speaking"].thresholds["min_eye_px"] == 20
    assert rules["speech_without_lip_movement"].thresholds == {"min_speech_s": 6, "max_lip_ratio": 0.25, "min_face_px": 90}
    assert rules["other_participant_speech"].thresholds == {"min_speech_s": 5, "window_s": 60, "quiet_s": 30}
    assert all(r.source == "partial" for r in rules.values() if RULE_DEFAULTS[r.rule_id].thresholds)


def test_bind_values_win_and_bad_values_fall_back_per_field() -> None:
    raw = {
        "enabled": True,
        "engine": "pb",
        "action": "record",
        "speak_after_s": 0,
        "thresholds": {"absent_s": 8, "min_frame_coverage": 5, "absent_ratio": "x"},
    }
    rule = effective_rule("face_absent", raw)
    assert rule.thresholds == {"absent_s": 8.0, "min_frame_coverage": 0.7, "absent_ratio": 0.9}
    assert rule.action == "record" and rule.source == "partial"
    multi = effective_rule(
        "faces_multiple",
        {
            "enabled": True,
            "engine": "pb",
            "action": "record",
            "thresholds": {"min_conf": 0.6, "min_height_ratio": 0.06, "hits": 7, "window": 6},
        },
    )
    assert multi.thresholds["hits"] == 5 and multi.thresholds["window"] == 6
    off = effective_rule("face_absent", {"enabled": False, "engine": "pb", "action": "record", "thresholds": {}})
    assert off.enabled is False
    assert (
        effective_rule(
            "faces_multiple", {"enabled": True, "engine": "pb_vlm_confirm", "action": "record", "thresholds": {}}
        ).reported_engine
        == "pb"
    )
    assert effective_rule("candidate_unclear", None).reported_engine == "events"


def bind_body(**over: object) -> dict:
    body = {
        "booking_id": BOOKING,
        "epoch": 3,
        "recall_bot_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        "bot_participant_id": 104,
        "session_id": None,
        "round_id": None,
        "mode": "observe",
        "video": True,
        "capture": False,
        "postcall": True,
        "ruleset_version": "r1-integrity-v1",
        "rules": {},
        "candidate_map": [{"participant_id": 101, "role": "candidate", "decided_by": "rule", "at": "2026-12-14T09:30:05.123Z"}],
    }
    body.update(over)
    return body


def test_parse_bind_accepts_the_contract_shape() -> None:
    info = parse_bind(bind_body(), BOOKING)
    assert info.epoch == 3 and info.bot_participant_id == 104 and info.video is True
    assert info.candidate_map[0].participant_id == 101 and info.candidate_map[0].role == "candidate"
    assert parse_bind(bind_body(bot_participant_id=None, candidate_map=None), BOOKING).bot_participant_id is None


@pytest.mark.parametrize(
    "over,word",
    [
        ({"booking_id": "22222222-2222-4333-8444-555555555555"}, "bind_booking_mismatch"),
        ({"epoch": 0}, "bind_bad_epoch"),
        ({"epoch": True}, "bind_bad_epoch"),
        ({"recall_bot_id": "nope"}, "bind_bad_bot_id"),
        ({"mode": "off"}, "bind_bad_mode"),
        ({"video": "yes"}, "bind_bad_switch"),
        ({"ruleset_version": "r1-integrity-v2"}, "bind_bad_ruleset"),
        ({"session_id": "x"}, "bind_bad_session_id"),
        ({"bot_participant_id": -1}, "bind_bad_bot_participant"),
    ],
)
def test_parse_bind_refuses_contract_breaks(over: dict, word: str) -> None:
    with pytest.raises(BindParseError) as err:
        parse_bind(bind_body(**over), BOOKING)
    assert err.value.word == word


# ── configuration ──────────────────────────────────────────────────────────

GOOD_ENV = {
    "RECALL_WEBHOOK_SECRET": TEST_SECRET,
    "R1_INTEGRITY_SERVICE_SECRET": SERVICE_SECRET,
    "R1_WATCH_INBOUND_SECRET": INBOUND_SECRET,
    "R1_WATCH_API_URL": "https://project-hello-api.fly.dev/",
    "R1_WATCH_ALLOWED_HOSTS": "example-bucket.r2.cloudflarestorage.com, us-east-1.recall.ai",
}


def test_good_environment_loads_and_repr_hides_secrets() -> None:
    s = load_settings(GOOD_ENV)
    assert s.api_url == "https://project-hello-api.fly.dev" and s.port == 8080
    text = repr(s)
    for secret in (SERVICE_SECRET, INBOUND_SECRET, "fly.dev", "r2.cloudflarestorage"):
        assert secret not in text


@pytest.mark.parametrize(
    "change,word",
    [
        ({"RECALL_WEBHOOK_SECRET": ""}, "missing_recall_webhook_secret"),
        ({"RECALL_WEBHOOK_SECRET": "plain"}, "invalid_recall_webhook_secret"),
        ({"R1_INTEGRITY_SERVICE_SECRET": ""}, "missing_service_secret"),
        ({"R1_INTEGRITY_SERVICE_SECRET": "short"}, "weak_service_secret"),
        ({"R1_WATCH_INBOUND_SECRET": ""}, "missing_inbound_secret"),
        ({"R1_WATCH_INBOUND_SECRET": SERVICE_SECRET}, "bearer_secrets_identical"),
        ({"R1_WATCH_API_URL": ""}, "missing_api_url"),
        ({"R1_WATCH_API_URL": "http://project-hello-api.fly.dev"}, "invalid_api_url"),
        ({"R1_WATCH_API_URL": "https://user:pw@x.dev"}, "invalid_api_url"),
        ({"R1_WATCH_ALLOWED_HOSTS": ""}, "missing_allowed_hosts"),
        ({"R1_WATCH_ALLOWED_HOSTS": "https://x.dev"}, "invalid_allowed_hosts"),
        ({"R1_WATCH_PORT": "99999"}, "invalid_port"),
        ({"R1_WATCH_IDENTITY": "maybe"}, "invalid_identity_switch"),
        ({"R1_WATCH_VOICE_ENGINE": "xvector"}, "invalid_voice_engine"),
        ({"R1_WATCH_CAPTURE_CALL_MB": "0"}, "invalid_capture_call_mb"),
        ({"R1_WATCH_CAPTURE_MIN_FREE_MB": "abc"}, "invalid_capture_min_free_mb"),
        ({"R1_WATCH_HEALTH_EXTRAS": "2"}, "invalid_health_extras"),
        ({"R1_WATCH_HEALTH_EXTRAS": "on"}, "invalid_health_extras"),
    ],
)
def test_missing_or_bad_settings_refuse_to_start(change: dict, word: str) -> None:
    with pytest.raises(ConfigError) as err:
        load_settings({**GOOD_ENV, **change})
    assert err.value.word == word
    assert all(v not in str(err.value) for v in (SERVICE_SECRET, INBOUND_SECRET, TEST_SECRET))


def test_upload_hosts_are_allow_listed_and_https() -> None:
    hosts = frozenset({"bucket.r2.cloudflarestorage.com", "127.0.0.1"})
    assert upload_url_allowed("https://bucket.r2.cloudflarestorage.com/k?X-Amz-Signature=1", hosts)
    assert not upload_url_allowed("http://bucket.r2.cloudflarestorage.com/k", hosts)
    assert not upload_url_allowed("https://evil.example/k", hosts)
    assert not upload_url_allowed("https://u:p@bucket.r2.cloudflarestorage.com/k", hosts)
    assert upload_url_allowed("http://127.0.0.1:9/x", hosts)


# ── logging ────────────────────────────────────────────────────────────────


def test_log_lines_carry_only_closed_words_and_bounded_numbers() -> None:
    buf = io.StringIO()
    log = StructuredLogger(stream=buf, clock=lambda: 1.0)
    log.info("r1_watch_bound", epoch=3, mode="observe", video=True)
    log.info("r1_watch_flag", rule="face_absent", booking_id=BOOKING, participant=101, url="https://x", reason="Some text", note=BOOKING)
    log.info("not_an_event", count=1)
    lines = [json.loads(line) for line in buf.getvalue().splitlines()]
    assert lines[0] == {"ts": 1.0, "level": "info", "event": "r1_watch_bound", "epoch": 3, "mode": "observe", "video": True}
    assert lines[1]["rule"] == "face_absent" and lines[1]["dropped"] == 5
    assert BOOKING not in buf.getvalue() and "https" not in buf.getvalue() and "101" not in buf.getvalue()
    assert lines[2]["event"] == "r1_watch_log_invalid"
    assert all(e.startswith("r1_watch_") and is_closed_word(e) for e in EVENTS)


# ── bearer and limiter ─────────────────────────────────────────────────────


def test_bearer_check() -> None:
    assert bearer_ok(f"Bearer {INBOUND_SECRET}", INBOUND_SECRET)
    assert bearer_ok(f"bearer {INBOUND_SECRET}", INBOUND_SECRET)
    for bad in (None, "", INBOUND_SECRET, f"Bearer {INBOUND_SECRET}x", f"Basic {INBOUND_SECRET}", "Bearer ", "Bearer " + "x" * 2000):
        assert not bearer_ok(bad, INBOUND_SECRET)
    assert not bearer_ok("Bearer ", "")


def test_failure_limiter_blocks_then_forgets() -> None:
    now = [0.0]
    lim = FailureLimiter(max_failures=3, window_s=60, block_s=100, max_keys=2, clock=lambda: now[0])
    assert not lim.record_failure("a") and not lim.record_failure("a")
    assert lim.record_failure("a") and lim.blocked("a")
    now[0] = 101.0
    assert not lim.blocked("a")
    lim.record_failure("b")
    lim.record_failure("c")
    lim.record_failure("d")
    assert len(lim) <= 2


def test_identity_and_capture_settings() -> None:
    s = load_settings(GOOD_ENV)
    assert (s.identity, s.voice_engine, s.capture_call_mb, s.capture_total_mb, s.capture_hold_s) == (True, "ecapa", 768, 4096, 10800.0)
    s = load_settings({**GOOD_ENV, "R1_WATCH_IDENTITY": "off", "R1_WATCH_VOICE_ENGINE": "redimnet2", "R1_WATCH_CAPTURE_HOLD_S": "0"})
    assert (s.identity, s.voice_engine, s.capture_hold_s) == (False, "redimnet2", 0.0)
    for word in ("invalid_capture_total_mb", "invalid_capture_min_free_mb", "invalid_identity_switch"):
        assert is_closed_word(word)  # config refusals are logged as closed words


def test_the_health_extras_are_on_by_default_and_0_turns_them_off() -> None:
    """Contracts v1.7 R30/R34/R35: ``loop_lag_max_ms`` and ``task_failures`` go in every health row
    unless ``R1_WATCH_HEALTH_EXTRAS=0`` (the way back while an API older than R30 is live)."""
    assert load_settings(GOOD_ENV).health_extras is True
    assert load_settings({**GOOD_ENV, "R1_WATCH_HEALTH_EXTRAS": "1"}).health_extras is True
    assert load_settings({**GOOD_ENV, "R1_WATCH_HEALTH_EXTRAS": "0"}).health_extras is False
    assert load_settings({**GOOD_ENV, "R1_WATCH_HEALTH_EXTRAS": " "}).health_extras is True


def test_the_same_person_rules_are_watcher_rules_with_section_7_defaults() -> None:
    rules = effective_rules({})
    assert rules["voice_mismatch"].thresholds == {"sim": 0.30, "bad": 8, "window": 10, "clear": 6}
    assert rules["face_mismatch"].thresholds == {"sim": 0.30, "bad": 4}
    assert rules["identity_after_rejoin"].thresholds == {"face_wait_s": 30, "voice_speech_s": 15}


def test_the_proposed_interventions_field_is_optional_and_strict() -> None:
    assert parse_bind(bind_body(), BOOKING).interventions == ()
    good = {"flag8": "0a1b2c3d", "rule_id": "voice_mismatch", "spoken_at": "2026-12-14T09:30:05.123Z"}
    rows = [good, {**good, "flag8": "XYZ"}, {**good, "rule_id": "nope"}, {**good, "spoken_at": "yesterday"}, "junk"]
    info = parse_bind(bind_body(interventions=rows), BOOKING)
    assert [(i.flag8, i.rule_id) for i in info.interventions] == [("0a1b2c3d", "voice_mismatch")]
    assert parse_bind(bind_body(interventions="x"), BOOKING).interventions == ()


def test_new_log_events_are_closed_words() -> None:
    for event in ("r1_watch_after_check", "r1_watch_identity_engines", "r1_watch_capture_capped", "r1_watch_capture_swept"):
        assert event in EVENTS
