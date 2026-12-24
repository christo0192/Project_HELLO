"""M036 S11: the one reader of the phone bundle master switch, and its child table.

``PHONE_M036_BUNDLE`` is ONE logical kill switch for every M036 phone child.
This module is its only reader in the voice worker: every child reader calls
``master_on()`` and then reads its own switch literally (so the environment
contract scanner still sees each name). Master OFF overrides every child ON.

The child table below is the committed dependency contract. It mirrors
``config/m036-bundle-profile.json`` (pinned by ``tests.test_m036_bundle``) and
has two kinds of rules:

* ``requires``: enforced in code at the point of use on every call, by the
  child itself (S04 and S18 need S01 + S02, S07 / S13 need S06). A child whose
  prerequisite is off stays inert whatever its own switch says.
* ``profile_requires``: enforced by the operator profile (the release tool
  ``scripts/m036-release-profile.mjs`` refuses it) and reported at worker
  start-up by ``startup_report``. These close the set of SUPPORTED surgical-OFF
  states: turning a prerequisite off must turn its dependents off with it.

Pure stdlib, no worker import: phone.py, closing.py, phone_recovery.py,
phone_stale_cancel.py and phone_warm_facts.py import this module, never the
other way round. Nothing here reads candidate data, speaks or logs; the
start-up report is content-free (flag names, on/off, rule ids and a short
non-secret fingerprint).
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from typing import Mapping

MASTER = "PHONE_M036_BUNDLE"


def master_on() -> bool:
    """The ONE voice reader of the M036 master (trimmed, case-insensitive ``on``).

    Unset, empty, ``off``, ``false`` and any other value read as OFF."""
    return (os.getenv("PHONE_M036_BUNDLE") or "").strip().lower() == "on"


def switch_on(value: object) -> bool:
    """The bundle's on/off convention for an already-read value."""
    return isinstance(value, str) and value.strip().lower() == "on"


@dataclass(frozen=True)
class Child:
    name: str
    slice_id: str
    #: prerequisites the child enforces itself, at the point of use
    requires: tuple[str, ...] = ()
    #: prerequisites the operator profile enforces (supported surgical states)
    profile_requires: tuple[str, ...] = ()


S01 = "PHONE_INTERRUPTED_CREDIT_GUARD"
S02 = "PHONE_WATCHDOG_SPEECH_PAUSE"
S06 = "PHONE_REPEAT_PRESENCE_REPAIR"

#: Every voice child behaviour switch of the bundle, in slice order.
CHILDREN: tuple[Child, ...] = (
    Child("PHONE_SAARAS_V4", "S03"),
    Child("PHONE_STT_FINAL_METRICS", "S03"),
    Child("PHONE_BULBUL_V4", "S10"),
    Child("PHONE_CARRIER_CALLBACK_GUARD", "S08"),
    Child(S01, "S01"),
    Child(S02, "S02"),
    Child("PHONE_STALE_REPLY_CANCEL", "S04", requires=(S01, S02)),
    Child("PHONE_STREAMED_TAIL_RECOVERY", "S14", profile_requires=(S02,)),
    Child(S06, "S06"),
    Child("PHONE_ESSENTIAL_ANSWER_REPAIR", "S07", requires=(S06,)),
    Child("PHONE_GENERAL_FOLLOWUPS", "S13", requires=(S06,)),
    Child("PHONE_WARM_FACTUAL_REPLIES", "S09"),
    Child("PHONE_DATED_ROLE_FACTS", "S09"),
    Child("PHONE_NATURAL_RECONNECT", "S16"),
    Child("PHONE_OPENING_SEAM", "S16"),
    Child("PHONE_DELIVERED_QNA_CLOSE", "S15", profile_requires=(S02,)),
    # M036 lane A: per-turn instruction keeps its place in a bounded context.
    Child("PHONE_TURN_INSTRUCTION_ORDER", "S19"),
    Child("PHONE_SUSTAINED_SPEECH_YIELD", "S18", requires=(S01, S02)),
    # M036 S22: one sealed commit payload per key, explicit carried-word provenance.
    Child("PHONE_ANSWER_ASSEMBLY", "S22", requires=(S01,)),
    # M036 S20: one shared repair ledger for bot-initiated re-asks.
    Child("PHONE_REPAIR_BUDGET", "S20"),
    # M036 S21: S02 admits every routed non-reply output (one output lease).
    Child("PHONE_SPEECH_ADMISSION", "S21", requires=(S02, "PHONE_REPAIR_BUDGET")),
    # M036 S23: early-answer mapping; its say-back rides S09's ack guard.
    Child("PHONE_EARLY_ANSWER_MAPPING", "S23", requires=("PHONE_WARM_FACTUAL_REPLIES",)),
    # M036 S24: one model-worded missed-answer repair per question (S20 ledger,
    # S06 arbiter, S13 part table).
    Child("PHONE_MISSED_ANSWER_REPAIR", "S24",
          requires=(S06, "PHONE_REPAIR_BUDGET", "PHONE_GENERAL_FOLLOWUPS")),
    # M036 S25: casual acknowledgements refine S09's per-turn text.
    Child("PHONE_CASUAL_ACKS", "S25", requires=("PHONE_WARM_FACTUAL_REPLIES",)),
    # M036 S26: when in doubt, ONE short ask of only the doubted part, and a
    # hold request is a wait (rides S24, the S20 ledger, S06 and S13).
    Child("PHONE_DOUBT_PART_ASK", "S26",
          requires=("PHONE_MISSED_ANSWER_REPAIR", S06, "PHONE_REPAIR_BUDGET", "PHONE_GENERAL_FOLLOWUPS")),
    # M036 S27: auto question parts. On a question with 2+ parts the API worked
    # out when it was saved, and no reviewed spec, S26's doubt turn asks only
    # the parts a fail-open reading says the reply left open (rides S26).
    Child("PHONE_AUTO_QUESTION_PARTS", "S27",
          requires=("PHONE_DOUBT_PART_ASK", "PHONE_MISSED_ANSWER_REPAIR", S06, "PHONE_REPAIR_BUDGET",
                    "PHONE_GENERAL_FOLLOWUPS")),
    # M036 S28 (M061): from the candidate's 2nd question in a row, answer only
    # and hold the pending question until a go-ahead; candidate questions
    # never count as failed asks. Needs only the master and its own switch
    # (S24 / S26 readers are used when those are on), so no requires.
    Child("PHONE_CANDIDATE_QNA_HOLD", "S28"),
)
CHILD_NAMES: tuple[str, ...] = tuple(child.name for child in CHILDREN)

#: Child configuration values (read only when their child is effective) and the
#: value the bundle profile pins. They are part of the fingerprint, never logged.
CONFIG_DEFAULTS: tuple[tuple[str, str], ...] = (
    ("PHONE_BULBUL_V4_VOICE", "simran_en_conversation"),
    ("PHONE_BULBUL_V4_PACE", "1.2"),
    ("PHONE_ROLE_FACTS_PROFILE", "UNKNOWN"),
    ("PHONE_ROLE_JOINING_DATE", "UNKNOWN"),
    ("PHONE_ROLE_PAY_CEILING", "UNKNOWN"),
    ("PHONE_SPEECH_YIELD_SEC", "1.2"),
    ("PHONE_SPEECH_YIELD_MAX_FALSE", "2"),
    # S13 follow-up wording; the release tool also accepts its rollback
    # value "fixed" (config/m036-bundle-profile.json `configRollback`).
    ("PHONE_FOLLOWUP_WORDING", "model"),
    # M036 lane L: S07 / S13 probes on a resumed leg ("none" = rollback).
    ("PHONE_RECONNECT_PROBES", "fresh"),
    # M036 S27 code-first (2026-12-08): what a turn the code reader cannot
    # tell does: "code" moves on (launch), "model" takes the one reading.
    ("PHONE_AUTO_PARTS_READING", "code"),
    # M036 S27 code-first D3: hold a résumé-conflict turn's answer and ask
    # only its missing part after the conflict reply ("off" = no D3).
    ("PHONE_AUTO_PARTS_CONFLICT_HOLD", "on"),
    # The opening interest check's worker switch: effective only for an agent
    # whose interest_check flag is on ("off" = no agent gets it).
    ("PHONE_INTEREST_CHECK", "on"),
    # Addendum 1 W2: the availability consent line on EVERY phone call
    # ("off" = today's consent line and reading, byte for byte).
    ("PHONE_CONSENT_AVAILABILITY", "on"),
    # 0169 phone bot types: the warm and reactivation openers ("off" = a warm
    # or reactivation agent gets today's call; cold is not affected).
    ("PHONE_BOT_TYPE_OPENERS", "on"),
)

#: The cross-app pair: the voice date policy and the API scorer policy move
#: together (the API mirrors PHONE_DATED_ROLE_FACTS and requires it for
#: PHONE_SCORE_STT_AWARE). One process cannot see the other app, so the
#: release tool validates both profiles together.
CROSS_APP_PAIR = ("PHONE_DATED_ROLE_FACTS", "PHONE_SCORE_STT_AWARE")


def _env(env: Mapping[str, str] | None) -> Mapping[str, str]:
    return os.environ if env is None else env


def requested(env: Mapping[str, str] | None = None) -> dict[str, bool]:
    """Each child's OWN switch as configured (master not applied)."""
    source = _env(env)
    return {name: switch_on(source.get(name)) for name in CHILD_NAMES}


def _rule_id(child: Child, prerequisite: str) -> str:
    by_name = {item.name: item for item in CHILDREN}
    return f"{child.slice_id.lower()}_requires_{by_name[prerequisite].slice_id.lower()}"


def profile_violations(env: Mapping[str, str] | None = None) -> tuple[str, ...]:
    """Rule ids of every dependency a master-ON profile breaks (empty = supported).

    A child requested ON whose prerequisite is requested OFF is outside the
    supported surgical-OFF set, whether the rule is enforced in code (the child
    stays inert) or only by the operator profile."""
    source = _env(env)
    if not switch_on(source.get(MASTER)):
        return ()
    asked = requested(source)
    violations = []
    for child in CHILDREN:
        if not asked[child.name]:
            continue
        for prerequisite in child.requires + child.profile_requires:
            if not asked[prerequisite]:
                violations.append(_rule_id(child, prerequisite))
    return tuple(violations)


def supported_surgical_off(child_name: str) -> tuple[str, ...]:
    """The children a dependency-safe surgical OFF of ``child_name`` turns off
    (the child itself first, then every dependent, transitively)."""
    if child_name not in CHILD_NAMES:
        raise KeyError(child_name)
    off = [child_name]
    changed = True
    while changed:
        changed = False
        for child in CHILDREN:
            if child.name in off:
                continue
            if any(p in off for p in child.requires + child.profile_requires):
                off.append(child.name)
                changed = True
    return tuple(off)


def fingerprint(env: Mapping[str, str] | None = None) -> str:
    """A short non-secret fingerprint of the configured bundle profile.

    Canonical text = sorted ``NAME=value`` lines: master and children as
    normalized ``on`` / ``off``, configuration values trimmed (default only
    when UNSET: a set-but-empty value is recorded as empty, because the
    readers treat it as an invalid profile, e.g. phone_tts falls back to v3,
    so it must never print the expected fingerprint). The release tool
    computes the same value from a profile
    file, so the operator can match a running worker to the profile applied.
    Grouped hex (``xxxx-xxxx-xxxx-xxxx``) so the logger keeps it."""
    source = _env(env)
    lines = [f"{MASTER}={'on' if switch_on(source.get(MASTER)) else 'off'}"]
    lines += [f"{name}={'on' if switch_on(source.get(name)) else 'off'}" for name in CHILD_NAMES]
    for name, default in CONFIG_DEFAULTS:
        raw = source.get(name)
        lines.append(f"{name}={default if raw is None else str(raw).strip()}")
    digest = hashlib.sha256(("\n".join(sorted(lines)) + "\n").encode("utf-8")).hexdigest()[:16]
    return "-".join(digest[index:index + 4] for index in range(0, 16, 4))


@dataclass(frozen=True)
class StartupReport:
    status: str  # bundle_off | bundle_on | unsupported_profile
    master: bool
    requested_count: int
    effective_count: int
    violations: tuple[str, ...]
    #: children requested ON that the running code does not make effective
    inert: tuple[str, ...]
    fingerprint: str


def startup_report(
    effective: Mapping[str, bool], env: Mapping[str, str] | None = None,
) -> StartupReport:
    """Content-free start-up check of the configured profile.

    ``effective`` maps every child name to what the worker's real readers
    report (the caller builds it, so this module never imports the worker).
    Master OFF: ``bundle_off`` and nothing may be effective. Master ON with a
    broken dependency: ``unsupported_profile`` with the rule ids."""
    source = _env(env)
    missing = [name for name in CHILD_NAMES if name not in effective]
    if missing:
        raise KeyError("effective map lacks " + ",".join(missing))
    master = switch_on(source.get(MASTER))
    asked = requested(source)
    violations = profile_violations(source)
    effective_on = tuple(name for name in CHILD_NAMES if effective[name])
    inert = tuple(name for name in CHILD_NAMES if asked[name] and not effective[name])
    if master:
        # A child the operator asked for that the code keeps inert for a
        # reason no dependency rule names (S04 without the continuation
        # router, say) is not the qualified profile either.
        explained = {rule.split("_requires_")[0] for rule in violations}
        slice_of = {child.name: child.slice_id.lower() for child in CHILDREN}
        violations += tuple(
            f"{slice_of[name]}_inert" for name in inert if slice_of[name] not in explained)
    if not master and effective_on:
        # Defensive: master OFF must override every child.
        violations += ("master_off_leak",)
    if violations:
        status = "unsupported_profile"
    elif not master:
        status = "bundle_off"
    else:
        status = "bundle_on"
    return StartupReport(
        status=status, master=master, requested_count=sum(asked.values()),
        effective_count=len(effective_on), violations=violations, inert=inert,
        fingerprint=fingerprint(source),
    )
