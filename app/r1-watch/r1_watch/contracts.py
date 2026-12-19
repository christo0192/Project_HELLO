"""Wire-contract constants and pure helpers (contracts.md, version 1).

Everything here is pure: no I/O, no clock, no environment. The closed lists mirror contracts.md
section 1; the rule defaults mirror section 7 (the API sends the real settings through bind, these
are only the fallback for a missing or invalid value, never a second source of truth).
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

RULESET_VERSION = "r1-integrity-v1"
ORIGIN_LIVE = "live"

RULE_IDS: tuple[str, ...] = (
    "face_absent",
    "faces_multiple",
    "still_face_in_view",
    "head_turned_while_speaking",
    "eyes_away_while_speaking",
    "speech_without_lip_movement",
    "voice_mismatch",
    "face_mismatch",
    "identity_after_rejoin",
    "candidate_unclear",
    "participant_joined",
    "other_participant_speech",
)

#: The rules this watcher evaluates live. `participant_joined` is made by the API. The three
#: same-person rules (`voice_mismatch`, `face_mismatch`, `identity_after_rejoin`) run on the identity
#: engines (task B2) and are silent when those engines are off.
WATCHER_RULE_IDS: tuple[str, ...] = (
    "face_absent",
    "faces_multiple",
    "still_face_in_view",
    "head_turned_while_speaking",
    "eyes_away_while_speaking",
    "speech_without_lip_movement",
    "other_participant_speech",
    "candidate_unclear",
    "voice_mismatch",
    "face_mismatch",
    "identity_after_rejoin",
)

#: Same-person rules: their episodes carry the fused view of the other modality (addendum A7) and
#: share Lexy's routine-check line, whose response the watcher verifies (addendum A6).
SAME_PERSON_RULE_IDS = frozenset({"voice_mismatch", "face_mismatch", "identity_after_rejoin"})
#: Rules whose spoken line is the routine-check (liveness) prompt (contracts section 5).
ROUTINE_CHECK_RULE_IDS = frozenset(SAME_PERSON_RULE_IDS | {"speech_without_lip_movement"})

#: Rules whose evidence is visual: they get up to three stills. Audio and event rules get none.
STILL_RULE_IDS = frozenset(
    {
        "face_absent",
        "faces_multiple",
        "still_face_in_view",
        "head_turned_while_speaking",
        "eyes_away_while_speaking",
        "speech_without_lip_movement",
        "face_mismatch",
        "identity_after_rejoin",
    }
)

ENGINES = ("pb", "vlm", "pb_vlm_confirm", "events")
ACTIONS = ("record", "record_and_speak")
ROLES = ("candidate", "other", "host", "provisional")
DECIDED_BY = ("rule", "face", "voice", "post_call")
HEALTH_STATUSES = ("bound", "lost", "ended")
ENROL_VALUES = ("done", "insufficient", "restarted", "off")
AFTER_CHECK_VALUES = ("resolved", "persisted", "unknown")
LIVENESS_VALUES = ("done", "not_done", "unknown")
PREWAKE_VALUES = ("ok", "failed", "none")

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
#: A short closed word: what may appear as a string value in `measured`, `thresholds` or a log line.
CLOSED_WORD_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}\Z")
FLAG8_RE = re.compile(r"^[0-9a-f]{8}\Z")

MAX_FLAT_OBJECT_BYTES = 4000  # "under 4 KB each"
MAX_ABS_NUMBER = 1e12


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and UUID_RE.match(value) is not None


def is_closed_word(value: object) -> bool:
    return isinstance(value, str) and CLOSED_WORD_RE.match(value) is not None


# ── Time ────────────────────────────────────────────────────────────────────


def iso_ms(epoch_ms: int) -> str:
    """ISO-8601 UTC with milliseconds: ``2026-12-14T09:30:05.123Z``."""
    ms = int(epoch_ms)
    dt = datetime.fromtimestamp(ms // 1000, tz=UTC)
    return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms % 1000:03d}Z"


_ISO_RE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:[0-9]{2})\Z")


def parse_iso_ms(value: object) -> int | None:
    """Epoch milliseconds of an ISO-8601 time with a zone, or None. Fractions beyond ms truncate."""
    if not isinstance(value, str) or len(value) > 40:
        return None
    m = _ISO_RE.match(value)
    if not m:
        return None
    year, month, day, hour, minute, second, frac, zone = m.groups()
    try:
        dt = datetime(int(year), int(month), int(day), int(hour), int(minute), int(second), tzinfo=UTC)
    except ValueError:
        return None
    ms = int(dt.timestamp()) * 1000
    if frac:
        ms += int((frac + "00")[:3])
    if zone != "Z":
        sign = 1 if zone[0] == "+" else -1
        offset_min = int(zone[1:3]) * 60 + int(zone[4:6])
        ms -= sign * offset_min * 60_000
    return ms


# ── Flat objects (`measured`, `thresholds`) ─────────────────────────────────


def _clean_number(value: float) -> float | int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if abs(value) <= MAX_ABS_NUMBER else None
    if isinstance(value, float):
        if not math.isfinite(value) or abs(value) > MAX_ABS_NUMBER:
            return None
        return round(value, 4)
    return None


def clean_flat(obj: Mapping[str, Any] | None) -> dict[str, Any]:
    """A flat object of numbers, booleans and closed words under 4 KB.

    Keys must be closed words; anything else (nested objects, free text, ids, URLs) is dropped.
    If the result is still too big, keys are dropped from the end until it fits.
    """
    out: dict[str, Any] = {}
    if not obj:
        return out
    for key, value in obj.items():
        if not is_closed_word(key):
            continue
        if isinstance(value, bool):
            out[key] = value
        elif isinstance(value, (int, float)):
            num = _clean_number(value)
            if num is not None:
                out[key] = num
        elif is_closed_word(value):
            out[key] = value
    while out and len(json.dumps(out, separators=(",", ":")).encode()) >= MAX_FLAT_OBJECT_BYTES:
        out.pop(next(reversed(out)))
    return out


# ── Rule settings (section 7 defaults; bind delivers the real values) ───────


@dataclass(frozen=True)
class ThresholdSpec:
    default: float
    lo: float
    hi: float
    integer: bool = False


@dataclass(frozen=True)
class RuleDefaults:
    enabled: bool
    engine: str
    action: str
    thresholds: Mapping[str, ThresholdSpec] = field(default_factory=dict)


def _t(default: float, lo: float, hi: float, integer: bool = False) -> ThresholdSpec:
    return ThresholdSpec(default, lo, hi, integer)


RULE_DEFAULTS: dict[str, RuleDefaults] = {
    "face_absent": RuleDefaults(
        True,
        "pb",
        "record_and_speak",
        {"absent_s": _t(5, 1, 600), "min_frame_coverage": _t(0.7, 0.1, 1.0), "absent_ratio": _t(0.9, 0.5, 1.0)},
    ),
    "faces_multiple": RuleDefaults(
        True,
        "pb",
        "record_and_speak",
        {
            "min_conf": _t(0.6, 0.3, 0.99),
            "min_height_ratio": _t(0.06, 0.01, 0.9),
            "hits": _t(5, 1, 60, True),
            "window": _t(6, 1, 60, True),
        },
    ),
    "still_face_in_view": RuleDefaults(True, "pb", "record", {"still_s": _t(60, 10, 3600)}),
    "head_turned_while_speaking": RuleDefaults(
        True,
        "pb",
        "record",
        {
            "yaw_deg": _t(30, 5, 89),
            "pitch_deg": _t(25, 5, 89),
            "min_speech_s": _t(10, 1, 600),
            "min_turned_s": _t(8, 1, 600),
            "min_ratio": _t(0.6, 0.05, 1.0),
        },
    ),
    "eyes_away_while_speaking": RuleDefaults(
        True,
        "pb",
        "record",
        {
            "h_offset": _t(0.15, 0.02, 1.0),
            "v_offset": _t(0.12, 0.02, 1.0),
            "min_away_s": _t(8, 1, 600),
            "min_ratio": _t(0.5, 0.05, 1.0),
            "max_head_deg": _t(20, 1, 89),
            "min_eye_px": _t(20, 4, 1000),
        },
    ),
    "speech_without_lip_movement": RuleDefaults(
        True,
        "pb",
        "record",
        {"min_speech_s": _t(6, 1, 600), "max_lip_ratio": _t(0.25, 0.01, 1.0), "min_face_px": _t(90, 10, 4000)},
    ),
    "voice_mismatch": RuleDefaults(
        True,
        "pb",
        "record",
        {"sim": _t(0.30, 0.0, 1.0), "bad": _t(8, 1, 100, True), "window": _t(10, 1, 100, True), "clear": _t(6, 1, 100, True)},
    ),
    "face_mismatch": RuleDefaults(True, "pb", "record", {"sim": _t(0.30, 0.0, 1.0), "bad": _t(4, 1, 100, True)}),
    "identity_after_rejoin": RuleDefaults(True, "pb", "record", {"face_wait_s": _t(30, 1, 600), "voice_speech_s": _t(15, 1, 600)}),
    "candidate_unclear": RuleDefaults(True, "events", "record", {}),
    "participant_joined": RuleDefaults(True, "events", "record", {}),
    "other_participant_speech": RuleDefaults(
        True,
        "pb",
        "record",
        {"min_speech_s": _t(5, 0.5, 600), "window_s": _t(60, 5, 3600), "quiet_s": _t(30, 1, 3600)},
    ),
}


@dataclass(frozen=True)
class RuleSettings:
    rule_id: str
    enabled: bool
    engine: str
    action: str
    thresholds: Mapping[str, float]
    #: closed word: "bind" when every field came from bind, "partial" when some fell back.
    source: str = "bind"

    @property
    def reported_engine(self) -> str:
        """The engine named on a flag: the watcher only runs the purpose-built half live."""
        return "events" if self.engine == "events" else "pb"


def _threshold(spec: ThresholdSpec, raw: object) -> tuple[float, bool]:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return spec.default, False
    value = float(raw)
    if not math.isfinite(value) or value < spec.lo or value > spec.hi:
        return spec.default, False
    if spec.integer:
        if value != int(value):
            return spec.default, False
        return int(value), True
    return value, True


def effective_rule(rule_id: str, raw: object) -> RuleSettings:
    """One rule's settings: bind's values where valid, the section-7 default where not."""
    defaults = RULE_DEFAULTS[rule_id]
    ok = isinstance(raw, Mapping)
    src: Mapping[str, Any] = raw if isinstance(raw, Mapping) else {}
    enabled = src.get("enabled")
    if not isinstance(enabled, bool):
        enabled, ok = defaults.enabled, False
    engine = src.get("engine")
    if engine not in ENGINES:
        engine, ok = defaults.engine, False
    action = src.get("action")
    if action not in ACTIONS:
        action, ok = defaults.action, False
    raw_thresholds = src.get("thresholds")
    if not isinstance(raw_thresholds, Mapping):
        raw_thresholds, ok = {}, ok and not defaults.thresholds
    thresholds: dict[str, float] = {}
    for key, spec in defaults.thresholds.items():
        value, good = _threshold(spec, raw_thresholds.get(key))
        thresholds[key] = value
        ok = ok and good
    # Cross-field sanity: hits can never exceed the window it is counted in.
    if rule_id == "faces_multiple" and thresholds["hits"] > thresholds["window"]:
        thresholds["hits"] = defaults.thresholds["hits"].default
        thresholds["window"] = defaults.thresholds["window"].default
        ok = False
    if rule_id == "head_turned_while_speaking" and thresholds["min_turned_s"] > thresholds["min_speech_s"]:
        thresholds["min_turned_s"] = defaults.thresholds["min_turned_s"].default
        thresholds["min_speech_s"] = defaults.thresholds["min_speech_s"].default
        ok = False
    return RuleSettings(rule_id, enabled, engine, action, thresholds, "bind" if ok else "partial")


def effective_rules(raw_rules: object) -> dict[str, RuleSettings]:
    """Settings for every rule the watcher runs. A missing or broken rule uses its defaults."""
    rules = raw_rules if isinstance(raw_rules, Mapping) else {}
    return {rule_id: effective_rule(rule_id, rules.get(rule_id)) for rule_id in WATCHER_RULE_IDS}


# ── Bind (section 3.1) ──────────────────────────────────────────────────────


@dataclass(frozen=True)
class CandidateMapRow:
    participant_id: int
    role: str
    decided_by: str
    at_ms: int


@dataclass(frozen=True)
class SpokenIntervention:
    flag8: str
    rule_id: str
    spoken_at_ms: int


MAX_INTERVENTIONS = 16


def parse_rule_counts(raw: object) -> tuple[tuple[str, int], ...]:
    """The proposed optional ``rule_counts`` object of a bind answer (M7): known rule ids to a
    non-negative count; anything else is skipped (never an error: the field is optional)."""
    if not isinstance(raw, dict):
        return ()
    out: list[tuple[str, int]] = []
    for rule_id, n in raw.items():
        if rule_id in RULE_IDS and isinstance(n, int) and not isinstance(n, bool) and 0 <= n <= 1_000_000:
            out.append((rule_id, n))
    return tuple(sorted(out))


def parse_interventions(raw: object) -> tuple[SpokenIntervention, ...]:
    """The proposed optional ``interventions`` list of a bind answer; bad rows are skipped."""
    if not isinstance(raw, list):
        return ()
    out: list[SpokenIntervention] = []
    for row in raw[:MAX_INTERVENTIONS]:
        if not isinstance(row, Mapping):
            continue
        flag8 = row.get("flag8")
        rule_id = row.get("rule_id")
        spoken = parse_iso_ms(row.get("spoken_at"))
        if not isinstance(flag8, str) or not FLAG8_RE.match(flag8) or rule_id not in RULE_IDS or spoken is None:
            continue
        out.append(SpokenIntervention(flag8, rule_id, spoken))
    return tuple(out)


@dataclass(frozen=True)
class BindInfo:
    booking_id: str
    epoch: int
    recall_bot_id: str
    bot_participant_id: int | None
    session_id: str | None
    round_id: str | None
    mode: str
    video: bool
    capture: bool
    postcall: bool
    ruleset_version: str
    rules: Mapping[str, RuleSettings]
    candidate_map: tuple[CandidateMapRow, ...]
    #: PROPOSED contract addition (B2 report): spoken interventions of the booking's session, so the
    #: watcher learns when Lexy said a line. Empty when the API does not send the field.
    interventions: tuple[SpokenIntervention, ...] = ()
    #: PROPOSED contract addition (B4 report, M7): live flags already stored for this booking per
    #: rule (all epochs), so the per-rule cap of a call survives a reconnect. Empty when absent.
    rule_counts: tuple[tuple[str, int], ...] = ()
    #: Slice 1 (Lexy camera truth): the API sends ``presence: true`` only when R1_LEXY_CAMERA_TRUTH
    #: is effective for this booking. Absent or anything but ``true`` = the presence publisher is off.
    presence: bool = False
    #: PR 4 (Lexy face every time): the API's ``face_every_time`` block, sent only when
    #: R1_LEXY_FACE_EVERY_TIME is effective for this booking. None = absent or invalid.
    face_every_time: FaceEveryTime | None = None
    #: the block was there but broke its bounds (ignored; the bind stands; logged once, closed word)
    face_every_time_bad: bool = False
    #: vision bundle (S1): the API's ``scene`` block, sent only while vision is effective for the
    #: booking. None = absent or malformed. The session keeps the FIRST bind's value for the socket.
    scene: SceneBind | None = None
    #: the block was there but malformed (ignored; the bind stands; logged once, closed word)
    scene_bad: bool = False
    #: Lexy identity speaks (A1): the API's code-only ``identity`` block, sent only while one of the
    #: identity modes is not ``off`` for the booking. None = absent, invalid, or every mode ``off``.
    identity: IdentityBind | None = None
    #: the block was there but broke the contract (ignored; the bind stands; logged once)
    identity_bad: bool = False


# ── Lexy identity speaks (A1): the code-only ``identity`` bind block ────────
#
# Never stored, never part of ``RULESET_VERSION`` or ``RULE_DEFAULTS``. The API sends its frozen
# ``R1_LEXY_IDENTITY_RULE`` numbers in ``rule``; an unknown key there is ignored, a missing or
# out-of-bounds one takes the watcher's own copy of the same default below.

IDENTITY_MODES = ("off", "log", "say")

#: names, defaults and bounds are the API's ``R1_LEXY_IDENTITY_RULE`` / ``_BOUNDS`` exactly (A0 rules.ts)
IDENTITY_RULE_SPECS: dict[str, ThresholdSpec] = {
    # live lip rule (W-L1)
    "lip_window_s": ThresholdSpec(10, 4, 30),
    "lip_min_voiced_s": ThresholdSpec(6, 2, 30),
    "lip_max_ratio": ThresholdSpec(0.10, 0.0, 0.5),
    "lip_min_coverage": ThresholdSpec(0.5, 0.1, 1.0),
    "lip_min_face_px": ThresholdSpec(120, 40, 480, True),
    "lip_clear_voiced_s": ThresholdSpec(4, 1, 30),
    "lip_clear_ratio": ThresholdSpec(0.35, 0.05, 1.0),
    # fast face checks (W-F1)
    "face_slot_ms": ThresholdSpec(3000, 1000, 30000, True),
    "face_enrol_slot_ms": ThresholdSpec(5000, 1000, 30000, True),
    "face_sim": ThresholdSpec(0.30, 0.0, 1.0),
    "face_bad": ThresholdSpec(3, 1, 20, True),
    "face_clear": ThresholdSpec(2, 1, 20, True),
    # live voice rule (W-V3)
    "voice_sim": ThresholdSpec(0.30, 0.0, 1.0),
    "voice_min_net_s": ThresholdSpec(9, 3, 60),
    "voice_bad_share": ThresholdSpec(0.6, 0.1, 1.0),
    "voice_min_checks": ThresholdSpec(4, 1, 50, True),
    "voice_corr_checks": ThresholdSpec(3, 1, 20, True),
    "voice_corr_bad": ThresholdSpec(2, 1, 20, True),
    "voice_clear_net_s": ThresholdSpec(6, 1, 60),
    "voice_clear_share": ThresholdSpec(0.8, 0.1, 1.0),
    # guarded enrolment (W-V1, W-V2) and re-adaptation (W-V4)
    "enrol_lock_s": ThresholdSpec(20, 5, 120),
    "enrol_min_s": ThresholdSpec(12, 3, 120),
    "enrol_min_windows": ThresholdSpec(8, 1, 100, True),
    "enrol_trim": ThresholdSpec(0.15, 0.0, 1.0),
    "enrol_lip_ratio": ThresholdSpec(0.40, 0.0, 1.0),
    "enrol_lip_coverage": ThresholdSpec(0.6, 0.0, 1.0),
    "enrol_late_s": ThresholdSpec(240, 30, 900, True),
    "adapt_net_s": ThresholdSpec(9, 3, 60),
    "adapt_max": ThresholdSpec(2, 0, 5, True),
    # settling and windows (W-S1, W-S2)
    "settle_cap_ms": ThresholdSpec(3000, 500, 10000, True),
    "max_window_span_ms": ThresholdSpec(4500, 1000, 30000, True),
}


@dataclass(frozen=True)
class IdentityRule:
    """The A1 thresholds (design section 4). Every field has the default of the same name above."""

    lip_window_s: float = 10
    lip_min_voiced_s: float = 6
    lip_max_ratio: float = 0.10
    lip_min_coverage: float = 0.5
    lip_min_face_px: float = 120
    lip_clear_voiced_s: float = 4
    lip_clear_ratio: float = 0.35
    face_slot_ms: int = 3000
    face_enrol_slot_ms: int = 5000
    face_sim: float = 0.30
    face_bad: int = 3
    face_clear: int = 2
    voice_sim: float = 0.30
    voice_min_net_s: float = 9
    voice_bad_share: float = 0.6
    voice_min_checks: int = 4
    voice_corr_checks: int = 3
    voice_corr_bad: int = 2
    voice_clear_net_s: float = 6
    voice_clear_share: float = 0.8
    enrol_lock_s: float = 20
    enrol_min_s: float = 12
    enrol_min_windows: int = 8
    enrol_trim: float = 0.15
    enrol_lip_ratio: float = 0.40
    enrol_lip_coverage: float = 0.6
    enrol_late_s: float = 240
    adapt_net_s: float = 9
    adapt_max: int = 2
    settle_cap_ms: int = 3000
    max_window_span_ms: int = 4500


@dataclass(frozen=True)
class IdentityBind:
    """``identity: {v: 1, face, voice, lips: off|log|say, rule: {...}}``. ``defaulted`` counts the
    ``rule`` values that were missing or out of bounds and took the watcher's default."""

    face: str
    voice: str
    lips: str
    rule: IdentityRule = field(default_factory=IdentityRule)
    defaulted: int = 0

    @property
    def any_on(self) -> bool:
        return any(m != "off" for m in (self.face, self.voice, self.lips))


def parse_identity_rule(raw: object) -> tuple[IdentityRule, int]:
    """(rule, how many values fell back to the default). Unknown keys are ignored."""
    src: Mapping[str, Any] = raw if isinstance(raw, Mapping) else {}
    values: dict[str, float] = {}
    defaulted = 0
    for key, spec in IDENTITY_RULE_SPECS.items():
        value, good = _threshold(spec, src.get(key))
        values[key] = value
        defaulted += 0 if good else 1
    # cross-field sanity: a part never exceeds its whole
    for part, whole in (("voice_corr_bad", "voice_corr_checks"), ("enrol_min_s", "enrol_lock_s"), ("lip_min_voiced_s", "lip_window_s")):
        if values[part] > values[whole]:
            values[part], values[whole] = IDENTITY_RULE_SPECS[part].default, IDENTITY_RULE_SPECS[whole].default
            defaulted += 1
    ints = {k for k, s in IDENTITY_RULE_SPECS.items() if s.integer}
    return IdentityRule(**{k: (int(v) if k in ints else float(v)) for k, v in values.items()}), defaulted  # type: ignore[arg-type]


def parse_identity_block(raw: object) -> tuple[IdentityBind | None, bool]:
    """(block, bad). Absent (or null) -> (None, False). Not an object, ``v`` not the integer 1, a
    mode word outside ``off|log|say`` or a ``rule`` that is not an object -> (None, True): the bind
    stands without it. A block whose three modes are all ``off`` is treated as absent."""
    if raw is None:
        return None, False
    if not isinstance(raw, Mapping):
        return None, True
    v = raw.get("v")
    if isinstance(v, bool) or not isinstance(v, int) or v != 1:
        return None, True
    modes = [raw.get(k) for k in ("face", "voice", "lips")]
    if any(m not in IDENTITY_MODES for m in modes):
        return None, True
    rule_raw = raw.get("rule")
    if rule_raw is not None and not isinstance(rule_raw, Mapping):
        return None, True
    rule, defaulted = parse_identity_rule(rule_raw)
    block = IdentityBind(str(modes[0]), str(modes[1]), str(modes[2]), rule, defaulted)
    return (block if block.any_on else None), False


@dataclass(frozen=True)
class SceneBind:
    """S1: ``scene: {"second_person": bool}``. Unknown extra keys are tolerated."""

    second_person: bool


def parse_scene(raw: object) -> tuple[SceneBind | None, bool]:
    """(block, bad). Absent (or null) -> (None, False). Not an object, or ``second_person`` missing
    or not a boolean -> (None, True): the bind stands without it."""
    if raw is None:
        return None, False
    if not isinstance(raw, Mapping) or not isinstance(raw.get("second_person"), bool):
        return None, True
    return SceneBind(raw["second_person"]), False


# ── PR 4: the presence rule block (a SEPARATE code-only rule; face_absent is untouched) ──


@dataclass(frozen=True)
class PresenceRule:
    """The presence-only copy of the absence rule. Never stored, never a flag."""

    interval_ms: int = 200
    absent_s: float = 1.4
    absent_ratio: float = 1.0
    min_frame_coverage: float = 0.75
    end_hits: int = 5
    end_window: int = 6


@dataclass(frozen=True)
class FaceEveryTime:
    mode: str  # log | say
    presence_ms: int
    rule: PresenceRule


FACE_EVERY_TIME_MODES = ("log", "say")
#: bounds of PR 3's ``R1_LEXY_PRESENCE_RULE`` table (and ``presence_ms``, which bind sends as 200)
PRESENCE_INTERVAL_BOUNDS = (100, 500)


def _num(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    out = float(value)
    return out if math.isfinite(out) else None


def _int_in(value: object, lo: int, hi: int) -> int | None:
    v = _num(value)
    if v is None or v != int(v) or not lo <= v <= hi:
        return None
    return int(v)


def parse_face_every_time(raw: object) -> tuple[FaceEveryTime | None, bool]:
    """(block, bad). Absent -> (None, False). Anything out of PR 3's bounds -> (None, True): the
    whole block is ignored, never partly used. Unknown extra keys are tolerated."""
    if raw is None:
        return None, False
    if not isinstance(raw, Mapping):
        return None, True
    mode = raw.get("mode")
    presence_ms = _int_in(raw.get("presence_ms"), *PRESENCE_INTERVAL_BOUNDS)
    rule = raw.get("presence_rule")
    if mode not in FACE_EVERY_TIME_MODES or presence_ms is None or not isinstance(rule, Mapping):
        return None, True
    interval = _int_in(rule.get("interval_ms"), *PRESENCE_INTERVAL_BOUNDS)
    absent_s = _num(rule.get("absent_s"))
    ratio = _num(rule.get("absent_ratio"))
    coverage = _num(rule.get("min_frame_coverage"))
    end_hits = _int_in(rule.get("end_hits"), 1, 20)
    end_window = _int_in(rule.get("end_window"), 1, 20)
    if (
        interval is None
        or absent_s is None
        or not 1.0 <= absent_s <= 10.0
        or abs(absent_s * 10 - round(absent_s * 10)) > 1e-6  # step 0.1
        or ratio is None
        or not 0.5 <= ratio <= 1.0
        or coverage is None
        or not 0.1 <= coverage <= 1.0
        or end_hits is None
        or end_window is None
        or end_hits > end_window
    ):
        return None, True
    return FaceEveryTime(mode, presence_ms, PresenceRule(interval, round(absent_s, 1), ratio, coverage, end_hits, end_window)), False


class BindParseError(ValueError):
    """A bind answer that breaks the contract; `word` is a closed word safe to log."""

    def __init__(self, word: str) -> None:
        super().__init__(word)
        self.word = word


def _non_negative_int(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > 2**53:
        return None
    return value


def parse_bind(body: object, booking_id: str) -> BindInfo:
    if not isinstance(body, Mapping):
        raise BindParseError("bind_not_object")
    if body.get("booking_id") != booking_id:
        raise BindParseError("bind_booking_mismatch")
    epoch = _non_negative_int(body.get("epoch"))
    if epoch is None or epoch < 1:
        raise BindParseError("bind_bad_epoch")
    bot_id = body.get("recall_bot_id")
    if not isinstance(bot_id, str) or not UUID_RE.match(bot_id.lower()):
        raise BindParseError("bind_bad_bot_id")
    bot_pid_raw = body.get("bot_participant_id")
    bot_pid = None if bot_pid_raw is None else _non_negative_int(bot_pid_raw)
    if bot_pid_raw is not None and bot_pid is None:
        raise BindParseError("bind_bad_bot_participant")
    session_id = body.get("session_id")
    round_id = body.get("round_id")
    if session_id is not None and not is_uuid(session_id):
        raise BindParseError("bind_bad_session_id")
    if round_id is not None and not is_uuid(round_id):
        raise BindParseError("bind_bad_round_id")
    mode = body.get("mode")
    if mode not in ("observe", "on"):
        raise BindParseError("bind_bad_mode")
    video = body.get("video")
    capture = body.get("capture")
    postcall = body.get("postcall")
    if not isinstance(video, bool) or not isinstance(capture, bool) or not isinstance(postcall, bool):
        raise BindParseError("bind_bad_switch")
    ruleset = body.get("ruleset_version")
    if ruleset != RULESET_VERSION:
        raise BindParseError("bind_bad_ruleset")
    rows: list[CandidateMapRow] = []
    raw_map = body.get("candidate_map")
    if raw_map is None:
        raw_map = []
    if not isinstance(raw_map, list):
        raise BindParseError("bind_bad_candidate_map")
    for row in raw_map[:256]:
        if not isinstance(row, Mapping):
            continue
        pid = _non_negative_int(row.get("participant_id"))
        role = row.get("role")
        decided_by = row.get("decided_by")
        at_ms = parse_iso_ms(row.get("at"))
        if pid is None or role not in ROLES or decided_by not in DECIDED_BY or at_ms is None:
            continue
        rows.append(CandidateMapRow(pid, role, decided_by, at_ms))
    face_every_time, face_every_time_bad = parse_face_every_time(body.get("face_every_time"))
    scene, scene_bad = parse_scene(body.get("scene"))
    identity, identity_bad = parse_identity_block(body.get("identity"))
    return BindInfo(
        booking_id=booking_id,
        epoch=epoch,
        recall_bot_id=bot_id.lower(),
        bot_participant_id=bot_pid,
        session_id=session_id,
        round_id=round_id,
        mode=mode,
        video=video,
        capture=capture,
        postcall=postcall,
        ruleset_version=ruleset,
        rules=effective_rules(body.get("rules")),
        candidate_map=tuple(rows),
        interventions=parse_interventions(body.get("interventions")),
        rule_counts=parse_rule_counts(body.get("rule_counts")),
        presence=body.get("presence") is True,
        face_every_time=face_every_time,
        face_every_time_bad=face_every_time_bad,
        scene=scene,
        scene_bad=scene_bad,
        identity=identity,
        identity_bad=identity_bad,
    )
