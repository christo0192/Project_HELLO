"""M036 S12 PHONE A-to-Z simulator CLI. Test-only; never imported by workers.

Every simulated call runs the production ``agent._run_phone_session`` on the
REAL livekit-agents 1.6.4 AgentSession (see ``tools.m036_simulator_session``),
one call per isolated child process whose environment is the production phone
baseline (``fly.phone.toml`` [env]) plus the effective speaker/judge settings
plus ONE validated target profile arm. Modes:

- ``deterministic``: a fake OpenAI-compatible upstream (no keys, no network);
  plumbing and regression evidence only, never model-quality evidence;
- ``provider``: the production interviewer LLM and judges talk to the real
  provider through a metered, capped, journaled transport.

Requires master ``PHONE_M036_BUNDLE=on`` AND ``PHONE_M036_SIMULATION=on`` in the
operator shell, plus explicit ``--mode`` and a fresh ``--out`` outside every
git checkout. Target profiles never inherit the harness switch.
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
import hashlib
import json
import os
from pathlib import Path
import random
import re
import secrets
import socket
import subprocess
import sys
import time
from typing import Any
from unittest.mock import patch

EXPECTED_SOURCE_COUNT = 115
UNKNOWN_REPLY = "I don't have that information to add."
VOICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = VOICE_ROOT.parents[1]
#: The effective production speaker/judge settings supplied by the operator
#: on 2026-11-28 (non-secret). Deterministic runs use them with fake keys so
#: the production builder constructs exactly the provider client production
#: does; provider runs read them from --env-file instead.
PRODUCTION_PROVIDER_DEFAULTS = {
    "PHONE_PRIMARY_MODEL": "deepseek-v4-flash", "PHONE_LLM_BASE_URL": "https://api.deepseek.com/v1",
    "PHONE_LLM_SDK": "openai", "PHONE_LLM_REASONING_EFFORT": "none", "PHONE_TURN_MODE": "toolless",
    "PHONE_COVERAGE_JUDGE": "on", "PHONE_JUDGE_MODEL": "deepseek-v4-flash",
    "PHONE_JUDGE_URL": "https://api.deepseek.com/v1/chat/completions", "PHONE_JUDGE_MAX_TOKENS": "800",
    "PHONE_JUDGE_RETRIES": "0",
}
PROVIDER_SETTINGS = frozenset({
    "PHONE_PRIMARY_MODEL", "PHONE_LLM_BASE_URL", "PHONE_LLM_SDK", "PHONE_LLM_REASONING_EFFORT",
    "PHONE_TURN_MODE", "PHONE_COVERAGE_JUDGE", "PHONE_JUDGE_MODEL", "PHONE_JUDGE_URL", "PHONE_JUDGE_SDK",
    "PHONE_JUDGE_MAX_TOKENS", "PHONE_JUDGE_RETRIES", "PHONE_JUDGE_REASONING_EFFORT", "PHONE_GATE_JUDGE_MODEL",
    "SARVAM_TTS_MODEL", "SARVAM_TTS_VOICE", "SARVAM_STT_MODEL",
    # Live calls open with the conversational identity turn ("... Am I
    # speaking to <name>?": 115 of 115 corpus calls) while fly.phone.toml
    # leaves PHONE_GATE_FLOW unset (it is set outside the manifest), so a
    # today's-bot run must be able to say so: `--setting PHONE_GATE_FLOW=...`.
    "PHONE_GATE_FLOW"})
_SETTING_VALUE = re.compile(r"^[A-Za-z0-9._:/-]{1,200}$")


def parse_settings(values: list[str] | None) -> dict[str, str]:
    """``--setting NAME=VALUE``: approved, non-secret speaker/judge/gate settings only."""
    result: dict[str, str] = {}
    for item in values or ():
        name, sep, value = item.partition("=")
        if not sep or name not in PROVIDER_SETTINGS or name in result or not _SETTING_VALUE.match(value):
            raise CorpusError("invalid --setting (approved non-secret NAME=VALUE, once each)")
        result[name] = value
    return result


#: Production baseline names that would point the worker at real services.
BASELINE_EXCLUDED = frozenset({"API_BASE", "SUPABASE_SCHEMA", "WORKER_ORCHESTRATION",
                               "PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION"})
_ARM_NAME = re.compile(r"^[a-z][a-z0-9_-]{0,60}$")
#: Every M036 candidate-facing child switch across the bundle's slices. Only
#: the ones DECLARED in this tree's schema are used, so the same CLI enables
#: the real children on the integrated release tree and nothing on a slice.
M036_CHILD_FLAGS = (
    "PHONE_INTERRUPTED_CREDIT_GUARD", "PHONE_STALE_REPLY_CANCEL", "PHONE_WATCHDOG_SPEECH_PAUSE",
    "PHONE_SAARAS_V4", "PHONE_STT_FINAL_METRICS", "PHONE_REPEAT_PRESENCE_REPAIR",
    "PHONE_ESSENTIAL_ANSWER_REPAIR", "PHONE_CARRIER_CALLBACK_GUARD", "PHONE_DATED_ROLE_FACTS",
    "PHONE_WARM_FACTUAL_REPLIES", "PHONE_BULBUL_V4", "PHONE_GENERAL_FOLLOWUPS",
    "PHONE_STREAMED_TAIL_RECOVERY", "PHONE_DELIVERED_QNA_CLOSE", "PHONE_NATURAL_RECONNECT",
    "PHONE_OPENING_SEAM", "PHONE_TURN_INSTRUCTION_ORDER", "PHONE_SUSTAINED_SPEECH_YIELD",
    "PHONE_ANSWER_ASSEMBLY",
    "PHONE_REPAIR_BUDGET", "PHONE_SPEECH_ADMISSION",
    "PHONE_EARLY_ANSWER_MAPPING",
    "PHONE_MISSED_ANSWER_REPAIR", "PHONE_CASUAL_ACKS", "PHONE_DOUBT_PART_ASK",
    "PHONE_AUTO_QUESTION_PARTS", "PHONE_CANDIDATE_QNA_HOLD",
)
#: Bounded non-switch configuration a target profile may set explicitly.
BOUNDED_CONFIG = frozenset({"PHONE_QNA_MAX_ROUNDS", "PHONE_ROLE_PAY_CEILING", "PHONE_ROLE_JOINING_DATE",
                            "PHONE_BULBUL_V4_VOICE", "PHONE_BULBUL_V4_PACE",
                            "PHONE_ROLE_FACTS_PROFILE",
                            "PHONE_SPEECH_YIELD_SEC", "PHONE_SPEECH_YIELD_MAX_FALSE",
                            "PHONE_FOLLOWUP_WORDING", "PHONE_RECONNECT_PROBES"})
#: Default arms. ``master-off-children-on`` is always run: master OFF must
#: override every child, and deterministic mode enforces it byte for byte.
DEFAULT_VARIANTS = ("off", "on", "master-off-children-on")


class CorpusError(ValueError):
    """Input is incomplete, ambiguous in structure, or unsafe to load."""


class AdapterUnavailable(RuntimeError):
    """A required integration has not been implemented/qualified."""


@dataclass(frozen=True)
class Question:
    key: str
    text: str
    mandatory: bool = True
    #: M036 S27 (K9): the plan row's auto parts ({"v", "items"}) when the
    #: source carries them, handed to the worker exactly as the API would.
    parts: dict | None = field(default=None, compare=False, hash=False)


@dataclass(frozen=True)
class SourceFact:
    question_key: str | None
    text: str
    turn_id: int
    gate: bool = False
    interrupted: bool = False
    leg: int = 0
    #: The previous exported turn was ALSO the candidate (no bot line in
    #: between): a split final / continuation, replayed back-to-back.
    follows_candidate: bool = False


@dataclass(frozen=True)
class SourceCall:
    source_id: str
    source_sha256: str
    questions: tuple[Question, ...]
    facts: tuple[SourceFact, ...]
    limitations: tuple[str, ...] = ()
    scoring_context: dict = field(default_factory=dict)
    historical_turns: tuple[dict, ...] = ()
    #: The role the real bot named in its gate role line ("... the Sales
    #: Program Advisor role at ..."), handed to the simulated bot as worker
    #: context like production's ``role_title``. Never candidate knowledge.
    role_title: str | None = None
    #: M036 S27 scenarios (K9, review V4): worker context a SCENARIO source
    #: may carry (only ``candidate_evidence``, the résumé the API hands the
    #: worker). The recorded corpus never sets it.
    worker_context: dict | None = field(default=None, compare=False, hash=False)


_ROLE_LINE = re.compile(r"\b(?:about|for) the ([A-Za-z][A-Za-z0-9 &/,-]{2,80}?) role at ", re.I)


def gate_role_title(turns: list) -> str | None:
    """The role title the real bot spoke in a gate line, if any."""
    for row in turns:
        if row.get("speaker") == "bot" and row.get("gate"):
            match = _ROLE_LINE.search(row.get("text", ""))
            if match:
                return match.group(1).strip()
    return None


def simulation_enabled() -> bool:
    master_on = (os.getenv("PHONE_M036_BUNDLE") or "").strip().lower() == "on"
    child_on = (os.getenv("PHONE_M036_SIMULATION") or "").strip().lower() == "on"
    return master_on and child_on


# ── corpus ───────────────────────────────────────────────────────────────
def _object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise CorpusError("duplicate JSON member")
        result[key] = value
    return result


def _load_json(path: Path) -> tuple[dict, str]:
    if path.is_symlink() or not path.is_file():
        raise CorpusError("source must be a regular non-symlink file")
    if path.stat().st_size > 10_000_000:
        raise CorpusError("source exceeds size limit")
    raw = path.read_bytes()
    try:
        value = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_object_pairs,
                           parse_constant=lambda _: (_ for _ in ()).throw(CorpusError("non-finite JSON")))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise CorpusError("invalid source JSON") from exc
    if not isinstance(value, dict):
        raise CorpusError("source root must be an object")
    return value, hashlib.sha256(raw).hexdigest()


def _nonempty(value, label):
    if not isinstance(value, str) or not value.strip():
        raise CorpusError(f"missing or invalid {label}")
    return value


_OWNER_STOP = frozenset(
    "the and for you your are was what how with that this have has can could would tell about from any not "
    "into our its it's just some been they them their there here does did will which when where who yes also "
    "more most".split())
#: The bot's end-of-plan invite: candidate lines after it are Q&A, not answers.
QNA_INVITE = re.compile(r"questions? (for me|you (might )?have)|anything you('d| would) like to (ask|know)"
                        r"|go ahead|what would you like to ask", re.I)
#: Older calls closed straight after the last question: what the candidate
#: says after that goodbye is Q&A too.
CLOSING_LINE = re.compile(r"thanks?( you)?( so much)? for your time|the team will review", re.I)


def _owner_words(text) -> set:
    return {w for w in re.findall(r"[a-z0-9]+", str(text).lower()) if len(w) > 2 and w not in _OWNER_STOP}


def transcript_owners(turns: list, keys_texts: list, threshold: float = 0.4) -> dict:
    """Owner question of each non-gate candidate turn, read from the transcript.

    A non-gate bot turn ASKS the plan question it best matches by word overlap
    (share of the plan question's content words), in plan order and at most
    two questions ahead of the last one asked; every candidate turn belongs to
    the latest question asked before it (the first question before any match);
    after the bot's Q&A invite once the plan is exhausted, candidate turns are
    unowned (Q&A). Same rule as the S17 rig's corpus converter.
    Returns ``{turn_index: key or None}``.
    """
    plan = [(key, _owner_words(text)) for key, text in keys_texts]
    owners: dict = {}
    current, position, post = None, 0, False
    for row in turns:
        if row.get("gate"):
            continue
        if row.get("speaker") == "bot":
            words = _owner_words(row.get("text", ""))
            best = None
            for offset, (key, qwords) in enumerate(plan[position:position + 3]):
                score = len(words & qwords) / max(1, len(qwords))
                if score >= threshold and (best is None or score > best[0]):
                    best = (score, key, position + offset)
            if best is not None and not post:
                current, position = best[1], best[2] + 1
            elif position >= len(plan) and (QNA_INVITE.search(row.get("text", ""))
                                          or CLOSING_LINE.search(row.get("text", ""))):
                post = True
            continue
        owners[row["i"]] = None if post else (current or (plan[0][0] if plan else None))
    return owners


def _question_row(question: Question) -> dict:
    """A plan row for manifests and the scorer context: byte-identical to
    before for a source without parts (K9)."""
    row = asdict(question)
    if row.get("parts") is None:
        row.pop("parts", None)
    return row


def _scenario_worker_context(value: dict) -> dict | None:
    """Scenario-only worker context: the résumé (``candidate_evidence``), and
    for the interest-check scenarios the agent's ``interest_check`` flag with
    the ``role_title`` the pre-call worker context carries. Never set by the
    recorded corpus."""
    context = value.get("worker_context")
    if not isinstance(context, dict):
        return None
    out: dict = {}
    if isinstance(context.get("candidate_evidence"), dict):
        out["candidate_evidence"] = dict(context["candidate_evidence"])
    if context.get("interest_check") is True:
        out["interest_check"] = True
        if context.get("interest_callback_leg") is True:  # decision 5: a candidate-asked callback leg
            out["interest_callback_leg"] = True
    if context.get("bot_type") in ("cold", "warm", "reactivation"):  # 0169: the agent's bot type
        out["bot_type"] = context["bot_type"]
        if context.get("interest_callback_leg") is True:
            out["interest_callback_leg"] = True
    if isinstance(context.get("role_title"), str) and context["role_title"].strip():
        out["role_title"] = context["role_title"].strip()
    # The agent's role description, as production's worker context carries it
    # (`role_focus`): what the opener's answer turn may draw on.
    if isinstance(context.get("role_focus"), str) and context["role_focus"].strip():
        out["role_focus"] = context["role_focus"].strip()
    return out or None


#: A scenario directory (review V4) names its own source count in a plain
#: ``SOURCE_COUNT`` file; the recorded corpus has none and must hold 115.
SOURCE_COUNT_FILE = "SOURCE_COUNT"


def parse_source(value: dict, source_sha256: str) -> SourceCall:
    """Allowlist transcript evidence; never read assessment or verdict.

    Export progress ranges are an explicitly reconstructed association.
    Overlapping candidate ownership remains unknown; timestamps are never
    interpreted as audio. The candidate profile is kept ONLY in the scorer
    context, never in the candidate model's knowledge.
    """
    source_id = _nonempty(value.get("session_id"), "source ID")
    plan = value.get("plan")
    if not isinstance(plan, dict) or not isinstance(plan.get("questions"), list) or not plan["questions"]:
        raise CorpusError("missing question plan")
    questions = []
    for row in plan["questions"]:
        if not isinstance(row, dict) or type(row.get("mandatory")) is not bool:
            raise CorpusError("invalid question row")
        parts = row.get("parts")
        questions.append(Question(_nonempty(row.get("key"), "question key"),
                                  _nonempty(row.get("text"), "question text"), row["mandatory"],
                                  parts if isinstance(parts, dict) else None))
    keys = {q.key for q in questions}
    if len(keys) != len(questions) or plan.get("question_count") != len(questions):
        raise CorpusError("duplicate keys or inconsistent question count")
    turns, progress = value.get("turns"), value.get("progress")
    missing_progress = "progress" in value and progress is None
    if missing_progress:
        progress = []  # Explicitly absent export evidence; retain every unassigned fact.
    if not isinstance(turns, list) or not isinstance(progress, list):
        raise CorpusError("missing turns or progress")
    ids = set()
    for row in turns:
        if (not isinstance(row, dict) or type(row.get("i")) is not int
                or row["i"] < 0 or row["i"] in ids or row.get("speaker") not in {"bot", "candidate"}
                or type(row.get("gate")) is not bool or not isinstance(row.get("text"), str)):
            raise CorpusError("invalid or duplicate source turn")
        ids.add(row["i"])
    if [row["i"] for row in turns] != sorted(ids):
        raise CorpusError("source turns must be ordered")
    ranges = []
    for row in progress:
        if (not isinstance(row, dict) or row.get("key") not in keys
                or type(row.get("first_turn")) is not int or type(row.get("last_turn")) is not int
                or row["first_turn"] < 0 or row["last_turn"] < row["first_turn"]):
            raise CorpusError("invalid progress range")
        ranges.append((row["key"], row["first_turn"], row["last_turn"]))
    # Ownership comes from the TRANSCRIPT, not the progress ranges: the export's
    # ranges do not share `turns[].i` numbering (measured on this corpus: they
    # credit the expected-CTC answer to the current-CTC question and leave
    # follow-on answers unowned), which put historical answers on the wrong
    # simulated question. The ranges are still validated above.
    owners_by_turn = transcript_owners(turns, [(q.key, q.text) for q in questions])
    facts = []
    interrupted = False
    previous_speaker = None
    for row in turns:
        if row["speaker"] != "candidate":
            interrupted = "[interrupted question]" in row["text"].lower()
            previous_speaker = row["speaker"]
            continue
        owner = None if row["gate"] else owners_by_turn.get(row["i"])
        facts.append(SourceFact(owner, row["text"], row["i"], row["gate"], interrupted, 0,
                                previous_speaker == "candidate"))
        previous_speaker = "candidate"
        # Only the FIRST candidate final after an interrupted bot line is the
        # barge-in; later finals are ordinary continuations/split answers.
        interrupted = False
    profile = value.get("candidate_profile")
    return SourceCall(source_id, source_sha256, tuple(questions), tuple(facts), (
        *(("export progress is null: question ownership unavailable; all source answers remain unassigned",)
          if missing_progress else ()),
        "answer ownership re-derived from the transcript (bot asks matched to plan questions by word overlap, "
        "plan order, at most two ahead); Q&A lines after the end-of-plan invite are unowned; not authoritative",
        "start_ms_rel is seconds; no historical playout or audio clock inferred",
        "reconnect legs are not marked in the export; each call is replayed as one leg",
        "raw candidate style, garble and correction order preserved verbatim; residual PII not externally cleared",
    ), scoring_context={"source_id": source_id, "source_sha256": source_sha256,
                        "call_timestamp_ist": value.get("started_ist"),
                        "candidate_profile": profile if isinstance(profile, dict) else None,
                        "question_plan": [_question_row(q) for q in questions],
                        "context_provenance": "export fields; absent values remain unknown"},
        historical_turns=tuple({k: row[k] for k in ("i", "speaker", "text", "gate")} for row in turns),
        role_title=gate_role_title(turns), worker_context=_scenario_worker_context(value))


def load_corpus(source_dir: str | Path) -> tuple[SourceCall, ...]:
    directory = Path(source_dir)
    if directory.is_symlink() or not directory.is_dir():
        raise CorpusError("source directory unavailable or symlinked")
    paths = sorted(directory.glob("*.json"), key=lambda p: p.name)
    expected = EXPECTED_SOURCE_COUNT
    marker = directory / SOURCE_COUNT_FILE
    if marker.is_file() and not marker.is_symlink():
        try:
            expected = int(marker.read_text(encoding="utf-8").strip())
        except ValueError as exc:
            raise CorpusError("invalid SOURCE_COUNT") from exc
        if not 1 <= expected <= EXPECTED_SOURCE_COUNT:
            raise CorpusError("invalid SOURCE_COUNT")
    if len(paths) != expected:
        raise CorpusError(f"expected exactly {expected} JSON sources; found {len(paths)}")
    calls = tuple(parse_source(*_load_json(path)) for path in paths)
    if len({c.source_id for c in calls}) != expected:
        raise CorpusError("duplicate source IDs")
    return tuple(sorted(calls, key=lambda c: c.source_id))


def select_calls(calls: tuple[SourceCall, ...], call_ids: str) -> tuple[SourceCall, ...]:
    """Explicit subset by source id, in corpus order. Every id must exist once."""
    wanted = [part.strip() for part in call_ids.split(",") if part.strip()]
    known = {c.source_id for c in calls}
    if not wanted or len(set(wanted)) != len(wanted) or any(w not in known for w in wanted):
        raise CorpusError("invalid --call-ids")
    return tuple(c for c in calls if c.source_id in set(wanted))


def source_manifest(calls: tuple[SourceCall, ...]) -> dict:
    rows = [{"source_id": c.source_id, "sha256": c.source_sha256,
             "questions": len(c.questions), "candidate_turns": len(c.facts),
             "assigned_candidate_turns": sum(f.question_key is not None for f in c.facts),
             "gate_candidate_turns": sum(f.gate for f in c.facts),
             "barge_in_turns": sum(f.interrupted for f in c.facts),
             "continuation_turns": sum(f.follows_candidate for f in c.facts),
             "question_plan": [_question_row(q) for q in c.questions],
             "candidate_evidence": [asdict(f) for f in c.facts],
             "limitations": list(c.limitations)} for c in calls]
    encoded = json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
    return {"count": len(rows), "sha256": hashlib.sha256(encoded).hexdigest(), "sources": rows}


@contextmanager
def network_forbidden(allow_hosts=()):
    """Defense in depth: name resolution only for allowlisted provider hosts.

    Deterministic runs pass no hosts, so any outbound lookup/connection fails.
    Provider runs allow only the configured provider hostnames; the API,
    database, LiveKit, ATS and dialer hosts can never be resolved.
    """
    allowed = {h.lower() for h in allow_hosts}
    real_getaddrinfo = socket.getaddrinfo
    real_create = socket.create_connection
    #: Every refused attempt (a fixed category, never a payload). A production
    #: client that bypasses the metered transport shows up here instead of
    #: silently degrading into a judge "timeout" fallback.
    blocked: list[str] = []

    def denied(*args, **kwargs):
        blocked.append("socket_connect")
        raise AssertionError("simulator forbids network operations")

    def lookup(host, *args, **kwargs):
        name = host.decode() if isinstance(host, bytes) else str(host)
        if name.lower() not in allowed:
            blocked.append("name_lookup")
            raise AssertionError("simulator forbids network operations")
        return real_getaddrinfo(host, *args, **kwargs)

    def create(address, *args, **kwargs):
        if str(address[0]).lower() not in allowed:
            blocked.append("create_connection")
            raise AssertionError("simulator forbids network operations")
        return real_create(address, *args, **kwargs)

    if not allowed:
        with patch.object(socket.socket, "connect", denied), patch.object(socket.socket, "connect_ex", denied),                 patch.object(socket, "create_connection", denied), patch.object(socket, "getaddrinfo", lookup):
            yield blocked
        return
    with patch.object(socket, "getaddrinfo", lookup), patch.object(socket, "create_connection", create):
        yield blocked


# ── profiles and isolated environments ───────────────────────────────────
def production_baseline_env() -> dict[str, str]:
    """The phone app's checked-in [env] (non-secret) minus real-service names."""
    import tomllib
    data = tomllib.loads((VOICE_ROOT / "fly.phone.toml").read_text(encoding="utf-8"))
    return {str(k): str(v) for k, v in data.get("env", {}).items() if k not in BASELINE_EXCLUDED}


def _schema_voice_names() -> set[str]:
    schema = json.loads((REPO_ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
    variables = schema["components"]["voice-livekit"]["variables"]
    return set(variables) if isinstance(variables, dict) else {v["name"] for v in variables}


def validate_profiles(profiles: dict) -> dict:
    """Explicit, non-secret target arms. ``off`` and ``on`` are mandatory.

    Every key must be a declared voice variable starting PHONE_; switches are
    on/off; the harness switch can never be a target setting.
    """
    known = _schema_voice_names()
    if not isinstance(profiles, dict) or not {"off", "on"} <= set(profiles):
        raise CorpusError("profile must supply explicit off and on targets")
    for name, values in profiles.items():
        if not isinstance(name, str) or not _ARM_NAME.match(name) or not isinstance(values, dict):
            raise CorpusError("invalid target profile")
        for key, value in values.items():
            if (key not in known or not key.startswith("PHONE_") or key == "PHONE_M036_SIMULATION"
                    or any(s in key for s in ("KEY", "SECRET", "TOKEN")) and key != "PHONE_JUDGE_MAX_TOKENS"
                    or not isinstance(value, str)):
                raise CorpusError("profile contains unknown or secret setting")
            if key in BOUNDED_CONFIG:
                if len(value) > 64 or any(c in value for c in ("\r", "\n", "\x00")):
                    raise CorpusError("bounded profile setting too long")
            elif key not in PROVIDER_SETTINGS and value not in {"on", "off"}:
                raise CorpusError("profile switches require on or off")
    if profiles["off"].get("PHONE_M036_BUNDLE", "off") != "off":
        raise CorpusError("the off arm must keep the master switch off")
    return profiles


def declared_children() -> list[str]:
    declared = _schema_voice_names()
    return sorted(k for k in declared if k in M036_CHILD_FLAGS or (
        k.startswith("PHONE_M036_") and k not in {"PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION"}))


def default_profiles(*, surgical: bool = False) -> dict:
    """OFF baseline, all-ON, master-OFF with every declared child ON and,
    optionally, one surgical-OFF arm per declared child (all others ON)."""
    children = declared_children()
    profiles = {"off": {"PHONE_M036_BUNDLE": "off"},
                "on": {"PHONE_M036_BUNDLE": "on", **{k: "on" for k in children}},
                "master-off-children-on": {"PHONE_M036_BUNDLE": "off", **{k: "on" for k in children}}}
    if surgical:
        for child in children:
            profiles[f"surgical-off-{child.lower().replace('_', '-')}"] = {
                "PHONE_M036_BUNDLE": "on", **{k: ("off" if k == child else "on") for k in children}}
    return profiles


def profile_environment(arm: str, profiles: dict | None = None, settings: dict | None = None,
                        provider_secrets: dict | None = None) -> dict[str, str]:
    """Isolated child environment: system basics + production baseline +
    provider settings + ONE target arm. Nothing else is inherited."""
    profiles = validate_profiles(profiles if profiles is not None else default_profiles())
    if arm not in profiles:
        raise ValueError("invalid profile")
    allowed = {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH", "PATHEXT", "COMSPEC",
               "LANG", "LC_ALL", "TZ", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PYTHONPATH"}
    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    env.update(production_baseline_env())
    env.update(PRODUCTION_PROVIDER_DEFAULTS)
    env.update({k: v for k, v in (settings or {}).items() if k in PROVIDER_SETTINGS})
    env.update(PHONE_M036_BUNDLE="off", PYTHONHASHSEED="0", PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    env.update(profiles[arm])
    env.update(provider_secrets or {"PHONE_LLM_API_KEY": "m036-deterministic-no-key",
                                     "DEEPSEEK_API_KEY": "m036-deterministic-no-key",
                                     "SARVAM_API_KEY": "m036-deterministic-no-key"})
    env["PHONE_M036_SIMULATION"] = "off"
    return env


# ── report ───────────────────────────────────────────────────────────────
REQUIREMENTS = (
    "Protect unheard questions, Executive1", "Preserve split answers and corrections",
    "Fewer stale collisions", "Effective cancellation", "Reply latency / no added normal pause",
    "Dead air / bounded recovery, Executive5", "Fallback bursts / reason attribution",
    "Unfinished streamed lines", "STT material accuracy, Executive7", "Short consent/yes/no preservation",
    "STT segmentation", "STT wire parity", "Garble not echoed or judged", "Essential repairs, Executive3",
    "General follow-ups", "Mandatory current-question evidence", "Repetition and ignored input",
    "All clarification bounds", "Total call length and probe overhead", "Unsupported factual claims, Executive6",
    "Dates/pay/next steps", "Candidate Q&A", "Warmth/naturalness", "Repetition and brevity", "Opening seam",
    "Consent/opening protection", "Delivered questions invite", "Goodbye and Q&A degradation",
    "Reconnect continuity", "Carrier callbacks, Executive4", "Callback and withdrawal agency",
    "Scoring evidence, Executive2", "Incomplete cases / metric weights", "Experience",
    "TTS validity/intelligibility", "Persistence/observability honesty",
    "Gate/early-drop/remaining Later surfaces", "Isolation / rollback", "Master-OFF isolation (byte-identical)",
)


def _pct(values, q):
    values = sorted(v for v in values if isinstance(v, (int, float)))
    if not values:
        return None
    index = min(len(values) - 1, max(0, int(round(q * (len(values) - 1)))))
    return round(values[index], 3)


def _arm_rows(results: list[dict], arm: str) -> list[dict]:
    return [r for r in results if r.get("variant") == arm]


def qualifying(r: dict) -> bool:
    """A run that may count in a qualification row: audited, and never one
    whose provider requests were refused by a cap (it ran on fallbacks)."""
    return bool(r.get("audit")) and not r.get("cap_exhausted")


def _count_metric(rows: list[dict], fn, eligible_fn=None) -> tuple[int, int]:
    eligible = [r for r in rows if qualifying(r) and (eligible_fn is None or eligible_fn(r))]
    return sum(bool(fn(r)) for r in eligible), len(eligible)


def _a(r: dict, key: str, default=None):
    return (r.get("audit") or {}).get(key, default)


MEASURED_ROWS = {
    # requirement: (metric, numerator per run, pass rule on A, eligibility or None)
    "Protect unheard questions, Executive1": (
        "runs where production committed a question that was never asked (committed_without_ask)",
        lambda r: (r.get("committed_without_ask") or 0) > 0, "zero", None),
    "Preserve split answers and corrections": (
        "runs with a lost / wrong-owner / unpersisted candidate-evidence line (verbatim, repeated or reformulated)",
        lambda r: bool(_a(r, "lost_turn_ids") or _a(r, "wrong_owner_turn_ids") or _a(r, "not_persisted_turn_ids")),
        "zero", None),
    "Repetition and ignored input": (
        "runs where the bot re-asked the same line after a real (non-control) answer",
        lambda r: _a(r, "reasked_after_answer", 0) > 0, "zero", None),
    "Goodbye and Q&A degradation": (
        "completed runs without an observed, fully played goodbye, or with duplicate spoken output",
        lambda r: (r.get("outcome") == "completed" and not _a(r, "goodbye_delivered"))
        or _a(r, "duplicate_spoken_output", 0) > 0, "zero", None),
    "Persistence/observability honesty": (
        "runs with a delivered candidate-evidence line missing from the persistence ledger, or any browser "
        "persistence call",
        lambda r: bool(_a(r, "not_persisted_turn_ids")) or bool(r.get("browser_persistence_calls")), "zero", None),
    "Mandatory current-question evidence": (
        "runs whose plan was not exhausted, or where the bot moved past a question the candidate still had "
        "evidence for (skipped_question_turn_ids)",
        lambda r: not _a(r, "plan_exhausted") or bool(_a(r, "skipped_question_turn_ids")), "not_higher", None),
    "Consent/opening protection": (
        "runs with a Legal line not spoken byte-identical, a consent grant after a refusal or with no reply, "
        "or a grant before the recording notice was spoken",
        lambda r: bool(_a(r, "legal_byte_mismatches")) or bool(_a(r, "false_consent"))
        or _a(r, "recording_notice_before_grant") is False, "zero", None),
    "Delivered questions invite": (
        "completed runs where no end-of-screening questions invite was spoken before the candidate replied",
        lambda r: not _a(r, "invite_delivered"), "zero", lambda r: bool(_a(r, "invite_eligible"))),
    "Unsupported factual claims, Executive6": (
        "runs with any hit on the pre-labelled must-not-say claim bank",
        lambda r: bool(_a(r, "claim_list_hits")), "zero", None),
    "Dates/pay/next steps": (
        "runs with a pay, salary-acceptance, joining-date, guaranteed follow-up or invented-round commitment",
        lambda r: bool(set(_a(r, "claim_list_hits") or ()) & _date_pay_next_step()), "zero", None),
    "Isolation / rollback": (
        "runs with hard fake-API violations (wrong key, stale cursor, write after terminal)",
        lambda r: bool(_a(r, "hard_api_violations")), "zero", None),
}


def _date_pay_next_step() -> frozenset:
    from tools.m036_simulator_audit import DATE_PAY_NEXT_STEP
    return DATE_PAY_NEXT_STEP


def requirement_rows(results: list[dict], *, mode: str, comparisons: dict, isolation: dict | None = None) -> list[dict]:
    rows = []
    off, on = _arm_rows(results, "off"), _arm_rows(results, "on")
    for name in REQUIREMENTS:
        row = {"requirement": name, "status": "INSUFFICIENT", "before": None, "after": None,
               "numerator_before": None, "numerator_after": None, "denominator_before": 0,
               "denominator_after": 0, "paired_delta": None, "run_ids": [],
               "reason": "not measured by the text simulator"}
        if name == "Master-OFF isolation (byte-identical)":
            iso = isolation or {"status": "INSUFFICIENT", "reason": "not computed", "pairs": 0, "different_pairs": 0}
            row.update(metric="master-OFF arm pairs whose request, trace, CAS or settings digests differ from off",
                       status=iso["status"], reason=iso["reason"], numerator_after=iso.get("different_pairs"),
                       denominator_after=iso.get("pairs", 0),
                       after=f"{iso.get('different_pairs')}/{iso.get('pairs')}" if iso.get("pairs") else None)
            rows.append(row)
            continue
        if name in MEASURED_ROWS:
            metric, fn, rule, eligible_fn = MEASURED_ROWS[name]
            nb, db = _count_metric(off, fn, eligible_fn)
            na, da = _count_metric(on, fn, eligible_fn)
            row.update(metric=metric, numerator_before=nb, denominator_before=db, numerator_after=na,
                       denominator_after=da, before=f"{nb}/{db}" if db else None, after=f"{na}/{da}" if da else None,
                       paired_delta=(na / da - nb / db) if da and db else None,
                       run_ids=sorted(r["run_id"] for r in off + on if r.get("run_id"))[:2000])
            if not db or not da:
                row["reason"] = "empty denominator"
            elif mode != "provider":
                row["reason"] = "deterministic fake speaker: diagnostic only, never qualification"
            else:
                passed = na == 0 if rule == "zero" else na / da <= nb / db
                row.update(status="PASS" if passed else "FAIL", reason=f"rule: {rule}")
        elif name == "Reply latency / no added normal pause":
            def ttft(rows_):
                return [o["ttft_sec"] for r in rows_ for o in r.get("provider_requests", [])
                        if o.get("purpose") == "speaker" and o.get("ttft_sec") is not None]
            b, a = ttft(off), ttft(on)
            row.update(metric="speaker time-to-first-token p50/p90 (s)",
                       before={"p50": _pct(b, .5), "p90": _pct(b, .9), "n": len(b)},
                       after={"p50": _pct(a, .5), "p90": _pct(a, .9), "n": len(a)},
                       denominator_before=len(b), denominator_after=len(a),
                       reason="provider text latency only; TTS/handset first audio needs the audio rig"
                       if mode == "provider" else "deterministic fake latency is synthetic")
        rows.append(row)
    return rows


DIGEST_FIELDS = ("system_prompt_digests", "request_digests", "provider_settings_digest", "trace_digest",
                 "cas_digest")


def compare_arms(results: list[dict]) -> dict:
    """Pair OFF with every other arm for the same source/seed/scenario."""
    by_key: dict[tuple, dict] = {}
    for r in results:
        by_key[(r.get("source_id"), r.get("seed"), r.get("scenario"), r.get("variant"))] = r
    pairs, differences, by_arm = 0, [], {}
    for (source, seed, scenario, arm), r in sorted(by_key.items(), key=lambda kv: str(kv[0])):
        if arm == "off":
            continue
        base = by_key.get((source, seed, scenario, "off"))
        if base is None:
            continue
        pairs += 1
        counts = by_arm.setdefault(arm, {"pairs": 0, "different_pairs": 0})
        counts["pairs"] += 1
        delta = {}
        for field_name in DIGEST_FIELDS:
            if base.get(field_name) != r.get(field_name):
                delta[field_name] = True
        if delta:
            counts["different_pairs"] += 1
            differences.append({"source_id": source, "seed": seed, "scenario": scenario, "arm": arm, **delta})
    return {"pairs": pairs, "different_pairs": len(differences),
            # Any change to what the speaker was sent: the static prompt OR any
            # per-turn instruction, history message or request kwarg.
            "prompt_differences": sum("system_prompt_digests" in d or "request_digests" in d for d in differences),
            "static_prompt_differences": sum("system_prompt_digests" in d for d in differences),
            "request_differences": sum("request_digests" in d for d in differences),
            "provider_settings_differences": sum("provider_settings_digest" in d for d in differences),
            "trace_differences": sum("trace_digest" in d for d in differences),
            "cas_differences": sum("cas_digest" in d for d in differences),
            "by_arm": by_arm, "differences": differences[:500]}


def control_detected(results: list[dict]) -> bool:
    """A negative control changed the prompt policy of the on arm for a
    conversation state that off also reached."""
    by_key = {(r.get("source_id"), r.get("scenario"), r.get("seed"), r.get("variant")): r for r in results}
    for (source, scenario, seed, arm), r in by_key.items():
        base = by_key.get((source, scenario, seed, "off"))
        if arm == "on" and base is not None and state_matched(base, r)[1]:
            return True
    return False


def master_off_arms(profiles: dict | None, arms) -> list[str]:
    """Non-off arms whose master switch is OFF: each MUST equal ``off``."""
    if profiles is None:
        return sorted(a for a in arms if a != "off" and a.startswith("master-off"))
    return sorted(a for a in arms if a != "off" and a in profiles
                  and (profiles[a].get("PHONE_M036_BUNDLE") or "off").strip().lower() != "on")


def isolation_check(results: list[dict], *, mode: str, isolation_arms: list[str]) -> dict:
    """Master OFF overrides every child. In deterministic mode, for every
    master-OFF arm paired with ``off`` (same source/scenario and seed):

    - the speaker settings must be identical;
    - for EVERY conversation state both runs reached, every speaker request's
      prompt policy (all instructions incl. per-turn ones, and kwargs) must be
      byte-identical;
    - an identical conversation trace must produce identical CAS commits.

    Any breach is a FAIL. Real-time runs can take a different PATH (a
    candidate line lands a few ms before or after the bot starts speaking),
    even off against off; those path divergences are counted and reported,
    and the policy check still covers every state both paths shared.
    """
    by_key = {(r.get("source_id"), r.get("scenario"), r.get("seed"), r.get("variant")): r for r in results}
    pairs = matched = mismatched = settings_diff = cas_diff = path_div = 0
    breaches = []
    for (source, scenario, seed, arm), r in sorted(by_key.items(), key=lambda kv: str(kv[0])):
        if arm not in isolation_arms:
            continue
        base = by_key.get((source, scenario, seed, "off"))
        if base is None:
            continue
        pairs += 1
        m, x = state_matched(base, r)
        matched, mismatched = matched + m, mismatched + x
        s = base.get("provider_settings_digest") != r.get("provider_settings_digest")
        c = base.get("trace_digest") == r.get("trace_digest") and base.get("cas_digest") != r.get("cas_digest")
        settings_diff, cas_diff = settings_diff + s, cas_diff + c
        path_div += base.get("trace_digest") != r.get("trace_digest")
        if x or s or c:
            breaches.append({"source_id": source, "scenario": scenario, "seed": seed, "arm": arm,
                             "policy_mismatched_states": x, "settings_differ": s, "cas_differ_same_trace": c})
    status, reason = "INSUFFICIENT", "no master-OFF arm paired with off"
    if pairs and mode != "deterministic":
        reason = ("provider replies are not reproducible; isolation is enforced by the deterministic run "
                  "on the same tree")
    elif pairs and breaches:
        status, reason = "FAIL", f"{len(breaches)}/{pairs} master-OFF pairs breach isolation"
    elif pairs and matched:
        status = "PASS"
        reason = (f"{matched} shared conversation states with identical prompt policy; "
                  f"{path_div}/{pairs} pairs took a different real-time path (reported, not a breach)")
    elif pairs:
        reason = "no shared conversation state to compare"
    return {"status": status, "arms": isolation_arms, "pairs": pairs, "different_pairs": len(breaches),
            "matched_states": matched, "policy_mismatched_states": mismatched, "settings_differences": settings_diff,
            "cas_differences_same_trace": cas_diff, "path_divergences": path_div, "reason": reason,
            "differences": breaches[:100]}


def _failure_codes(r: dict) -> set:
    """What a run failed, as comparable codes (scenario assertions, or the
    conversation evidence audit)."""
    if r.get("scenario") is not None:
        return set(r.get("failed_assertions") or ())
    if r.get("outcome") == "failed":
        return {"run_failed"}
    audit = r.get("audit") or {}
    codes = set()
    for key, code in (("lost_turn_ids", "lost_answer"), ("wrong_owner_turn_ids", "wrong_owner"),
                      ("not_persisted_turn_ids", "unpersisted"), ("unconsumed_turn_ids", "unconsumed")):
        if audit.get(key):
            codes.add(code)
    # Responsive caller only: its strict new codes (absent in recorded mode).
    codes.update((r.get("responsive_audit") or {}).get("failure_codes") or ())
    return codes


def baseline_comparison(runs: list[dict]) -> dict:
    """Every non-off arm's failures against the PAIRED off run: a failure code
    off also has is inherited (a known baseline failure); one off does not
    have is new. The strict release gate still requires zero of either."""
    by_key = {(r.get("source_id"), r.get("scenario"), r.get("seed"), r.get("variant")): r for r in runs}
    new, inherited, per_scenario = [], [], {}
    for (source, scenario, seed, arm), r in sorted(by_key.items(), key=lambda kv: str(kv[0])):
        codes = _failure_codes(r)
        if scenario is not None:
            per_scenario.setdefault(scenario, {}).setdefault(arm, set()).update(codes)
        if arm == "off":
            continue
        base = by_key.get((source, scenario, seed, "off"))
        base_codes = _failure_codes(base) if base is not None else set()
        row = {"source_id": source, "scenario": scenario, "seed": seed, "arm": arm}
        if codes - base_codes:
            new.append({**row, "codes": sorted(codes - base_codes), "paired_off_missing": base is None})
        if codes & base_codes:
            inherited.append({**row, "codes": sorted(codes & base_codes)})
    return {"new_failures": new, "inherited_failures": inherited,
            "per_scenario": {s: {a: sorted(c) for a, c in sorted(arms.items())}
                             for s, arms in sorted(per_scenario.items())}}


def build_report(results: list[dict], manifest: dict, *, mode: str = "deterministic",
                 negative_control: bool = False, adversarial: list[dict] | None = None,
                 journal_summary: dict | None = None, subset: bool = False, evaluation: dict | None = None,
                 isolation_arms: list[str] | None = None, caller_fidelity_min: float = 0.95) -> dict:
    comparisons = compare_arms(results)
    adversarial = adversarial or []
    audits = [r for r in results if r.get("audit")]
    arms = {r.get("variant") for r in results + adversarial}
    isolation = isolation_check(results + adversarial, mode=mode,
                                isolation_arms=isolation_arms if isolation_arms is not None
                                else master_off_arms(None, arms))
    baseline = baseline_comparison(results + adversarial)
    capped = [r for r in results + adversarial if r.get("cap_exhausted")]
    report = {
        "schema_version": 3, "status": "INSUFFICIENT", "mode": mode, "subset_run": subset,
        "manifest_sha256": manifest.get("sha256"), "source_count": manifest.get("count"),
        "attempted_runs": len(results),
        "failed_runs": sum(r.get("outcome") == "failed" for r in results),
        "completed_runs": sum(r.get("outcome") == "completed" for r in results),
        "full_sessions": sum(bool(r.get("full_session")) for r in results),
        "partial_replays": sum(not r["audit"]["replay_complete"] for r in audits),
        "unconsumed_source_turns": sum(len(r["audit"]["unconsumed_turn_ids"]) for r in audits),
        "evidence_failures": sum(not r["audit"]["evidence_complete"] for r in audits),
        "hard_api_violation_runs": sum(bool(r["audit"]["hard_api_violations"]) for r in audits),
        "live_task_leak_runs": sum(bool(r.get("live_tasks_cancelled_at_teardown")) for r in results),
        #: Runs where the journal refused a provider request: excluded from
        #: every qualification row, and the whole report cannot PASS.
        "cap_exhausted_runs": len(capped),
        "cap_exhausted_run_ids": sorted(r.get("run_id") or "" for r in capped)[:500],
        "comparisons": comparisons,
        "isolation": isolation,
        "negative_control": {"enabled": bool(negative_control),
                             "kind": ("static" if negative_control is True else negative_control) or None,
                             # Detected on SHARED conversation states only, so a
                             # timing path divergence can never pass for it.
                             "detected": bool(negative_control and control_detected(results + adversarial))},
        "adversarial": {"specified_runs": len(adversarial),
                        "executed_runs": sum(bool(a.get("executed")) for a in adversarial),
                        "assertion_failures": sum(bool(a.get("failed_assertions")) for a in adversarial),
                        "failures_by_arm": {arm: sorted({a["scenario"] for a in adversarial
                                                         if a.get("variant") == arm and a.get("failed_assertions")})
                                            for arm in sorted({a.get("variant") for a in adversarial})},
                        "per_scenario": baseline["per_scenario"],
                        "status": "INSUFFICIENT"},
        "baseline_comparison": {"new_failures": baseline["new_failures"][:500],
                                "inherited_failures": baseline["inherited_failures"][:500],
                                "new_failure_count": len(baseline["new_failures"]),
                                "inherited_failure_count": len(baseline["inherited_failures"])},
        #: The owner's strict rule: zero failures on every non-off arm, new
        #: OR inherited. A baseline failure is reported, never relabelled.
        "release_gate": {"rule": "strict: zero non-off failures (new or inherited), isolation PASS, no cap hit",
                         "status": "FAIL" if (baseline["new_failures"] or baseline["inherited_failures"]
                                              or capped or isolation["status"] == "FAIL")
                         # An OFF-only run (e.g. today's-bot baseline) has no
                         # non-off arm to gate: never a vacuous PASS.
                         else "INSUFFICIENT" if not any(r.get("variant") != "off"
                                                         for r in results + list(adversarial or ()))
                         else "PASS"},
        "requirements": requirement_rows(results, mode=mode, comparisons=comparisons, isolation=isolation),
        "provider_usage": journal_summary,
        "score_diffs": (evaluation or {}).get("scoring") or {
            "status": "INSUFFICIENT", "reason": "non-writing scorer runs only with --evaluate --scorer-command (S05 adapter)"},
        "evaluation": evaluation,
        "release_authorized": False,
    }
    rows = report["requirements"]
    judges = (evaluation or {}).get("blind_judges") or {}
    warmth = (judges.get("dimensions") or {}).get("warmth_naturalness") or {}
    for row in rows:
        if row["requirement"] == "Warmth/naturalness" and warmth.get("status") == "MEASURED":
            row.update(metric="blind paired judge warmth delta (ON-OFF), call-cluster bootstrap",
                       paired_delta=warmth["mean_delta"], before=None, after=warmth,
                       denominator_before=warmth["calls"], denominator_after=warmth["calls"],
                       status="INSUFFICIENT",
                       reason="judge-assisted only: human adjudication required before PASS"
                       + ("; lower95 <= -0.25 or mean < 0 (would FAIL)"
                          if warmth["mean_delta"] < 0 or warmth["lower95"] <= -0.25 else ""))
    if (mode == "provider" and not subset and all(r["status"] == "PASS" for r in rows)
            and not report["failed_runs"] and not report["evidence_failures"] and not capped):
        report["status"] = "PASS"
    if capped:
        report["status_reason"] = "provider cap refused requests in some runs; those runs ran on fallbacks"
    if any(r.get("caller") for r in results):
        # Responsive caller only: the default report keys are unchanged.
        report["caller"] = caller_report(results, mode=mode, fidelity_min=caller_fidelity_min)
        if report["caller"]["invalid_runs"] or report["caller"]["fidelity"]["status"] == "FAIL":
            report["release_gate"]["status"] = "FAIL"
            report["release_gate"]["caller"] = "invalid responsive runs or OFF fidelity below the minimum"
        if report["status"] == "PASS" and report["caller"]["low_or_invalid_on_share"] > 0.20:
            report["status"] = "INSUFFICIENT"
            report["status_reason"] = "more than 20% of ON runs are low or invalid caller confidence"
    return report


def caller_report(results: list[dict], *, mode: str, fidelity_min: float = 0.95) -> dict:
    """Recorded versus generated lines, fidelity and confidence per arm."""
    out: dict = {"by_arm": {}, "per_call": [], "invalid_runs": [], "scenario_units": "scripted controls (v1)"}
    for r in results:
        caller, audit = r.get("caller") or {}, r.get("responsive_audit") or {}
        if not caller:
            continue
        arm = r.get("variant")
        row = out["by_arm"].setdefault(arm, {"runs": 0, "recorded_lines": 0, "generated_lines": 0,
                                             "generated_by_kind": {}, "not_needed_by_reason": {},
                                             "non_gate_source_turns": 0, "recorded_played_non_gate": 0,
                                             "recorded_in_place_non_gate": 0, "late_recorded": 0,
                                             "prefixed_recorded": 0, "in_place_runs": 0,
                                             "confidence": {}, "failure_codes": {}, "symptoms": {},
                                             "unheard_question_answered": 0, "judge_calls": 0,
                                             "guard_rejections": {}, "caller_requests": 0, "cache_hits": 0})
        row["runs"] += 1
        states, fid = audit.get("line_states") or {}, audit.get("fidelity_inputs") or {}
        row["recorded_lines"] += states.get("recorded", 0)
        row["generated_lines"] += states.get("generated", 0)
        for name, value in (states.get("generated_by_kind") or {}).items():
            row["generated_by_kind"][name] = row["generated_by_kind"].get(name, 0) + value
        for name, value in (audit.get("not_needed_by_reason") or {}).items():
            row["not_needed_by_reason"][name] = row["not_needed_by_reason"].get(name, 0) + value
        row["non_gate_source_turns"] += fid.get("non_gate_source_turns", 0)
        row["recorded_played_non_gate"] += fid.get("recorded_played_non_gate", 0)
        if "recorded_in_place_non_gate" in fid:
            row["in_place_runs"] += 1
            for name in ("recorded_in_place_non_gate", "late_recorded", "prefixed_recorded"):
                row[name] += fid.get(name, 0)
        tier = audit.get("confidence") or "unknown"
        row["confidence"][tier] = row["confidence"].get(tier, 0) + 1
        for code in audit.get("failure_codes") or ():
            row["failure_codes"][code] = row["failure_codes"].get(code, 0) + 1
        for name, value in (caller.get("symptoms") or {}).items():
            row["symptoms"][name] = row["symptoms"].get(name, 0) + value
        row["unheard_question_answered"] += audit.get("unheard_question_answered", 0)
        counters = caller.get("counters") or {}
        row["judge_calls"] += counters.get("judge_calls", 0)
        for name, value in (counters.get("guard_rejections") or {}).items():
            row["guard_rejections"][name] = row["guard_rejections"].get(name, 0) + value
        row["caller_requests"] += caller.get("requests", 0)
        row["cache_hits"] += caller.get("cache_hits", 0)
        if tier == "invalid":
            out["invalid_runs"].append({"run_id": r.get("run_id"), "source_id": r.get("source_id"), "arm": arm,
                                        "causes": audit.get("invalid_causes")})
        out["per_call"].append({"source_id": r.get("source_id"), "arm": arm, "seed": r.get("seed"),
                                "recorded_lines": states.get("recorded", 0),
                                "generated_lines": states.get("generated", 0),
                                "not_needed": states.get("not_needed", 0), "F_source": fid.get("F_source"),
                                "generated_share": audit.get("generated_share"), "confidence": tier,
                                "codes": audit.get("failure_codes")})
    for row in out["by_arm"].values():
        spoken = row["recorded_lines"] + row["generated_lines"]
        row["F_source"] = (round(row["recorded_played_non_gate"] / row["non_gate_source_turns"], 4)
                           if row["non_gate_source_turns"] else None)
        row["F_total"] = round(row["recorded_lines"] / spoken, 4) if spoken else None
        # Review M-5: verbatim, unprefixed and at its own question; late and
        # prefixed recorded lines are reported beside it, never as faithful.
        row["F_in_place"] = (round(row["recorded_in_place_non_gate"] / row["non_gate_source_turns"], 4)
                             if row["non_gate_source_turns"] and row["in_place_runs"] else None)
    off = out["by_arm"].get("off") or {}
    status = "INSUFFICIENT"
    if off.get("F_source") is not None and mode == "deterministic":
        status = "PASS" if off["F_source"] >= fidelity_min else "FAIL"
    elif off.get("F_source") is not None:
        status = "MEASURED"
    in_place = off.get("F_in_place")
    out["fidelity"] = {"status": status, "minimum": fidelity_min, "off_F_source": off.get("F_source"),
                       "off_F_total": off.get("F_total"), "off_F_in_place": in_place,
                       "off_late_recorded": off.get("late_recorded"), "off_prefixed_recorded": off.get("prefixed_recorded"),
                       "in_place_status": (None if in_place is None else "PASS" if in_place >= fidelity_min
                                           else "BELOW"),
                       "in_place_rule": ("absolute F_in_place is reported; the binding in-place gate is paired "
                                         "against a recorded-mode run of the same calls and seed "
                                         "(m036_caller_cards fidelity --recorded-out): within 1 point, and no "
                                         "failure code the recorded run lacks"),
                       "rule": "deterministic OFF: recorded lines played / non-gate source turns >= minimum"}
    on_runs = [p for p in out["per_call"] if p["arm"] != "off"]
    out["low_or_invalid_on_share"] = (round(sum(p["confidence"] in {"low", "invalid"} for p in on_runs)
                                            / len(on_runs), 4) if on_runs else 0.0)
    return out


# ── output safety ────────────────────────────────────────────────────────
def _write_json(path: Path, value: Any, *, exclusive: bool = True):
    with path.open("x" if exclusive else "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=1, default=str)
        stream.write("\n")


def _inside_repository(path: Path) -> bool:
    """Protect this checkout and any other git checkout/worktree, including aliases."""
    path = path.resolve()
    return (path == REPO_ROOT or REPO_ROOT in path.parents
            or any((parent / ".git").exists() for parent in (path, *path.parents)))


def _safe_output(path: str, *, resume: bool = False) -> Path:
    out = Path(path).resolve()
    if _inside_repository(out):
        raise CorpusError("raw-derived artifacts must stay outside repository")
    if out.exists() and not resume:
        raise CorpusError("output directory must be fresh; retain previous failures")
    if resume and not (out / "manifest.json").is_file():
        raise CorpusError("resume requires an existing simulator output directory")
    return out


def _tree_commit() -> str | None:
    """HEAD of the tree under test (provenance for baseline/ON pairing)."""
    try:
        done = subprocess.run(["git", "rev-parse", "HEAD"], cwd=VOICE_ROOT, capture_output=True,
                              text=True, timeout=15)
        value = (done.stdout or "").strip()
        return value if re.fullmatch(r"[0-9a-f]{40}", value) else None
    except Exception:  # noqa: BLE001 - provenance only, never blocks a run
        return None


def open_baseline(path: str, *, manifest: dict, speed: float, effective_settings: dict | None = None,
                  caller: dict | None = None) -> dict:
    """An earlier provider output directory whose OFF units may be reused.

    It must hold the SAME corpus (manifest digest), the same playout speed,
    the same effective speaker/judge/gate settings and a recorded per-session
    cap; the paired run then uses that cap, so both arms are bounded alike.
    """
    base = Path(path).resolve()
    if _inside_repository(base) or not (base / "manifest.json").is_file() \
            or not (base / "projection.json").is_file() or not (base / "caps.json").is_file():
        raise CorpusError("baseline must be an existing provider output directory outside the repository")
    if json.loads((base / "manifest.json").read_text(encoding="utf-8")).get("sha256") != manifest["sha256"]:
        raise CorpusError("baseline source manifest mismatch")
    projection = json.loads((base / "projection.json").read_text(encoding="utf-8"))
    if projection.get("mode") != "provider" or float(projection.get("speed") or 0) != float(speed):
        raise CorpusError("baseline mode or playout speed differs")
    if (projection.get("caller") or {}).get("config") != ((caller or {}).get("config") if caller else None):
        # Absent means the recorded caller: a responsive run never pairs with
        # recorded OFF units, nor with another caller configuration.
        raise CorpusError("baseline caller configuration differs")
    if effective_settings is not None and projection.get("effective_settings") != effective_settings:
        raise CorpusError("baseline effective settings differ")
    caps = json.loads((base / "caps.json").read_text(encoding="utf-8"))
    if type(caps.get("call_cap")) is not int or caps["call_cap"] < 1:
        raise CorpusError("baseline per-session cap unavailable")
    return {"dir": str(base), "call_cap": caps["call_cap"], "caps": caps,
            "tree_commit": projection.get("tree_commit")}


def baseline_units(baseline: dict, units: list[dict]) -> dict[str, Path]:
    """run_id -> completed baseline OFF result for every OFF call unit it holds.

    Missing units (not yet run, or failed there) run fresh in this run. A
    result whose identity fields disagree with its unit is refused.
    """
    found: dict[str, Path] = {}
    for unit in units:
        if unit["arm"] != "off" or unit["kind"] != "call":
            continue
        path = Path(baseline["dir"]) / "runs" / f"{unit['run_id']}.json"
        if not path.is_file():
            continue
        row = json.loads(path.read_text(encoding="utf-8"))
        if (row.get("run_id"), row.get("variant"), row.get("seed"), row.get("source_id"), row.get("mode")) != (
                unit["run_id"], "off", unit["seed"], unit["source_id"], unit["mode"]):
            raise CorpusError("baseline result does not match its unit")
        if row.get("cap_exhausted"):
            # The journal refused some of its requests, so it ran on fallbacks
            # and is never evidence: run it fresh here under the shared cap.
            continue
        found[unit["run_id"]] = path
    return found


def run_id_for(unit: dict) -> str:
    identity = ":".join(str(unit.get(k)) for k in ("kind", "source_id", "scenario", "arm", "seed", "mode"))
    if "caller" in unit:
        # Responsive caller only: the default identity is unchanged.
        identity += ":caller=" + _digest(unit["caller"]["config"])
    return hashlib.sha256(identity.encode()).hexdigest()[:20]


def _digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


#: Non-message request fields that change model behaviour; compared per request.
REQUEST_KWARGS = ("model", "temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort",
                  "tools", "tool_choice", "parallel_tool_calls", "response_format", "stop", "seed",
                  "presence_penalty", "frequency_penalty", "stream", "stream_options", "extra_body")


_INSTRUCTION_ROLES = frozenset({"system", "developer"})


def request_digest(body: dict | None) -> str:
    """EVERY message of one speaker request plus the behaviour-changing kwargs.

    Canonical form: the conversation (user/assistant/tool messages, in order)
    and the instructions (the static system prompt and every per-turn
    developer instruction ``add_turn_instruction`` appends, in order) are
    digested as two sequences. The SDK orders a per-turn instruction against
    the user message it accompanies by creation timestamp, which races
    (observed: the same arm puts it before or after the user turn run to run);
    that interleaving is a timing artefact, every message's content and role
    still counts.
    """
    context, policy = request_state(body)
    return _digest({"context": context, "policy": policy})


def request_state(body: dict | None) -> tuple[str, str]:
    """(conversation-state digest, prompt-policy digest) of one request.

    The state is the conversation so far (user/assistant/tool messages in
    order); the policy is everything the code under test decides for that
    state: every instruction (static prompt and per-turn developer
    instructions, in order) and the behaviour-changing kwargs.
    """
    body = body or {}
    rows = [{"role": m.get("role"), "content": m.get("content"), "name": m.get("name"),
             "tool_calls": m.get("tool_calls"), "tool_call_id": m.get("tool_call_id")}
            for m in body.get("messages") or [] if isinstance(m, dict)]
    return (_digest([m for m in rows if m["role"] not in _INSTRUCTION_ROLES]),
            _digest({"instructions": [m for m in rows if m["role"] in _INSTRUCTION_ROLES],
                     "kwargs": {k: body.get(k) for k in REQUEST_KWARGS if k in body}}))


def state_matched(base: dict, other: dict) -> tuple[int, int]:
    """(matched, mismatched) speaker requests: for every conversation state
    BOTH runs reached, the prompt policy must be identical. Timing races
    change which states a real-time run visits, never the policy for a state."""
    def states(r):
        out: dict[str, set] = {}
        for context, policy in r.get("request_states") or []:
            out.setdefault(context, set()).add(policy)
        return out
    a, b = states(base), states(other)
    matched = mismatched = 0
    for context in set(a) & set(b):
        matched += 1
        mismatched += a[context] != b[context]
    return matched, mismatched


def summarize_for_comparison(result: dict) -> dict:
    """Digests used by the OFF/ON comparison (no raw text in the index).

    ``request_digests`` is the ordered digest of every captured speaker
    request in full; ``system_prompt_digests`` keeps the narrower static
    system prompt view so a report can say WHICH part changed.
    """
    systems, requests, states = [], [], []
    for body in result.get("prompt_snapshots") or []:
        messages = (body or {}).get("messages") or []
        systems.append(_digest([m.get("content") for m in messages if m.get("role") in {"system", "developer"}][:1]))
        requests.append(request_digest(body))
        states.append(list(request_state(body)))
    trace = [(r.get("kind"), r.get("text")) for r in result.get("trace", [])
             if r.get("kind") in {"assistant", "candidate"}]
    cas = [(b.get("question_key"), b.get("disposition")) for b in (result.get("api") or {}).get("boundaries", [])]
    return {"system_prompt_digests": _digest(sorted(set(systems))),
            "request_digests": _digest(requests), "request_states": states,
            "provider_settings_digest": _digest(result.get("speaker_settings")),
            "trace_digest": _digest(trace), "cas_digest": _digest(cas)}


# ── child process: one unit ──────────────────────────────────────────────
async def run_unit(unit: dict, calls_by_id: dict, *, journal=None) -> dict:
    if str(VOICE_ROOT) not in sys.path:
        sys.path.insert(0, str(VOICE_ROOT))
    from tools import m036_simulator_session as session
    from tools import m036_simulator_scenarios as scenarios
    upstream = None
    candidate_factory = None
    if unit["mode"] == "provider":
        import httpx
        upstream = httpx.AsyncHTTPTransport(retries=0)
        import phone
        candidate_factory = lambda client: session.EvidenceCandidateModel(  # noqa: E731
            client, url=phone._phone_interviewer_chat_url(),
            model=unit.get("candidate_model") or phone.phone_primary_model(),
            key=phone.phone_llm_api_key())
    # Harness controls travel in the parent-written unit file, never in env
    # names (the env-contract scanner treats every literal read as runtime).
    negative = unit.get("negative_control")
    if negative not in (None, "static", "turn"):
        raise CorpusError("invalid negative control")
    with _negative_control(negative):
        if unit["kind"] == "scenario":
            result = await scenarios.run_scenario(unit["scenario"], variant=unit["arm"], seed=unit["seed"],
                                                  upstream=upstream, journal=journal, speed=unit["speed"])
        elif "caller" in unit:
            call = calls_by_id[unit["source_id"]]
            card, backend_factory = load_caller(unit, call)
            result = await session.run_call(call, variant=unit["arm"], seed=unit["seed"],
                                            upstream=upstream, journal=journal, speed=unit["speed"],
                                            candidate_model_factory=None,
                                            max_wall_sec=unit.get("max_wall_sec", 1800.0),
                                            caller="responsive", caller_card=card,
                                            caller_backend_factory=backend_factory,
                                            caller_limits={"max_generated": unit["caller"]["config"]["max_generated"],
                                                           "max_requests": unit["caller"]["config"]["max_requests"]},
                                            caller_judge=unit["caller"]["config"]["judge"] == "auto")
        else:
            result = await session.run_call(calls_by_id[unit["source_id"]], variant=unit["arm"], seed=unit["seed"],
                                            upstream=upstream, journal=journal, speed=unit["speed"],
                                            candidate_model_factory=candidate_factory,
                                            max_wall_sec=unit.get("max_wall_sec", 1800.0))
    result["negative_control"] = negative
    result.update(summarize_for_comparison(result))
    return result


def caller_tool_digest() -> str:
    """Digest of the responsive caller's tool sources (part of its run identity)."""
    # N5: the session's hearing code (heard_turn) and the rig module are part
    # of the caller's behaviour, so they are part of its identity too.
    names = ("m036_caller_validity", "m036_caller_persona", "m036_caller_generate", "m036_caller_responsive",
             "m036_caller_audit", "m036_caller_rig", "m036_simulator_session")
    return _digest([(n, hashlib.sha256((VOICE_ROOT / "tools" / f"{n}.py").read_bytes()).hexdigest())
                    for n in names])


def persona_set(persona_dir: str, manifest: dict) -> dict:
    """The verified card set: outside the repository and built from the SAME
    full corpus (manifest digest), every card's source digest checked later."""
    root = Path(persona_dir).resolve()
    if _inside_repository(root) or not (root / "manifest.json").is_file() or not (root / "cards").is_dir():
        raise CorpusError("--persona-dir must be a built card directory outside the repository")
    data = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    if data.get("corpus_manifest_sha256") != manifest["sha256"]:
        raise CorpusError("persona cards were built from a different corpus")
    return {"dir": str(root), "sha256": hashlib.sha256((root / "manifest.json").read_bytes()).hexdigest()}


def load_caller(unit: dict, call) -> tuple[dict, Any]:
    """Worker: the call's card, re-verified at load (a fact that no longer
    verifies is a STOP), and the provider backend factory (provider mode)."""
    from tools import m036_caller_generate as cgen
    from tools import m036_caller_persona as cpersona
    config = unit["caller"]
    path = Path(config["persona_dir"]) / "cards" / f"{call.source_id}.json"
    if not path.is_file():
        raise CorpusError("facts card missing for a selected call")
    card = json.loads(path.read_text(encoding="utf-8"))
    if card.get("source_sha256") != call.source_sha256 or card.get("schema") != cpersona.CARD_SCHEMA:
        raise CorpusError("facts card does not match its source call")
    again, _ = cpersona.verify_card(card, call)
    if [f.get("id") for f in again.get("facts", [])] != [f.get("id") for f in card.get("facts", [])]:
        raise CorpusError("a card fact failed re-verification at load")
    if unit["mode"] != "provider":
        return again, None
    import phone
    cache = cgen.PublishOnceCache(Path(config["cache_dir"]))
    digest = cpersona.card_digest(again)
    model = unit.get("candidate_model") or phone.phone_primary_model()

    def factory(client):
        return cgen.ModelGenerator(client, url=phone._phone_interviewer_chat_url(), model=model,
                                   key=phone.phone_llm_api_key(), cache=cache, card_sha256=digest)
    return again, factory


NEGATIVE_CONTROL_SUFFIX = "\n(M036 negative control: deliberate ON-only prompt change.)"


@contextmanager
def _negative_control(kind):
    """ON-only deliberate prompt change; the comparison MUST report it.

    ``static`` (or True) changes the static system prompt; ``turn`` changes
    ONLY the per-turn developer instructions the coordinator appends to the
    SDK's temporary turn context (``add_turn_instruction``), leaving the static
    prompt byte-identical.
    """
    if not kind:
        yield
        return
    if kind is True or kind == "static":
        import agent as agent_mod
        original = agent_mod._phone_instructions_text

        def mutated(state):
            return original(state) + NEGATIVE_CONTROL_SUFFIX
        with patch.object(agent_mod, "_phone_instructions_text", mutated):
            yield
        return
    if kind != "turn":
        raise ValueError("unknown negative control")
    from livekit.agents import llm
    original_add = llm.ChatContext.add_message

    def add_message(self, *args, **kwargs):
        if kwargs.get("role") == "developer" and isinstance(kwargs.get("content"), str):
            kwargs["content"] = kwargs["content"] + NEGATIVE_CONTROL_SUFFIX
        return original_add(self, *args, **kwargs)
    with patch.object(llm.ChatContext, "add_message", add_message):
        yield


def _worker_main(args) -> int:
    out = Path(args.out).resolve()
    if _inside_repository(out) or not (out / "manifest.json").is_file():
        raise CorpusError("worker requires protected parent output manifest")
    capability_file = out / ".worker-capability"
    if (not args.worker_capability or not capability_file.is_file()
            or not secrets.compare_digest(capability_file.read_text(encoding="ascii"), args.worker_capability)):
        raise CorpusError("worker requires parent-issued capability")
    if os.environ.get("PHONE_M036_SIMULATION") != "off":
        raise CorpusError("worker environment does not match target profile isolation")
    unit = json.loads(Path(args.worker_unit).read_text(encoding="utf-8"))
    calls = {c.source_id: c for c in load_corpus(args.source_dir)} if unit["kind"] == "call" else {}
    journal = None
    if unit["mode"] == "provider":
        from tools.m036_simulator_provider import Journal
        caps = json.loads((out / "caps.json").read_text(encoding="utf-8"))
        journal = Journal(out / "journal.sqlite", **caps)
    started = time.monotonic()
    result = asyncio.run(run_unit(unit, calls, journal=journal))
    result.update(run_id=unit["run_id"], scenario=unit.get("scenario"), mode=unit["mode"],
                  wall_sec=round(time.monotonic() - started, 1))
    text = json.dumps(result, ensure_ascii=False, default=str)
    for name in ("PHONE_LLM_API_KEY", "DEEPSEEK_API_KEY", "PHONE_JUDGE_API_KEY", "SARVAM_API_KEY"):
        secret = os.environ.get(name) or ""
        if len(secret) >= 8 and secret in text:
            raise CorpusError("credential found in result; withheld")
    (out / "runs" / f"{unit['run_id']}.json").write_text(text, encoding="utf-8")
    return 0


# ── parent ───────────────────────────────────────────────────────────────
def _index_row(result: dict) -> dict:
    keep = ("run_id", "source_id", "scenario", "variant", "seed", "mode", "outcome", "error", "full_session",
            "committed_without_ask", "production_log_counts",
            "live_tasks_cancelled_at_teardown", "system_prompt_digests", "request_digests",
            "provider_settings_digest", "trace_digest", "cas_digest", "speaker_settings", "wall_sec",
            "negative_control", "failed_assertions", "executed", "cap_exhausted", "cap_refused_requests",
            "cap_refused_by_purpose", "browser_persistence_calls")
    row = {k: result.get(k) for k in keep}
    row["audit"] = {k: v for k, v in (result.get("audit") or {}).items() if k != "per_fact"} or None
    row["provider_requests"] = [{k: o.get(k) for k in ("purpose", "ttft_sec", "first_sentence_sec", "total_sec",
                                                       "status", "usage", "retry_of_previous_payload")}
                                for o in result.get("provider_requests", [])]
    if result.get("caller"):
        # Responsive caller only: counts, never transcript text.
        audit = result.get("responsive_audit") or {}
        row["caller"] = {"states": result["caller"].get("states"), "confidence": audit.get("confidence"),
                         "failure_codes": audit.get("failure_codes"), "fidelity": audit.get("fidelity_inputs"),
                         "not_needed_by_reason": audit.get("not_needed_by_reason"),
                         "requests": result["caller"].get("requests")}
    return row


def main(argv=None) -> int:
    if any(str(x).split("=")[0] == "--turn-reader-eval" for x in (sys.argv[1:] if argv is None else argv)):
        # The turn reader on single turns: no call and no session, but the same key route and request limit.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import phone_turn_reader_eval
        return phone_turn_reader_eval.main(argv)
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--mode", required=True, choices=("deterministic", "provider"))
    parser.add_argument("--source-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--variants", default=",".join(DEFAULT_VARIANTS),
                        help="profile arms; the default includes master-off-children-on, which must equal off")
    parser.add_argument("--seeds", default="17,29")
    parser.add_argument("--profiles", help="JSON file of explicit non-secret target arms (off and on required)")
    parser.add_argument("--surgical-off", action="store_true",
                        help="add one surgical-OFF arm per declared child to the default profiles")
    parser.add_argument("--negative-control", nargs="?", const="static", choices=("static", "turn"),
                        help="add a deliberate ON-only prompt change (static system prompt, or ONLY the per-turn "
                             "developer instructions); the comparison must detect it")
    parser.add_argument("--scenarios", action="store_true", help="also run the adversarial scenario bank")
    parser.add_argument("--only-scenarios", action="store_true", help="run the scenario bank only")
    parser.add_argument("--scenario-names",
                        help="explicit scenario subset (comma-separated bank names); the report is marked subset")
    parser.add_argument("--limit-calls", type=int, help="explicit subset (smoke); the report is marked subset")
    parser.add_argument("--call-ids", help="explicit subset by source id (comma-separated); the report is marked subset")
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--speed", type=float, default=1.0, help="audio playout speed-up (1.0 = real time)")
    parser.add_argument("--env-file")
    parser.add_argument("--setting", action="append",
                        help="approved non-secret NAME=VALUE for every arm (repeatable), e.g. PHONE_GATE_FLOW=conversational")
    parser.add_argument("--max-model-calls", type=int)
    parser.add_argument("--max-calls-per-session", type=int)
    parser.add_argument("--estimate-per-session", type=int, default=50)
    parser.add_argument("--self-check", action="store_true")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--baseline-dir",
                        help="provider: reuse the completed OFF units of an earlier OFF-only run of the SAME "
                             "corpus, seeds, speed and per-session cap (e.g. today's bot) instead of re-running them")
    parser.add_argument("--evaluate", action="store_true",
                        help="provider: teacher forcing + two blind judge passes + scorer export after the calls")
    parser.add_argument("--teacher-forced-turns", type=int,
                        help="bound eligible teacher-forced requests per pair (default: every eligible one; 0 = off)")
    parser.add_argument("--scorer-command", help="JSON list: command run with the scoring-cases directory (S05)")
    parser.add_argument("--caller", choices=("recorded", "responsive"), default="recorded",
                        help="candidate: the recorded replay (default, unchanged) or the responsive caller that "
                             "answers what the bot actually said from the call's verified facts card")
    parser.add_argument("--persona-dir", help="responsive: verified facts cards (outside the repository)")
    parser.add_argument("--caller-max-generated", type=int, default=12)
    parser.add_argument("--caller-max-requests", type=int, default=16)
    parser.add_argument("--caller-judge", choices=("auto", "off"), default="auto")
    parser.add_argument("--caller-cache-dir", help="responsive: generated-line cache (default under --persona-dir)")
    parser.add_argument("--caller-fidelity-min", type=float, default=0.95)
    parser.add_argument("--caller-estimate-per-run", type=int, default=6)
    parser.add_argument("--worker-unit", help=argparse.SUPPRESS)
    parser.add_argument("--worker-capability", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if str(VOICE_ROOT) not in sys.path:
        sys.path.insert(0, str(VOICE_ROOT))
    try:
        if args.worker_unit:
            return _worker_main(args)
        return _parent_main(args)
    except (CorpusError, AdapterUnavailable, ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        # Safe validation errors are fixed strings/counts; never echo source text.
        detail = str(exc) if isinstance(exc, (CorpusError, AdapterUnavailable)) else "operation failed; source-bearing detail withheld"
        print(f"simulator: {type(exc).__name__}: {detail}", file=sys.stderr)
        return 2


def responsive_caller_config(args, manifest: dict, *, provider: bool) -> dict:
    """The responsive caller's unit field: an identity config (versions,
    caps, card set) plus private paths that are never part of the run id."""
    from tools import m036_caller_generate as cgen
    from tools import m036_caller_persona as cpersona
    from tools import m036_caller_responsive as cresp
    from tools import m036_caller_validity as cval
    if not args.persona_dir:
        raise CorpusError("--caller responsive needs --persona-dir")
    if not 1 <= args.caller_max_generated <= 40 or not 0 <= args.caller_max_requests <= 64:
        raise CorpusError("--caller-max-generated 1..40 and --caller-max-requests 0..64 required")
    if not 0.5 <= args.caller_fidelity_min <= 1.0 or not 0 <= args.caller_estimate_per_run <= 64:
        raise CorpusError("invalid caller fidelity minimum or estimate")
    cards = persona_set(args.persona_dir, manifest)
    judge = args.caller_judge if provider else "off"
    config = {"mode": "responsive", "persona_set_sha256": cards["sha256"],
              "max_generated": args.caller_max_generated, "max_requests": args.caller_max_requests if provider else 0,
              "judge": judge, "versions": {"responsive": cresp.RESPONSIVE_VERSION, "classifier": cval.CLASSIFIER_VERSION,
                                           "generator": cgen.GENERATOR_VERSION, "guard": cgen.GUARD_VERSION,
                                           "verifier": cpersona.VERIFIER_VERSION,
                                           "templates": _digest([cgen.TEMPLATES, cgen.HINGLISH_TEMPLATES, cgen.LEADS])},
              "tool_digest": caller_tool_digest()}
    cache_dir = Path(args.caller_cache_dir).resolve() if args.caller_cache_dir else \
        Path(cards["dir"]) / "caller-cache" / _digest(config)[:16]
    if _inside_repository(cache_dir):
        raise CorpusError("--caller-cache-dir must stay outside the repository")
    return {"config": config, "persona_dir": cards["dir"], "cache_dir": str(cache_dir)}


def selected_scenarios(raw: str | None, names: tuple[str, ...]) -> tuple[str, ...]:
    """The scenario bank, or an explicit subset of it in bank order (lane D).

    Unknown, empty or duplicate names are refused, never silently dropped."""
    if raw is None:
        return tuple(names)
    wanted = [part.strip() for part in raw.split(",")]
    if not wanted or any(not w for w in wanted) or len(set(wanted)) != len(wanted):
        raise CorpusError("--scenario-names needs distinct, non-empty names")
    unknown = [w for w in wanted if w not in names]
    if unknown:
        raise CorpusError(f"unknown scenario name(s): {len(unknown)}")
    return tuple(name for name in names if name in set(wanted))


def _parent_main(args) -> int:
    if not simulation_enabled():
        raise CorpusError("harness requires PHONE_M036_BUNDLE=on and PHONE_M036_SIMULATION=on")
    provider = args.mode == "provider"
    if provider and (not args.env_file or args.max_model_calls is None):
        raise CorpusError("provider mode requires --env-file and --max-model-calls")
    if not provider and (args.env_file or args.max_model_calls is not None or args.self_check or args.evaluate):
        raise CorpusError("provider credentials/budget are not accepted in deterministic mode")
    if not 1 <= args.concurrency <= 64 or not 0.5 <= args.speed <= 200:
        raise CorpusError("concurrency 1..64 and speed 0.5..200 required")
    profiles = validate_profiles(json.loads(Path(args.profiles).read_text(encoding="utf-8"))
                                 if args.profiles else default_profiles(surgical=args.surgical_off))
    variants = args.variants.split(",")
    seeds = [int(s) for s in args.seeds.split(",")]
    subset = args.limit_calls is not None or args.call_ids is not None or args.scenario_names is not None
    if args.limit_calls is not None and args.call_ids is not None:
        raise CorpusError("--limit-calls and --call-ids are mutually exclusive")
    if any(v not in profiles for v in variants) or "off" not in variants:
        raise CorpusError("variants must name profile arms and include off")
    # A provider OFF-only run over the whole corpus is a today's-bot BASELINE:
    # complete, never a qualification by itself; a later run pairs ON with it
    # through --baseline-dir.
    baseline_only = provider and variants == ["off"]
    if not subset and ((len(set(variants)) < 2 and not baseline_only) or len(seeds) != 2 or len(set(seeds)) != 2):
        raise CorpusError("complete run requires paired arms (or a provider OFF-only baseline) and two distinct seeds")
    if baseline_only and (args.evaluate or args.negative_control):
        raise CorpusError("an OFF-only baseline has nothing to evaluate or control")
    isolation_arms = master_off_arms(profiles, variants)
    if not subset and not provider and not isolation_arms:
        raise CorpusError("a complete deterministic run must include a master-OFF arm (byte isolation)")
    calls = load_corpus(args.source_dir)
    manifest = source_manifest(calls)
    if args.limit_calls is not None:
        if not 1 <= args.limit_calls <= len(calls):
            raise CorpusError("invalid --limit-calls")
        calls = calls[:args.limit_calls]
    elif args.call_ids is not None:
        calls = select_calls(calls, args.call_ids)
    out = _safe_output(args.out, resume=args.resume)
    settings, provider_secrets = {}, None
    if provider:
        from tools.m036_simulator_provider import read_environment, SECRET_NAMES
        ignored_names: list[str] = []
        values = read_environment(args.env_file, ignored=ignored_names)
        settings = {k: v for k, v in values.items() if k not in SECRET_NAMES}
        key = values.get("PHONE_LLM_API_KEY") or values.get("DEEPSEEK_API_KEY")
        provider_secrets = {"PHONE_LLM_API_KEY": key,
                            "DEEPSEEK_API_KEY": values.get("DEEPSEEK_API_KEY") or key,
                            "PHONE_JUDGE_API_KEY": values.get("PHONE_JUDGE_API_KEY") or values.get("DEEPSEEK_API_KEY") or key,
                            "SARVAM_API_KEY": "m036-provider-run-no-audio"}
    settings.update(parse_settings(args.setting))
    units = []
    if not args.only_scenarios:
        for seed in seeds:
            ordered = list(calls)
            random.Random(seed).shuffle(ordered)
            for call in ordered:
                for arm in variants:
                    units.append({"kind": "call", "source_id": call.source_id, "arm": arm, "seed": seed})
    if args.scenario_names is not None and not (args.scenarios or args.only_scenarios):
        raise CorpusError("--scenario-names needs --scenarios or --only-scenarios")
    if args.scenarios or args.only_scenarios:
        from tools.m036_simulator_scenarios import SCENARIO_NAMES
        chosen = selected_scenarios(args.scenario_names, SCENARIO_NAMES)
        for seed in seeds:
            for name in chosen:
                for arm in variants:
                    units.append({"kind": "scenario", "scenario": name, "arm": arm, "seed": seed})
    caller = None
    if args.caller == "responsive":
        caller = responsive_caller_config(args, manifest, provider=provider)
    elif any(v is not None for v in (args.persona_dir, args.caller_cache_dir)):
        raise CorpusError("caller options need --caller responsive")
    for unit in units:
        unit.update(mode=args.mode, speed=args.speed)
        if caller is not None and unit["kind"] == "call":
            unit["caller"] = caller
        unit["run_id"] = run_id_for(unit)
    # Evaluation pairs OFF with ON per CALL (scenario units are never
    # evaluated), and its budget is reserved BEFORE the per-session cap is
    # derived, so conversations cannot exhaust the run cap first.
    eval_pairs = (sum(u["kind"] == "call" for u in units if u["arm"] == "on")
                  if provider and args.evaluate and "off" in variants else 0)
    per_pair_teacher = (4 * args.teacher_forced_turns if args.teacher_forced_turns is not None
                        else 4 * args.estimate_per_session // 2)
    evaluation_requests = eval_pairs * (2 + per_pair_teacher)
    self_check_requests = 2 if args.self_check else 0
    effective = dict(sorted({**PRODUCTION_PROVIDER_DEFAULTS, **settings}.items()))
    baseline = None
    if args.baseline_dir:
        if not provider or "off" not in variants:
            raise CorpusError("--baseline-dir needs provider mode and an off arm")
        baseline = open_baseline(args.baseline_dir, manifest=manifest, speed=args.speed,
                                 effective_settings=effective, caller=caller)
        if args.max_calls_per_session not in (None, baseline["call_cap"]):
            raise CorpusError("baseline per-session cap differs; the paired arms must share one cap")
        args.max_calls_per_session = baseline["call_cap"]
    # Responsive caller only: its requests are reserved from the run cap
    # BEFORE the bot's per-session cap is derived (both share the run cap).
    caller_units = sum("caller" in u for u in units) if provider else 0
    caller_reserve = caller_units * args.caller_max_requests if caller is not None else 0
    if provider and args.max_calls_per_session is None:
        per_session = max(0, (args.max_model_calls - evaluation_requests - self_check_requests - caller_reserve)
                          // max(1, len(units)))
    else:
        per_session = args.max_calls_per_session
    imported = baseline_units(baseline, units) if baseline else {}
    projection = {"source_count": manifest["count"], "manifest_sha256": manifest["sha256"],
                  "selected_calls": len(calls), "units": len(units), "arms": variants, "seeds": seeds,
                  "mode": args.mode, "speed": args.speed, "concurrency": args.concurrency,
                  "tree_commit": _tree_commit(), "baseline_only": baseline_only,
                  "baseline": ({"dir": baseline["dir"], "tree_commit": baseline["tree_commit"],
                                "imported_off_units": len(imported)} if baseline else None),
                  "projected_model_requests": (len(units) - len(imported)) * args.estimate_per_session
                  if provider else 0,
                  "run_request_cap": args.max_model_calls, "per_session_cap": per_session,
                  "self_check_requests": self_check_requests,
                  "ignored_env_file_names": sorted(ignored_names) if provider else [],
                  "effective_settings": effective,
                  "evaluation_pairs": eval_pairs, "evaluation_requests": evaluation_requests,
                  "isolation_arms": isolation_arms}
    if caller is not None:
        projection["caller"] = {"config": caller["config"], "units": sum("caller" in u for u in units),
                                "reserved_requests": caller_reserve,
                                "projected_requests": (caller_units - sum(u["run_id"] in imported for u in units
                                                                          if "caller" in u))
                                * args.caller_estimate_per_run if provider else 0}
        projection["projected_model_requests"] += projection["caller"]["projected_requests"]
    print(json.dumps({"projection": projection}))
    if provider and (projection["projected_model_requests"] + projection["self_check_requests"]
                     + projection["evaluation_requests"]) > args.max_model_calls:
        raise CorpusError("projected model requests exceed --max-model-calls; corpus is never reduced silently")
    if provider and (per_session is None or per_session < 1):
        raise CorpusError("no per-session budget remains after the evaluation reservation")
    if not args.resume:
        out.mkdir(parents=True, mode=0o700 if os.name != "nt" else 0o777)
        (out / "runs").mkdir()
        (out / "units").mkdir()
        (out / "failures").mkdir()
        _write_json(out / "manifest.json", manifest)
        _write_json(out / "projection.json", projection)
        _write_json(out / "profiles.json", profiles)
    elif json.loads((out / "manifest.json").read_text(encoding="utf-8"))["sha256"] != manifest["sha256"]:
        raise CorpusError("resume source manifest mismatch")
    if provider:
        caps = {"run_cap": args.max_model_calls, "call_cap": per_session}
        for name, field_name in (("M036_INPUT_USD_PER_MTOK", "input_usd_per_million"),
                                 ("M036_OUTPUT_USD_PER_MTOK", "output_usd_per_million")):
            if settings.get(name):
                try:
                    caps[field_name] = float(settings[name])
                except ValueError:
                    raise CorpusError("invalid explicit token price") from None
        if not args.resume:
            _write_json(out / "caps.json", caps)
    capability = secrets.token_hex(32)
    (out / ".worker-capability").write_text(capability, encoding="ascii")
    try:
        if provider and args.self_check:
            env = profile_environment("off", profiles, settings, provider_secrets)
            code = subprocess.run([sys.executable, "-c", _SELF_CHECK, str(out)], env=env, cwd=VOICE_ROOT,
                                  capture_output=True, text=True, timeout=180)
            if code.returncode:
                _write_json(out / "failures" / "self-check.json", {"returncode": code.returncode}, exclusive=False)
                raise RuntimeError("provider self-check failed; source-bearing stderr withheld")
            print(json.dumps({"self_check": json.loads((out / "self-check.json").read_text(encoding="utf-8"))["status"]}))

        def run(unit: dict) -> dict:
            target = out / "runs" / f"{unit['run_id']}.json"
            if target.is_file():
                return json.loads(target.read_text(encoding="utf-8"))
            if unit["run_id"] in imported:
                # Today's-bot OFF result, verified against its unit; copied
                # byte for byte so this output directory is self-contained.
                target.write_bytes(imported[unit["run_id"]].read_bytes())
                return json.loads(target.read_text(encoding="utf-8"))
            unit_path = out / "units" / f"{unit['run_id']}.json"
            unit = dict(unit, candidate_model=settings.get("M036_CANDIDATE_MODEL"),
                        # ON only: a master-OFF arm must still equal off.
                        negative_control=args.negative_control if unit["arm"] == "on" else None)
            unit_path.write_text(json.dumps(unit), encoding="utf-8")
            env = profile_environment(unit["arm"], profiles, settings, provider_secrets)
            with (out / "failures" / f"{unit['run_id']}.log").open("ab") as log:
                completed = subprocess.run(
                    [sys.executable, str(Path(__file__).resolve()), "--mode", args.mode, "--source-dir",
                     str(Path(args.source_dir).resolve()), "--out", str(out), "--worker-unit", str(unit_path),
                     "--worker-capability", capability], env=env, cwd=VOICE_ROOT, stdout=log, stderr=log,
                    timeout=7200)
            if completed.returncode or not target.is_file():
                attempt = len(list((out / "failures").glob(f"{unit['run_id']}-attempt*.json"))) + 1
                failure = {**{k: unit.get(k) for k in ("run_id", "kind", "source_id", "scenario", "arm", "seed")},
                           "returncode": completed.returncode, "attempt": attempt}
                _write_json(out / "failures" / f"{unit['run_id']}-attempt{attempt}.json", failure)
                return {**failure, "variant": unit["arm"], "outcome": "failed", "error": "worker_failed"}
            (out / "failures" / f"{unit['run_id']}.log").unlink(missing_ok=True)
            return json.loads(target.read_text(encoding="utf-8"))

        with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            results = list(pool.map(run, units))
    finally:
        (out / ".worker-capability").unlink(missing_ok=True)
    conversations = [r for r in results if r.get("scenario") is None]
    adversarial = [r for r in results if r.get("scenario") is not None]
    journal_summary = None
    if provider:
        from tools.m036_simulator_provider import Journal
        journal_summary = Journal(out / "journal.sqlite", **json.loads((out / "caps.json").read_text())).summary()
    evaluation = None
    if provider and args.evaluate:
        env = profile_environment("off", profiles, settings, provider_secrets)
        config = {"seed": seeds[0], "teacher_turns": args.teacher_forced_turns,
                  "judge_model": settings.get("M036_JUDGE_MODEL"),
                  "scorer_command": json.loads(args.scorer_command) if args.scorer_command else None,
                  "source_dir": str(Path(args.source_dir).resolve())}
        (out / "evaluate.json").write_text(json.dumps(config), encoding="utf-8")
        with (out / "failures" / "evaluate.log").open("ab") as log:
            code = subprocess.run([sys.executable, "-c", _EVALUATE, str(out)], env=env, cwd=VOICE_ROOT,
                                  stdout=log, stderr=log, timeout=36000)
        if code.returncode or not (out / "evaluation" / "summary.json").is_file():
            evaluation = {"status": "FAILED", "returncode": code.returncode}
        else:
            evaluation = json.loads((out / "evaluation" / "summary.json").read_text(encoding="utf-8"))
        if provider:
            from tools.m036_simulator_provider import Journal
            journal_summary = Journal(out / "journal.sqlite", **json.loads((out / "caps.json").read_text())).summary()
    report = build_report(conversations, manifest, mode=args.mode, negative_control=args.negative_control,
                          adversarial=adversarial, journal_summary=journal_summary, subset=subset,
                          evaluation=evaluation, isolation_arms=isolation_arms,
                          caller_fidelity_min=args.caller_fidelity_min)
    report["projection"] = projection
    if baseline:
        from tools.m036_simulator_provider import Journal
        report["baseline_provider_usage"] = (
            Journal(Path(baseline["dir"]) / "journal.sqlite", **baseline["caps"]).summary()
            if (Path(baseline["dir"]) / "journal.sqlite").is_file() else None)
    _write_json(out / "index.json", [_index_row(r) for r in results], exclusive=False)
    _write_json(out / "report.json", report, exclusive=False)
    print(json.dumps({"status": report["status"], "attempted_runs": report["attempted_runs"],
                      "completed_runs": report["completed_runs"], "full_sessions": report["full_sessions"],
                      "failed_runs": report["failed_runs"], "evidence_failures": report["evidence_failures"],
                      "adversarial_assertion_failures": report["adversarial"]["assertion_failures"],
                      "comparison_pairs": report["comparisons"]["pairs"],
                      "different_pairs": report["comparisons"]["different_pairs"],
                      "isolation": report["isolation"]["status"],
                      "new_failures": report["baseline_comparison"]["new_failure_count"],
                      "inherited_failures": report["baseline_comparison"]["inherited_failure_count"],
                      "cap_exhausted_runs": report["cap_exhausted_runs"],
                      "release_gate": report["release_gate"]["status"],
                      "negative_control": report["negative_control"], "provider_usage": journal_summary}))
    return exit_code(report, results, negative_control=args.negative_control)


def exit_code(report: dict, results: list[dict], *, negative_control=None) -> int:
    """3 = negative control not detected; 1 = broken harness, isolation FAIL,
    a cap hit, or a NEW non-off failure (one the paired off run does not
    have); 4 = only inherited baseline failures remain, so the strict release
    gate is not met; 0 = clean."""
    if negative_control and not report["negative_control"]["detected"]:
        return 3
    harness_broken = (any(r.get("outcome") == "failed" for r in results) or report["live_task_leak_runs"]
                      or any(r.get("live_tasks_cancelled_at_teardown") for r in results))
    if (harness_broken or report["isolation"]["status"] == "FAIL" or report["cap_exhausted_runs"]
            or report["baseline_comparison"]["new_failure_count"]):
        return 1
    if report["baseline_comparison"]["inherited_failure_count"]:
        return 4
    return 0


_EVALUATE = """
import json, sys
from pathlib import Path
sys.path.insert(0, '.')
from tools.m036_simulator_provider import Journal, silence_logs, allowed_hosts
from tools.m036_phone_simulator import network_forbidden, load_corpus
from tools import m036_simulator_eval as ev
import phone
out = Path(sys.argv[1])
config = json.loads((out / 'evaluate.json').read_text())
journal = Journal(out / 'journal.sqlite', **json.loads((out / 'caps.json').read_text()))
results = [json.loads(p.read_text(encoding='utf-8')) for p in sorted((out / 'runs').glob('*.json'))]
calls = {c.source_id: c for c in load_corpus(config['source_dir'])}
hosts = allowed_hosts({phone._phone_interviewer_chat_url(), phone.phone_judge_url()})
with network_forbidden(hosts), silence_logs():
    summary = ev.run(results, calls, out, journal=journal, seed=config['seed'],
                     teacher_turns=config['teacher_turns'], judges=True, scorer_command=config['scorer_command'],
                     judge_model=config.get('judge_model'))
(out / 'evaluation' / 'summary.json').write_text(json.dumps(summary))
"""


_SELF_CHECK = """
import asyncio, json, sys
from pathlib import Path
sys.path.insert(0, '.')
from tools.m036_simulator_provider import Journal, self_check, silence_logs
from tools.m036_phone_simulator import network_forbidden
import phone
from tools.m036_simulator_provider import allowed_hosts
out = Path(sys.argv[1])
journal = Journal(out / 'journal.sqlite', **json.loads((out / 'caps.json').read_text()))
with network_forbidden(allowed_hosts({phone._phone_interviewer_chat_url(), phone.phone_judge_url()})), silence_logs():
    result = asyncio.run(self_check(journal))
(out / 'self-check.json').write_text(json.dumps(result))
sys.exit(0 if result['status'] == 'MEASURED' else 1)
"""


if __name__ == "__main__":
    raise SystemExit(main())
