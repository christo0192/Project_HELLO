"""Independent tests of A1 (Lexy identity speaks, the watcher): switches, the bind's ``identity``
block, the presence ``identity`` object and the health ``identity_stats`` contract.

Written from design-v2 (SECTION 0 and PACKET A1) and the API side's ``wire.ts`` / ``rules.ts``; not
from the builder's code. Every value is synthetic.
"""

from __future__ import annotations

import json
import random
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from conftest import INBOUND_SECRET, SERVICE_SECRET, TEST_SECRET

from r1_watch.config import load_settings
from r1_watch.contracts import (
    IDENTITY_RULE_SPECS,
    IdentityRule,
    parse_bind,
    parse_identity_block,
)
from r1_watch.pipeline import IDENTITY_STATS_MAX_BYTES, bounded_identity_stats
from r1_watch.presence import IdentityState, PresenceState, PresenceTracker

BOOKING = "11111111-2222-4333-8444-555555555555"
REPO = Path(__file__).resolve().parents[3]

GOOD_ENV = {
    "RECALL_WEBHOOK_SECRET": TEST_SECRET,
    "R1_INTEGRITY_SERVICE_SECRET": SERVICE_SECRET,
    "R1_WATCH_INBOUND_SECRET": INBOUND_SECRET,
    "R1_WATCH_API_URL": "https://project-hello-api.fly.dev/",
    "R1_WATCH_ALLOWED_HOSTS": "example-bucket.r2.cloudflarestorage.com, us-east-1.recall.ai",
}

# ── the API's side, mirrored (A0: app/api/src/lib/r1/meet/integrity/rules.ts and wire.ts) ──────────

#: R1_LEXY_IDENTITY_RULE and R1_LEXY_IDENTITY_RULE_BOUNDS: key -> (default, min, max, int)
API_IDENTITY_RULE: dict[str, tuple[float, float, float, bool]] = {
    "lip_window_s": (10, 4, 30, False),
    "lip_min_voiced_s": (6, 2, 30, False),
    "lip_max_ratio": (0.1, 0, 0.5, False),
    "lip_min_coverage": (0.5, 0.1, 1, False),
    "lip_min_face_px": (120, 40, 480, True),
    "lip_clear_voiced_s": (4, 1, 30, False),
    "lip_clear_ratio": (0.35, 0.05, 1, False),
    "face_slot_ms": (3000, 1000, 30000, True),
    "face_enrol_slot_ms": (5000, 1000, 30000, True),
    "face_sim": (0.3, 0, 1, False),
    "face_bad": (3, 1, 20, True),
    "face_clear": (2, 1, 20, True),
    "voice_sim": (0.3, 0, 1, False),
    "voice_min_net_s": (9, 3, 60, False),
    "voice_bad_share": (0.6, 0.1, 1, False),
    "voice_min_checks": (4, 1, 50, True),
    "voice_corr_checks": (3, 1, 20, True),
    "voice_corr_bad": (2, 1, 20, True),
    "voice_clear_net_s": (6, 1, 60, False),
    "voice_clear_share": (0.8, 0.1, 1, False),
    "enrol_lock_s": (20, 5, 120, False),
    "enrol_min_s": (12, 3, 120, False),
    "enrol_min_windows": (8, 1, 100, True),
    "enrol_trim": (0.15, 0, 1, False),
    "enrol_lip_ratio": (0.4, 0, 1, False),
    "enrol_lip_coverage": (0.6, 0, 1, False),
    "enrol_late_s": (240, 30, 900, True),
    "adapt_net_s": (9, 3, 60, False),
    "adapt_max": (2, 0, 5, True),
    "settle_cap_ms": (3000, 500, 10000, True),
    "max_window_span_ms": (4500, 1000, 30000, True),
}

#: R1_LEXY_IDENTITY_STATS_NUMBERS / _WORDS / _TIMELINES (wire.ts, A0 rule P8)
API_STATS_NUMBERS = (
    "voice_enrol_started_at",
    "voice_enrol_done_at",
    "enrol_windows",
    "enrol_trimmed",
    "enrol_admitted_n",
    "enrol_rejected_echo",
    "enrol_rejected_faces",
    "enrol_rejected_lips",
    "enrol_rejected_face_other",
    "enrol_rejected_share",
    "enrol_rejected_episode",
    "enrol_rejected_span",
    "enrol_rejected_unknown",
    "enrol_net_s",
    "enrol_sim_med",
    "enrol_sim_p10",
    "enrol_purity_one_face",
    "enrol_purity_lips",
    "enrol_purity_face_ok",
    "enrol_split_minor_share",
    "enrol_split_cos",
    "voice_windows",
    "voice_checks",
    "voice_checks_ok",
    "echo_overlap_dropped",
    "echo_bank_dropped",
    "voice_span_dropped",
    "voice_check_sim_p10",
    "voice_check_sim_p50",
    "voice_check_sim_p90",
    "face_check_sim_p10",
    "face_check_sim_p50",
    "face_check_sim_p90",
    "voice_drift",
    "voice_adapted",
    "voice_low_unclear",
    "ep_face_n",
    "ep_face_s",
    "ep_voice_n",
    "ep_voice_s",
    "ep_lips_n",
    "ep_lips_s",
    "shadow_face_n",
    "shadow_voice_n",
    "shadow_lips_n",
)
API_STATS_WORDS = {"enrol_mode": ("fast", "min", "late", "unguarded"), "voice_engine": ("ecapa", "redimnet2")}
API_STATS_TIMELINES = ("timeline_voice", "timeline_face")
API_STATS_MAX_BYTES = 4096
API_STATS_TIMELINE_MAX = 40


def jsonb_text_bytes(value: Any) -> int:
    """The API's ``r1LexyJsonbTextBytes``: JSON.stringify plus one byte per ``:`` and ``,`` outside
    strings (Postgres prints ``jsonb::text`` with a space after each)."""
    text = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    extra = 0
    in_str = False
    i = 0
    while i < len(text):
        c = text[i]
        if in_str:
            if c == "\\":
                i += 1
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c in ":,":
            extra += 1
        i += 1
    return len(text.encode("utf-8")) + extra


def _two_decimals(v: float) -> bool:
    return abs(v * 100 - round(v * 100)) < 1e-6


def api_stats_error(stats: Any) -> str | None:
    """The first reason the API's ``r1LexyIdentityStatsSchema`` would refuse ``stats``, or None."""
    if not isinstance(stats, dict):
        return "not_object"
    allowed = set(API_STATS_NUMBERS) | set(API_STATS_WORDS) | set(API_STATS_TIMELINES)
    for key, value in stats.items():
        if key not in allowed:
            return f"unknown_key:{key}"
        if key in API_STATS_NUMBERS:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or abs(value) > 1e9 or not _two_decimals(value):
                return f"number:{key}"
        elif key in API_STATS_WORDS:
            if value not in API_STATS_WORDS[key]:
                return f"word:{key}"
        else:
            if not isinstance(value, list) or len(value) > API_STATS_TIMELINE_MAX:
                return f"timeline:{key}"
            for row in value:
                if not isinstance(row, list) or len(row) != 4:
                    return f"bucket:{key}"
                n, ok, lo, med = row
                if not all(isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= 100_000 for x in (n, ok)) or ok > n:
                    return f"bucket_count:{key}"
                if n == 0 and (lo is not None or med is not None):
                    return f"bucket_empty:{key}"
                if n > 0 and not all(isinstance(x, (int, float)) and not isinstance(x, bool) and _two_decimals(x) for x in (lo, med)):
                    return f"bucket_number:{key}"
    if jsonb_text_bytes(stats) > API_STATS_MAX_BYTES:
        return "size"
    return None


API_WIRE = REPO / "app" / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "wire.ts"
API_RULES = REPO / "app" / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "rules.ts"


def test_the_mirrors_match_the_api_source_when_it_is_in_the_tree() -> None:
    """Once A0 and A1 sit in one tree, the mirrors above must equal the API's source; before that
    (A0 not merged) the in-tree API has no identity constants and only the mirror is checked."""
    wire = API_WIRE.read_text(encoding="utf-8") if API_WIRE.exists() else ""
    if "R1_LEXY_IDENTITY_STATS_NUMBERS" in wire:
        block = wire[wire.index("R1_LEXY_IDENTITY_STATS_NUMBERS") : wire.index("R1_LEXY_IDENTITY_STATS_WORDS")]
        assert tuple(re.findall(r"'([a-z0-9_]+)'", block)) == API_STATS_NUMBERS
        assert "R1_LEXY_IDENTITY_STATS_MAX_BYTES = 4096" in wire and "R1_LEXY_IDENTITY_STATS_TIMELINE_MAX = 40" in wire
    rules = API_RULES.read_text(encoding="utf-8") if API_RULES.exists() else ""
    if "R1_LEXY_IDENTITY_RULE_BOUNDS" in rules:
        bounds = rules[rules.index("R1_LEXY_IDENTITY_RULE_BOUNDS = ") :]
        for key, (_d, lo, hi, integer) in API_IDENTITY_RULE.items():
            m = re.search(rf"{key}: \{{ min: ([0-9.]+), max: ([0-9.]+)(, int: true)? \}}", bounds)
            assert m is not None, key
            assert (float(m.group(1)), float(m.group(2)), m.group(3) is not None) == (lo, hi, integer), key
    assert len(API_STATS_NUMBERS) == len(set(API_STATS_NUMBERS)) == 45


# ── switches (SECTION 0.6, A1 test 13) ────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "name,attr", [("R1_WATCH_IDENTITY_LIVE", "identity_live"), ("R1_WATCH_VOICE_ENROL_GUARDED", "voice_enrol_guarded")]
)
@pytest.mark.parametrize(
    "raw,want",
    [
        (None, "off"),
        ("", "off"),
        ("   ", "off"),
        ("off", "off"),
        ("OFF", "off"),
        (" log ", "log"),
        ("Log", "log"),
        ("on", "on"),
        ("ON\t", "on"),
    ],
)
def test_each_switch_reads_its_three_words_in_any_case(name: str, attr: str, raw: str | None, want: str) -> None:
    env = dict(GOOD_ENV)
    if raw is not None:
        env[name] = raw
    assert getattr(load_settings(env), attr) == want


@pytest.mark.parametrize(
    "name,attr", [("R1_WATCH_IDENTITY_LIVE", "identity_live"), ("R1_WATCH_VOICE_ENROL_GUARDED", "voice_enrol_guarded")]
)
@pytest.mark.parametrize("raw", ["yes", "true", "1", "say", "staff", "o n", "shadow"])
def test_an_invalid_switch_value_reads_off_and_the_watcher_starts(name: str, attr: str, raw: str) -> None:
    """Design amendment S2: a typo never stops every interview; it reads ``off`` and is named once."""
    s = load_settings({**GOOD_ENV, name: raw})
    assert getattr(s, attr) == "off"
    assert s.identity_switch_bad == (attr,)


def test_both_switches_default_off() -> None:
    s = load_settings(GOOD_ENV)
    assert (s.identity_live, s.voice_enrol_guarded) == ("off", "off")


def test_the_watcher_switches_are_registered_in_the_watchers_config_and_not_in_the_env_schema() -> None:
    """SECTION 0.6 as amended: the watcher's switches live in ``r1_watch/config.py`` only, like every
    earlier watcher switch. The environment schema has no r1-watch component and the env-contract
    script cannot see reads made through the mapping given to ``load_settings``, so a schema entry
    would break that script: neither name may appear there."""
    config_src = (REPO / "app" / "r1-watch" / "r1_watch" / "config.py").read_text(encoding="utf-8")
    schema = (REPO / "config" / "environment.schema.json").read_text(encoding="utf-8")
    for name, attr, word in (
        ("R1_WATCH_IDENTITY_LIVE", "identity_live", "invalid_identity_live"),
        ("R1_WATCH_VOICE_ENROL_GUARDED", "voice_enrol_guarded", "invalid_voice_enrol_guarded"),
    ):
        assert re.search(rf'identity_switch\(env, "{name}", "{attr}"\)', config_src), f"{name} is not read in config.py"
        assert name not in schema, f"{name} must not be declared in config/environment.schema.json"
        assert getattr(load_settings(GOOD_ENV), attr) == "off"
        for raw in ("off", "log", "on"):
            assert getattr(load_settings({**GOOD_ENV, name: raw}), attr) == raw
        bad = load_settings({**GOOD_ENV, name: "maybe"})  # amendment S2: reads off, named, starts
        assert getattr(bad, attr) == "off" and bad.identity_switch_bad == (attr,) and word.endswith(attr)


# ── the bind's identity block (SECTION 0.3) ──────────────────────────────────────────────────────


def test_the_watcher_rule_defaults_and_bounds_are_the_apis() -> None:
    assert set(IDENTITY_RULE_SPECS) == set(API_IDENTITY_RULE)
    rule = IdentityRule()
    for key, (default, lo, hi, integer) in API_IDENTITY_RULE.items():
        spec = IDENTITY_RULE_SPECS[key]
        assert (spec.default, spec.lo, spec.hi, spec.integer) == (default, lo, hi, integer), key
        assert getattr(rule, key) == default, key


def _block(**over: Any) -> dict[str, Any]:
    rule = {k: v[0] for k, v in API_IDENTITY_RULE.items()}
    block: dict[str, Any] = {"v": 1, "face": "log", "voice": "log", "lips": "say", "rule": rule}
    block.update(over)
    return block


def test_a_full_block_parses_with_the_apis_numbers_and_no_default_taken() -> None:
    block, bad = parse_identity_block(_block())
    assert not bad and block is not None
    assert (block.face, block.voice, block.lips, block.defaulted) == ("log", "log", "say", 0)
    assert block.rule == IdentityRule()


@pytest.mark.parametrize(
    "raw",
    [
        "identity",
        [1],
        7,
        {"v": True, "face": "log", "voice": "log", "lips": "log"},
        {"v": "1", "face": "log", "voice": "log", "lips": "log"},
        {"v": 2, "face": "log", "voice": "log", "lips": "log"},
        {"v": 1.5, "face": "log", "voice": "log", "lips": "log"},
        {"v": 1, "face": "on", "voice": "log", "lips": "log"},
        {"v": 1, "face": "log", "voice": "staff", "lips": "log"},
        {"v": 1, "face": "log", "voice": "log", "lips": "SAY"},
        {"v": 1, "face": "log", "voice": "log"},
        {"v": 1, "face": "log", "voice": "log", "lips": "log", "rule": [1, 2]},
        {"v": 1, "face": "log", "voice": "log", "lips": "log", "rule": "fast"},
    ],
)
def test_a_block_that_breaks_the_contract_is_ignored_and_reported(raw: Any) -> None:
    assert parse_identity_block(raw) == (None, True)


def test_an_absent_or_null_block_is_simply_absent() -> None:
    assert parse_identity_block(None) == (None, False)


def test_a_block_with_every_mode_off_reads_as_absent() -> None:
    assert parse_identity_block(_block(face="off", voice="off", lips="off")) == (None, False)


def test_unknown_rule_keys_are_ignored_and_missing_or_out_of_bounds_take_the_default() -> None:
    rule = {k: v[0] for k, v in API_IDENTITY_RULE.items()}
    rule["future_knob"] = 99
    rule["voice_sim"] = 0.45  # in bounds: taken
    rule["face_bad"] = 3.5  # integer field: default
    rule["lip_max_ratio"] = 0.9  # above 0.5: default
    rule["enrol_late_s"] = True  # a bool is not a number: default
    del rule["adapt_max"]  # missing: default
    block, bad = parse_identity_block(_block(rule=rule))
    assert not bad and block is not None
    assert block.rule.voice_sim == pytest.approx(0.45)
    assert (block.rule.face_bad, block.rule.lip_max_ratio, block.rule.enrol_late_s, block.rule.adapt_max) == (3, 0.10, 240, 2)
    assert block.defaulted == 4
    assert not hasattr(block.rule, "future_knob")


def test_a_rule_missing_entirely_takes_every_default() -> None:
    raw = _block()
    del raw["rule"]
    block, bad = parse_identity_block(raw)
    assert not bad and block is not None and block.rule == IdentityRule()


def test_parse_bind_carries_the_block_and_a_bind_without_it_is_unchanged() -> None:
    base: dict[str, Any] = {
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
        "candidate_map": [],
    }
    plain = parse_bind(base, BOOKING)
    assert plain.identity is None and plain.identity_bad is False
    with_block = parse_bind({**base, "identity": _block()}, BOOKING)
    assert with_block.identity is not None and with_block.identity.lips == "say"
    assert replace(with_block, identity=None) == plain  # nothing else in the bind moves
    broken = parse_bind({**base, "identity": {"v": 9}}, BOOKING)
    assert broken.identity is None and broken.identity_bad is True
    assert replace(broken, identity_bad=False) == plain  # the bind still stands
    assert plain.ruleset_version == "r1-integrity-v1"


# ── the presence identity object (SECTION 0.1) ───────────────────────────────────────────────────

API_IDENTITY_KEYS = ("v", "face", "voice", "lips", "tmpl", "fe", "ve", "le", "vn", "ln")
API_IDENTITY_WORDS = {
    "face": ("ok", "mismatch", "unknown"),
    "voice": ("ok", "mismatch", "unknown", "enrolling"),
    "lips": ("ok", "still", "unknown"),
    "tmpl": ("off", "collecting", "locked", "late"),
}
API_IDENTITY_INTS = {"fe": 999_999, "ve": 999_999, "le": 999_999, "vn": 65_535, "ln": 65_535}


def api_identity_error(obj: Any) -> str | None:
    """The API's ``r1LexyPresenceIdentitySchema``: exact keys, closed words, bounded integers, <= 160 B."""
    if not isinstance(obj, dict) or tuple(sorted(obj)) != tuple(sorted(API_IDENTITY_KEYS)):
        return "keys"
    if obj["v"] != 1 or isinstance(obj["v"], bool):
        return "v"
    for key, words in API_IDENTITY_WORDS.items():
        if obj[key] not in words:
            return key
    for key, top in API_IDENTITY_INTS.items():
        v = obj[key]
        if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= top:
            return key
    if len(json.dumps(obj, separators=(",", ":")).encode("utf-8")) > 160:
        return "size"
    return None


def test_the_worst_case_object_is_accepted_and_within_160_bytes() -> None:
    worst = IdentityState("mismatch", "enrolling", "unknown", "collecting", 999_999, 999_999, 999_999, 65_535, 65_535)
    body = worst.body()
    assert api_identity_error(body) is None
    assert len(json.dumps(body, separators=(",", ":"))) <= 160
    # and the default (python's json default separators) is still within the bound
    assert len(json.dumps(body).encode()) <= 160


def test_random_states_always_give_an_object_the_api_accepts() -> None:
    rng = random.Random(20261218)
    junk_words = ["", "MISMATCH", "maybe", "ok ", "still", "late", "x" * 300]
    for _ in range(3000):
        state = IdentityState(
            face=rng.choice(list(API_IDENTITY_WORDS["face"]) + junk_words),
            voice=rng.choice(list(API_IDENTITY_WORDS["voice"]) + junk_words),
            lips=rng.choice(list(API_IDENTITY_WORDS["lips"]) + junk_words),
            tmpl=rng.choice(list(API_IDENTITY_WORDS["tmpl"]) + junk_words),
            fe=rng.choice([0, 1, 999_999, 1_000_000, 10**12, -5]),
            ve=rng.randint(-10, 2_000_000),
            le=rng.randint(0, 10**9),
            vn=rng.choice([0, 65_535, 65_536, 10**7, -1]),
            ln=rng.randint(-3, 100_000),
        )
        body = state.body()
        assert api_identity_error(body) is None, body
        # closed words and integers only: no float, no nested value
        assert all(isinstance(v, (str, int)) and not isinstance(v, bool) for v in body.values())


def test_an_episode_opening_or_closing_is_urgent_and_a_counter_change_is_quiet() -> None:
    base = IdentityState("ok", "ok", "ok", "locked", 0, 0, 0, 0, 0)
    urgent = [
        replace(base, face="mismatch", fe=1),
        replace(base, voice="mismatch", ve=1),
        replace(base, lips="still", le=1),
    ]
    for opened in urgent:
        assert opened.urgent_against(base), opened
        # and it closing again is urgent too
        assert replace(opened, face="ok", voice="ok", lips="ok").urgent_against(opened)
    quiet = [
        replace(base, vn=3),
        replace(base, ln=4),
        replace(base, tmpl="late"),
        replace(base, voice="unknown"),
        replace(base, voice="enrolling"),
        replace(base, face="unknown"),
        replace(base, lips="unknown"),
    ]
    for q in quiet:
        assert not q.urgent_against(base), q
    open_voice = replace(base, voice="mismatch", ve=1, vn=1)
    assert not replace(open_voice, vn=5).urgent_against(open_voice)


def test_the_tracker_sends_identity_only_after_a_published_state_and_quiet_for_counters() -> None:
    p = PresenceTracker()
    first = IdentityState("unknown", "enrolling", "unknown", "collecting")
    assert p.identity_update(first) is None  # nothing published yet: it rides on the first post
    p.sample(1, 1_000)
    out = p.sample(1, 1_200)
    assert out is not None and out.state == PresenceState("present", 1, "on", "ok")
    assert out.identity == first  # the first post carries it
    counted = replace(first, tmpl="locked", voice="ok")
    upd = p.identity_update(counted)
    assert upd is not None and upd.identity_only and upd.quiet and upd.identity == counted
    assert upd.state == out.state  # the presence state itself is unchanged
    assert p.identity_update(counted) is None  # no change, nothing
    opened = replace(counted, lips="still", le=1)
    upd = p.identity_update(opened)
    assert upd is not None and upd.identity_only and not upd.quiet


# ── identity_stats (W-N1, A0 rule P8) ────────────────────────────────────────────────────────────


def test_bounded_stats_round_floats_and_trim_the_oldest_buckets_to_fit_postgres_text() -> None:
    rows = [[n, n // 2, 0.123456, 0.987654] for n in range(1, 41)]
    stats: dict[str, object] = {k: 123456.78901 for k in API_STATS_NUMBERS}
    stats.update({"enrol_mode": "fast", "voice_engine": "ecapa", "timeline_voice": rows, "timeline_face": list(rows)})
    out = bounded_identity_stats(stats)
    assert IDENTITY_STATS_MAX_BYTES == API_STATS_MAX_BYTES
    assert jsonb_text_bytes(out) <= API_STATS_MAX_BYTES
    assert all(_two_decimals(v) for k, v in out.items() if k in API_STATS_NUMBERS)
    # whatever buckets are kept are the latest ones
    tl = out.get("timeline_voice")
    if tl:
        assert tl[-1][0] == 40  # type: ignore[index]
