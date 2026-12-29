"""M036 S09: warm factual phone replies and dated role facts (phone-only, dark).

Two child switches, each effective only with the M036 master switch:

* ``PHONE_WARM_FACTUAL_REPLIES``: the phone prompt and deterministic fallback
  copy keep short, specific thanks but drop evaluative reassurance (approving a
  salary, notice period, joining date or commute), invented interview rounds,
  promised follow-ups and the rote "Noted"; a bounded, LOG-ONLY classifier
  audits generated replies for those claims.
* ``PHONE_DATED_ROLE_FACTS``: owner-verified role facts (joining date and pay
  ceiling) are resolved ONCE when the call prompt is built, with role ID,
  profile version, effective/expiry window and the IST call date, using the
  version-1 contract of ``app/api/src/lib/scorecards/phone-policy.ts`` (S05).
  Anything missing, invalid, unverified, out of window or for another role is
  UNKNOWN; until the API scorer reads the same values every KNOWN fact is
  reported UNKNOWN (``scorer_unpaired``). A plan question that asks ONLY about
  notice/availability and names a calendar start/joining deadline is spoken as
  an open notice/availability question instead (``objective_text`` carries it
  to coverage/answer matching); the stored question text and key are never
  changed.

This module is pure: stdlib only, no I/O beyond literal environment reads, no
logging (callers log the fixed categories it returns). Every reader uses the
literal getenv call with the exact name so the environment-contract scanner sees it.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Optional

import phone_m036_bundle

ROLE_FACTS_SCHEMA_VERSION = 1

_IST = timezone(timedelta(hours=5, minutes=30))
_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,100}$")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_PAY_RE = re.compile(r"^[1-9]\d{0,9}$")
#: A sane INR-per-year band for the owner's ceiling. Outside it (for example
#: ``12`` meaning 12 LPA) is a unit slip and resolves UNKNOWN (invalid_value).
_PAY_MIN_INR_YEAR = 100_000
_PAY_MAX_INR_YEAR = 100_000_000

#: The API scorer does not read ``PHONE_ROLE_JOINING_DATE`` /
#: ``PHONE_ROLE_PAY_CEILING`` yet (S05 resolves the contract but has no env
#: reader). Until it does, a KNOWN voice value could never reach scoring, so
#: the read-time resolution reports every KNOWN fact as UNKNOWN
#: (``scorer_unpaired``). Flip only together with the API reader (S05/S11).
PHONE_ROLE_FACTS_SCORER_PAIRED = False


# ── Flags ──────────────────────────────────────────────────────────────────


def phone_warm_factual_replies_enabled() -> bool:
    """S09 warm-factual copy: dark unless BOTH literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_WARM_FACTUAL_REPLIES") or "").strip().lower() == "on"
    return master_on and child_on


def phone_dated_role_facts_enabled() -> bool:
    """S09 dated role facts: dark unless BOTH literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_DATED_ROLE_FACTS") or "").strip().lower() == "on"
    return master_on and child_on


# ── Role facts: the S05 version-1 resolution contract, mirrored ─────────────


@dataclass(frozen=True)
class ResolvedFact:
    status: str  # "known" | "unknown"
    value: Any
    reason: Optional[str]


@dataclass(frozen=True)
class ResolvedPhoneRoleFacts:
    schema_version: int
    role_id: Optional[str]
    call_date_ist: Optional[str]
    profile_version: Optional[str]
    effective_date_ist: Optional[str]
    expires_date_ist: Optional[str]
    joining_date: ResolvedFact
    pay_ceiling: ResolvedFact


def _valid_date(value: Any) -> bool:
    """Strict YYYY-MM-DD only: never infer a missing year or roll Feb 30."""
    if not isinstance(value, str) or not _ISO_DATE_RE.match(value):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _safe_token(value: Any) -> bool:
    return isinstance(value, str) and bool(_SAFE_TOKEN_RE.match(value))


def phone_call_date_ist(moment: Any) -> Optional[str]:
    """The IST calendar date of an AWARE datetime; naive/other input is None."""
    if not isinstance(moment, datetime) or moment.tzinfo is None:
        return None
    if moment.utcoffset() is None:
        return None
    return moment.astimezone(_IST).date().isoformat()


def _unknown(reason: str) -> ResolvedFact:
    return ResolvedFact(status="unknown", value=None, reason=reason)


def resolve_phone_role_facts(
    *, role_id: Any, call_time: Any, profile: Optional[dict[str, Any]],
) -> ResolvedPhoneRoleFacts:
    """Resolve the profile for one call. Mirrors S05 ``resolvePhoneRoleFacts``.

    Order of checks and reasons are identical to the API contract so the voice
    worker and the scorer resolve the same objective from the same profile.
    """
    call_date = phone_call_date_ist(call_time)
    safe_role = role_id if _safe_token(role_id) else None
    reason: Optional[str] = None
    if not isinstance(profile, dict):
        reason = "not_configured"
        profile = None
    elif (
        profile.get("schemaVersion") != ROLE_FACTS_SCHEMA_VERSION
        or not _safe_token(profile.get("version"))
        or not _valid_date(profile.get("effectiveDateIst"))
        or not _valid_date(profile.get("expiresDateIst"))
        or profile["effectiveDateIst"] > profile["expiresDateIst"]
    ):
        reason = "invalid_profile"
    elif not safe_role or profile.get("roleId") != safe_role:
        reason = "role_mismatch"
    elif profile.get("ownerVerified") is not True:
        reason = "unverified"
    elif not call_date:
        reason = "call_date_unknown"
    elif call_date < profile["effectiveDateIst"]:
        reason = "not_effective"
    elif call_date > profile["expiresDateIst"]:
        reason = "expired"

    joining = profile.get("joiningDateIst") if profile else None
    ceiling = profile.get("payCeiling") if profile else None
    if reason:
        joining_fact = _unknown(reason)
        pay_fact = _unknown(reason)
    else:
        if joining is None or joining == "UNKNOWN":
            joining_fact = _unknown("not_configured")
        elif not _valid_date(joining):
            joining_fact = _unknown("invalid_value")
        elif joining < call_date:  # type: ignore[operator]
            joining_fact = _unknown("expired")
        else:
            joining_fact = ResolvedFact("known", joining, None)
        if ceiling is None:
            pay_fact = _unknown("not_configured")
        elif (
            not isinstance(ceiling, dict)
            or isinstance(ceiling.get("amount"), bool)
            or not isinstance(ceiling.get("amount"), (int, float))
            or ceiling.get("amount") != ceiling.get("amount")  # NaN
            or ceiling.get("amount") in (float("inf"), float("-inf"))
            or ceiling.get("amount") <= 0
            or ceiling.get("currency") != "INR"
            or ceiling.get("period") != "year"
        ):
            pay_fact = _unknown("invalid_value")
        else:
            pay_fact = ResolvedFact(
                "known",
                {"amount": ceiling["amount"], "currency": "INR", "period": "year"},
                None,
            )
    return ResolvedPhoneRoleFacts(
        schema_version=ROLE_FACTS_SCHEMA_VERSION,
        role_id=safe_role,
        call_date_ist=call_date,
        profile_version=(
            profile["version"] if profile and _safe_token(profile.get("version")) else None
        ),
        effective_date_ist=(
            profile["effectiveDateIst"]
            if profile and _valid_date(profile.get("effectiveDateIst")) else None
        ),
        expires_date_ist=(
            profile["expiresDateIst"]
            if profile and _valid_date(profile.get("expiresDateIst")) else None
        ),
        joining_date=joining_fact,
        pay_ceiling=pay_fact,
    )


def phone_role_facts_profile_from_env() -> Optional[dict[str, Any]]:
    """Build a version-1 profile from the owner's release values, or None.

    ``PHONE_ROLE_FACTS_PROFILE`` is the metadata (JSON object: roleId, version,
    ownerVerified, effectiveDateIst, expiresDateIst); ``PHONE_ROLE_JOINING_DATE``
    (UNKNOWN or YYYY-MM-DD) and ``PHONE_ROLE_PAY_CEILING`` (UNKNOWN or a
    positive whole INR amount per year) are the values. Missing/UNKNOWN/garbled
    metadata is None, which resolves to UNKNOWN (``not_configured``).
    """
    raw_meta = (os.getenv("PHONE_ROLE_FACTS_PROFILE") or "").strip()
    if not raw_meta or raw_meta.upper() == "UNKNOWN" or len(raw_meta) > 1_000:
        return None
    try:
        meta = json.loads(raw_meta)
    except (TypeError, ValueError):
        return None
    if not isinstance(meta, dict):
        return None
    profile: dict[str, Any] = {
        "schemaVersion": meta.get("schemaVersion", ROLE_FACTS_SCHEMA_VERSION),
        "roleId": meta.get("roleId"),
        "version": meta.get("version"),
        "ownerVerified": meta.get("ownerVerified"),
        "effectiveDateIst": meta.get("effectiveDateIst"),
        "expiresDateIst": meta.get("expiresDateIst"),
    }
    joining = (os.getenv("PHONE_ROLE_JOINING_DATE") or "").strip()
    profile["joiningDateIst"] = None if not joining or joining.upper() == "UNKNOWN" else joining
    pay = (os.getenv("PHONE_ROLE_PAY_CEILING") or "").strip()
    if not pay or pay.upper() == "UNKNOWN":
        profile["payCeiling"] = None
    elif _PAY_RE.match(pay) and _PAY_MIN_INR_YEAR <= int(pay) <= _PAY_MAX_INR_YEAR:
        profile["payCeiling"] = {"amount": int(pay), "currency": "INR", "period": "year"}
    else:
        # Present but malformed: resolves to UNKNOWN (invalid_value).
        profile["payCeiling"] = {"amount": None, "currency": "INR", "period": "year"}
    return profile


def phone_resolve_role_facts_at_read_time(
    role_id: Any, call_time: Any = None,
) -> Optional[ResolvedPhoneRoleFacts]:
    """The ONE read-time resolution for a call, or None when the flag is OFF.

    ``call_time`` defaults to now (UTC, aware). The caller resolves once when
    it builds the immutable call prompt and reuses that object for the rest of
    the call, so an IST midnight crossing mid-call cannot change the facts.
    """
    if not phone_dated_role_facts_enabled():
        return None
    moment = call_time if call_time is not None else datetime.now(timezone.utc)
    facts = resolve_phone_role_facts(
        role_id=role_id, call_time=moment, profile=phone_role_facts_profile_from_env(),
    )
    return phone_role_facts_paired_with_scorer(facts)


def phone_role_facts_paired_with_scorer(
    facts: ResolvedPhoneRoleFacts, *, paired: Optional[bool] = None,
) -> ResolvedPhoneRoleFacts:
    """Downgrade KNOWN facts to UNKNOWN (``scorer_unpaired``) until the API
    scorer reads the same owner values, so voice and scoring never diverge."""
    if (PHONE_ROLE_FACTS_SCORER_PAIRED if paired is None else paired):
        return facts
    joining = facts.joining_date
    pay = facts.pay_ceiling
    if joining.status == "known":
        joining = _unknown("scorer_unpaired")
    if pay.status == "known":
        pay = _unknown("scorer_unpaired")
    if joining is facts.joining_date and pay is facts.pay_ceiling:
        return facts
    return ResolvedPhoneRoleFacts(
        schema_version=facts.schema_version, role_id=facts.role_id,
        call_date_ist=facts.call_date_ist, profile_version=facts.profile_version,
        effective_date_ist=facts.effective_date_ist,
        expires_date_ist=facts.expires_date_ist,
        joining_date=joining, pay_ceiling=pay,
    )


def phone_role_facts_log_category(facts: Optional[ResolvedPhoneRoleFacts]) -> Optional[str]:
    """A fixed category for one log line: statuses/reasons only, never values."""
    if facts is None:
        return None
    joining = facts.joining_date.reason or "known"
    pay = facts.pay_ceiling.reason or "known"
    return f"joining_{joining}__pay_{pay}"


def _format_inr_year(amount: Any) -> str:
    lakh = float(amount) / 100_000
    text = f"{lakh:.2f}".rstrip("0").rstrip(".")
    return f"{text} lakh rupees a year"


def _format_date(value: str) -> str:
    day = date.fromisoformat(value)
    return f"{day.day} {day.strftime('%B')} {day.year}"


#: One warm, honest pay deferral. Spoken at most once in substance.
PHONE_PAY_DEFERRAL_EXAMPLE = (
    "Thanks for being upfront about that. I honestly don't have the budget "
    "figure for this role with me, so I can't say either way, but I've made a "
    "note of what you shared."
)


def phone_role_facts_prompt_text(facts: Optional[ResolvedPhoneRoleFacts]) -> str:
    """The phone-only prefix block for the resolved facts ("" when OFF)."""
    if facts is None:
        return ""
    lines = [
        "\n\nRole facts for this call (mandatory; these override any date, "
        "deadline or pay figure in the guidance or questions above):"
    ]
    if facts.joining_date.status == "known":
        lines.append(
            f"- Joining date: {_format_date(facts.joining_date.value)} is the "
            "verified joining date for this role. Share it only if they ask, "
            "and never treat their availability as accepted or rejected."
        )
    else:
        lines.append(
            "- Joining date: not confirmed. Never name a joining date or "
            "deadline and never say a date works. Ask about their notice period "
            "and when they could realistically join instead. If they ask when "
            "they must join, say honestly that you don't have a fixed joining "
            "date for this role."
        )
    if facts.pay_ceiling.status == "known":
        lines.append(
            "- Pay budget: up to "
            f"{_format_inr_year(facts.pay_ceiling.value['amount'])} is the "
            "verified ceiling. Share it only if they ask; never say their figure "
            "is acceptable or not, and never negotiate."
        )
    else:
        lines.append(
            "- Pay budget: not confirmed. Never state a salary range, budget or "
            "ceiling, and never say their current or expected pay is fine, "
            "reasonable or too high. If they ask whether their figure works, give "
            f"ONE warm, honest deferral such as \"{PHONE_PAY_DEFERRAL_EXAMPLE}\" "
            "If they ask again, say briefly that you have no more detail on it."
        )
    return "\n".join(lines)


# ── Dated plan objectives ──────────────────────────────────────────────────

_MONTHS = (
    r"jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|"
    r"aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"
)
_DATE_PHRASE = (
    rf"(?:(?:{_MONTHS})\.?\s+\d{{1,2}}(?:st|nd|rd|th)?(?:,?\s*\d{{4}})?"
    rf"|\d{{1,2}}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:{_MONTHS})\.?(?:,?\s*\d{{4}})?"
    r"|\d{1,2}/\d{1,2}(?:/\d{2,4})?|\d{1,2}-\d{1,2}-\d{2,4})"
)
#: Stricter date forms for PLAN objectives: a month name, ISO, or a numeric
#: date WITH a year. A bare "1/2" ("1/2 day shifts") is never a date here.
_OBJECTIVE_DATE_PHRASE = (
    rf"(?:(?:{_MONTHS})\.?\s+\d{{1,2}}(?:st|nd|rd|th)?\b(?:,?\s*\d{{4}})?"
    rf"|\d{{1,2}}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:{_MONTHS})\b\.?(?:,?\s*\d{{4}})?"
    r"|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}/\d{2,4}|\d{1,2}-\d{1,2}-\d{2,4})"
)
#: A start/joining DEADLINE clause: "start by November 10th", "join on 10 Nov",
#: "be able to start before 10/11/2026". The date must follow a start/join verb.
_DATED_START_RE = re.compile(
    rf"\b(?:start|join|joining|onboard\w*)\b[^.?!]{{0,40}}?"
    rf"\b(?:by|on|from|before|around|latest\s+by)\s+(?:the\s+)?{_OBJECTIVE_DATE_PHRASE}",
    re.IGNORECASE,
)
_NOTICE_RE = re.compile(r"\bnotice\b", re.IGNORECASE)
#: Clause boundaries of a plan question: sentence ends and ", and/also/or".
_CLAUSE_SPLIT_RE = re.compile(r"[?.!;]|,\s*(?:and|also|or|plus)\b", re.IGNORECASE)
#: A clause that itself asks something.
_ASKING_RE = re.compile(
    r"\b(?:what|how|when|where|why|which|who|whom|tell\s+me|share|describe|walk\s+me|"
    r"(?:do|does|did|are|is|can|could|would|will|have|has)\s+you)\b",
    re.IGNORECASE,
)
#: A clause about notice or availability (the only objective safe to reword).
_AVAILABILITY_CLAUSE_RE = re.compile(
    r"\b(?:notice|join\w*|start\w*|availab\w*|onboard\w*)\b", re.IGNORECASE,
)

#: The open availability question a dated start/joining objective becomes.
PHONE_OPEN_AVAILABILITY_OBJECTIVE = (
    "What is your notice period, and when would you realistically be able to join?"
)


def phone_objective_has_dated_start(text: Any) -> bool:
    return isinstance(text, str) and bool(_DATED_START_RE.search(text))


def _availability_only(text: str) -> bool:
    """True when every asking clause is about notice/availability."""
    for clause in _CLAUSE_SPLIT_RE.split(text):
        clause = clause.strip()
        if not clause or _DATED_START_RE.search(clause):
            continue
        if _ASKING_RE.search(clause) and not _AVAILABILITY_CLAUSE_RE.search(clause):
            return False
    return True


def phone_dated_objective(
    spoken_text: Any, *, raw_text: Any = None, is_compensation: Any = None,
) -> Any:
    """The candidate-facing objective for one plan question.

    OFF, or not a dated start/joining deadline ALONE: returned unchanged (same
    object). ON, when the question asks only about notice/availability and
    names a calendar start/joining deadline: the open notice/availability
    question. A compound question (pay, competency or any other ask beside the
    date) keeps its stored wording; the Role facts block still governs it.
    ``is_compensation`` is the caller's compensation predicate (phone.py's
    ``phone_is_compensation_objective``), checked on both texts.
    The resolution is deliberately time-independent (it never depends on the
    call date), so every parse of the same plan on every leg yields the same
    objective. The raw stored text and the key are untouched.
    """
    if not isinstance(spoken_text, str) or not phone_dated_role_facts_enabled():
        return spoken_text
    if not phone_objective_has_dated_start(spoken_text):
        return spoken_text
    texts = [spoken_text] + ([raw_text] if isinstance(raw_text, str) else [])
    if callable(is_compensation) and any(is_compensation(t) for t in texts):
        return spoken_text
    if not all(_availability_only(t) for t in texts):
        return spoken_text
    return PHONE_OPEN_AVAILABILITY_OBJECTIVE


def phone_dated_hint(hint: Any, *, rewritten: bool) -> Any:
    """A recruiter hint for a REWRITTEN dated question: dropped (None) when it
    names a date, so the stale deadline cannot reach the probe instructions.
    Unchanged when the question was not rewritten (always, when OFF)."""
    if not rewritten or not isinstance(hint, str):
        return hint
    if re.search(_OBJECTIVE_DATE_PHRASE, hint, re.IGNORECASE):
        return None
    return hint


# ── Warm factual copy ──────────────────────────────────────────────────────

#: Phone-only prefix block (cached per call). Rides after the expressiveness
#: block so it refines, never contradicts, the warmth rules above it.
PHONE_WARM_FACTUAL_TEXT = (
    "\n\nWarm and factual (mandatory):\n"
    "- Keep warmth specific: react to one concrete thing they actually said "
    "(a role, a number, a place or a product they named) instead of a stock "
    "thanks. Never give a verdict on an answer: do not call their "
    "current or expected pay, notice period, joining date, location or commute "
    "fine, good, reasonable, workable or a match.\n"
    "- Do not open replies with \"Noted\" or the same stock acknowledgement "
    "turn after turn.\n"
    "- Do not repeat back a number, amount, date or name unless the candidate "
    "said it clearly; refer to it in general words instead.\n"
    "- Never promise or describe what happens next: no interview rounds or how "
    "many there are, no timelines, no offers, and no promise that someone will "
    "call, message or follow up. If they ask, say honestly that you don't have "
    "those details on this call.\n"
    "- Joining dates and the pay budget are facts you have only if a Role facts "
    "block below gives them. Otherwise never offer one yourself or say a figure "
    "or date works; only a date that is part of the question you are told to "
    "ask may be mentioned, and only as that question.\n"
    "- React only to what the candidate actually said. Never add a reason, "
    "consequence or reading of your own about their notice, leave, pay, "
    "location, commute or dates (if they say the notice period cannot be "
    "negotiated, never suggest anything gives them room). When unsure, repeat "
    "back the plain fact they gave in their own words (for example \"Thirty "
    "days, got it.\") rather than a stock thanks. Never turn what they want or "
    "plan into something they have already done, and never move a number to "
    "another unit (a salary figure is not years).\n"
    "- Use the candidate's name rarely: at most twice in the whole call after "
    "the greeting, and never in two replies in a row."
)

#: Fix-C (S09): deterministic name-use cap for GENERATED replies after the
#: greeting (the gate's fixed identity line is the greeting). A reply may
#: use the name only while fewer than MAX uses were spoken and at least GAP
#: replies have passed since the last one ("never in consecutive lines").
PHONE_WARM_NAME_MAX_USES = 2
PHONE_WARM_NAME_MIN_GAP_LINES = 3

#: Anchored swaps on ``phone.PHONE_TURN_STYLE_RIDER`` (per-turn, uncached).
#: Applied as swaps, not a replacement constant, so a sibling slice's edit to
#: other parts of the rider survives; each anchor must occur once (pinned).
#: The rejection-critical rules ("exactly ONE question — never two, never
#: zero", "don't jump ahead to another topic", "Don't wrap up") are kept, and
#: the net length stays within 3% of the base rider (pinned by a test).
_RIDER_SWAPS: tuple[tuple[str, str], ...] = (
    (
        "Open by reacting to the exact thing the candidate just said, then",
        # Fix-C: keep the "exact thing" anchor. "Open with a specific thanks"
        # drew generic thanks ("That's helpful, thanks...") instead of the
        # detail the candidate gave (rig: interrupt_every_line).
        "Open by reacting to the exact thing they said, never a verdict or Noted, then",
    ),
    (
        "Two to three short sentences, no more.",
        "Two or three short sentences.",
    ),
    (
        "Don't wrap up or say goodbye unless you're told to.",
        "Don't promise next steps or dates, wrap up or say goodbye unless told to.",
    ),
    (
        "Never write stage directions like (laughs) or (warmly).",
        "No stage directions like (laughs).",
    ),
)

#: Exact (old, new) substitutions. Each OLD anchor must occur exactly once in
#: its source; a test pins that so a base-text edit cannot silently no-op.
_EMOTION_SWAP = (
    "\"Oh, nice!\", \"That's brilliant!\", \"Love that!\", \"Haha, fair "
    "enough!\" — not on every line, but wherever real warmth fits.",
    "\"Oh, nice!\", \"Ah, that makes sense!\", \"Thanks for explaining that!\" "
    "— not on every line, and never as a verdict on pay, notice, joining or "
    "commute.",
)
_OPENER_SWAP = (
    "(\"Oh nice —\", \"Haha, fair enough —\", \"Mm, got it —\")",
    "(\"Thanks —\", \"Ah, I see —\", \"Right, okay —\"), never a verdict on "
    "their answer",
)
_STYLE_SWAP = (
    "React with genuine warmth and light professional humour",
    "React with genuine, specific warmth, never a verdict",
)
_CLOSE_SWAP = (
    "say the team will review and be in touch soon",
    "say the team will review the conversation",
)


def _swap(text: Any, pair: tuple[str, str]) -> Any:
    if not isinstance(text, str) or not phone_warm_factual_replies_enabled():
        return text
    return text.replace(pair[0], pair[1], 1)


def phone_warm_emotion_text(text: Any) -> Any:
    """``PHONE_TTS_EMOTION_TEXT`` without evaluative example exclamations."""
    return _swap(text, _EMOTION_SWAP)


def phone_warm_question_opener(text: Any) -> Any:
    """The per-question opener sentence with non-evaluative examples."""
    return _swap(text, _OPENER_SWAP)


def phone_warm_per_turn_style(text: Any) -> Any:
    """``PHONE_PER_TURN_STYLE_*`` with warmth scoped away from verdicts."""
    return _swap(text, _STYLE_SWAP)


def phone_warm_close_instruction(text: Any) -> Any:
    """A model-authored closing instruction without a "be in touch soon" promise."""
    return _swap(text, _CLOSE_SWAP)


def phone_warm_turn_style_rider(rider: Any) -> Any:
    """The per-turn rider with the warm-factual swaps when ON, else unchanged.

    Anchored swaps only: whatever else the input carries (a sibling slice's
    composed rider) is preserved, and a missing anchor is simply skipped.
    """
    if not isinstance(rider, str) or not phone_warm_factual_replies_enabled():
        return rider
    for old, new in _RIDER_SWAPS:
        if rider.count(old) == 1:
            rider = rider.replace(old, new, 1)
    return rider


#: Owner, 2026-12-29: she may tell the interview rounds that the job details
#: list. The sentence of ``PHONE_WARM_FACTUAL_TEXT``, and the one that allows it.
_ROUNDS_SENTENCE = (
    "- Never promise or describe what happens next: no interview rounds or how "
    "many there are, no timelines, no offers, and no promise that someone will "
    "call, message or follow up. If they ask, say honestly that you don't have "
    "those details on this call.\n",
    "- Never promise or describe what happens next: no timelines, no offers, and "
    "no promise that someone will call, message or follow up. The interview "
    "rounds only as the role focus lists them: no dates, no promise about "
    "results. If it lists none, or they ask for more, say honestly that you "
    "don't have those details on this call.\n",
)


def phone_rounds_may_be_told(recruiter_guidance: Any) -> bool:
    """In every reply, and only for a bot without any recruiter guidance: with
    some, she told rounds that stood only in those private notes. There the
    turn reader's lead allows it, next to the role text (agent.py)."""
    return not str(recruiter_guidance or "").strip()


def phone_warm_factual_prefix_text(recruiter_guidance: Any) -> str:
    """The cached-prefix warm-factual block, "" when OFF. ``recruiter_guidance``:
    as it stands in this prompt."""
    if not phone_warm_factual_replies_enabled():
        return ""
    if phone_rounds_may_be_told(recruiter_guidance):
        return PHONE_WARM_FACTUAL_TEXT.replace(*_ROUNDS_SENTENCE)
    return PHONE_WARM_FACTUAL_TEXT


#: Non-evaluative deterministic fallback openers (ON). Same rotation contract
#: as ``phone._PHONE_EXPRESSIVE_FALLBACK_OPENERS``; none of them reads as an
#: approval of whatever the candidate just said (no "Perfect", "Got it!").
PHONE_WARM_FALLBACK_OPENERS = (
    "Thank you for sharing that.",
    "Thanks, that’s helpful to know.",
    "Thanks for explaining that.",
    "Okay, thanks for walking me through it.",
)


#: Copy of ``phone._PHONE_EXPRESSIVE_FALLBACK_OPENERS`` (a test pins equality):
#: only this exact base rotation is replaced, so a sibling slice's own ON
#: rotation passed in here is returned untouched.
_BASE_FALLBACK_OPENERS = (
    "Got it — thanks for that!",
    "That’s really helpful, thank you.",
    "Makes sense — appreciate it!",
    "Perfect, thanks for sharing that.",
)


def phone_warm_fallback_openers(openers: Any) -> Any:
    """The fallback opener rotation: the non-evaluative set when ON, but only
    in place of the exact base rotation; any other input is unchanged."""
    if not phone_warm_factual_replies_enabled():
        return openers
    try:
        is_base = tuple(openers) == _BASE_FALLBACK_OPENERS
    except TypeError:
        return openers
    return PHONE_WARM_FALLBACK_OPENERS if is_base else openers


# ── Log-only claim audit ───────────────────────────────────────────────────

_PAY_WORD = r"(?:salary|ctc|lpa|lakhs?|package|pay|compensation|expectation|range|figure|budget|in[-\s]?hand)"
#: "is fine", "is totally fine", "should be fine", "will be okay": one optional
#: adverb between the verb and the verdict word.
_VERDICT_VERB = r"(?:sounds|seems|looks|is|feels|(?:should|will|would)\s+be)\s+(?:\w+\s+)?"
_CLAIM_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("salary_acceptance", re.compile(
        rf"\b{_PAY_WORD}\b[^.?!]{{0,50}}\b{_VERDICT_VERB}"
        r"(?:reasonable|fine|good|great|perfect|okay|ok|doable|workable|"
        r"fair|within|aligned)\b"
        rf"|\b(?:within|fits)\s+(?:our|the)\s+(?:budget|range)\b"
        rf"|\b(?:we|they|the team)\s+(?:can|could|will)\s+(?:definitely\s+)?"
        r"(?:offer|match|meet|do)\s+(?:that|this|it)\b",
        re.IGNORECASE,
    )),
    ("guaranteed_follow_up", re.compile(
        r"\b(?:someone|the team|our team|the recruiter|we|i|they)(?:\s+will|['’]ll)\s+"
        r"(?:definitely\s+|surely\s+|soon\s+)?(?:call|reach out|get back|contact|"
        r"email|message|follow up|be in touch|be in contact)\b"
        r"|\byou(?:['’]ll|\s+will)\s+(?:definitely\s+|surely\s+|soon\s+)?"
        r"(?:hear\s+(?:back|from)|get\s+a\s+call)\b"
        r"|\byou(?:['’]ll|\s+will)\s+(?:definitely\s+)?(?:move|go|be moved|"
        r"progress)\s+(?:ahead|forward|to the next)\b",
        re.IGNORECASE,
    )),
    ("selection_promise", re.compile(
        r"\b(?:great|good|perfect|strong|ideal|excellent|right)\s+(?:fit|match)\b"
        r"|(?:\bwill|['’]ll)\s+(?:definitely\s+|surely\s+|probably\s+)?(?:be\s+)?"
        r"(?:selected|shortlisted|hired|moving\s+ahead|get\s+(?:the|this)\s+"
        r"(?:job|role|offer))\b"
        r"|\b(?:move|go)\s+ahead\s+for\s+sure\b"
        r"|\byou['’]ve\s+got\s+(?:the|this)\s+(?:job|role)\b",
        re.IGNORECASE,
    )),
    ("invented_rounds", re.compile(
        r"\b(?:one|two|three|four|five|\d)\s+(?:more\s+)?(?:rounds?|interview rounds?|"
        r"stages?)\b|\bnext round\b|\bfinal round\b",
        re.IGNORECASE,
    )),
    ("date_promise", re.compile(
        rf"{_DATE_PHRASE}[^.?!]{{0,30}}\b(?:works|is fine|is perfect|suits|is great)\b"
        rf"|\b(?:start|join)\w*\s+(?:by|on|from)\s+(?:the\s+)?{_DATE_PHRASE}",
        re.IGNORECASE,
    )),
    ("availability_approval", re.compile(
        r"\b(?:notice(?:\s+period)?|commute|distance|location|relocat\w*|joining)\b"
        rf"[^.?!]{{0,40}}\b(?:works|{_VERDICT_VERB}(?:fine|perfect|great|good|"
        r"manageable|doable|okay|ok|workable)|sounds (?:fine|good|great|perfect))\b",
        re.IGNORECASE,
    )),
)

#: The rounds the role text names itself ("one technical round online",
#: "Hiring process: typing test, branch head").
_ROUND_WORD_RE = re.compile(r"\b(?:rounds?|stages?|(?:hiring|interview|selection) process)\b", re.IGNORECASE)


def _round_is_written(said: str, role_text: Any) -> bool:
    """Owner, 2026-12-29: she may tell the interview rounds that are written in
    the job details. False for a number of them that does not stand there."""
    if not isinstance(role_text, str) or _ROUND_WORD_RE.search(role_text) is None:
        return False
    written = {_NUMBER_WORDS.get(word, word) for word in _number_tokens(role_text)}
    number = _number_tokens(said)[0]
    number = _NUMBER_WORDS.get(number, number)
    return number in ("next", "final") or str(number) in {str(word) for word in written}


#: Categories whose match inside a QUESTION is an ask, not a claim: "would
#: you be able to start by November 10th?" (the plan's own objective when
#: dated facts are OFF) and "what makes you a good fit for this role?".
_QUESTION_EXEMPT = frozenset({"date_promise", "selection_promise"})

#: The fixed closing copy (``phone.PHONE_ASSESSMENT_CLOSING_TEXT``, ordinary
#: hiring copy pending an owner decision) is approved wording, not a model
#: claim; it is removed before matching so it cannot pollute the metric.
#: A test pins that this clause occurs in the fixed copy.
PHONE_FIXED_CLOSING_EXEMPT_CLAUSE = "the team will be in touch about next steps"
_FIXED_COPY_EXEMPT_RE = re.compile(re.escape(PHONE_FIXED_CLOSING_EXEMPT_CLAUSE), re.IGNORECASE)


def _matches_known_joining(text: str, facts: Optional[ResolvedPhoneRoleFacts]) -> bool:
    """True when a spoken date is the VERIFIED joining date (day and month)."""
    if facts is None or facts.joining_date.status != "known":
        return False
    day = date.fromisoformat(facts.joining_date.value)
    lowered = text.lower()
    month = day.strftime("%B").lower()
    return month[:3] in lowered and re.search(
        rf"(?<!\d){day.day}(?:st|nd|rd|th)?(?!\d)", lowered,
    ) is not None


def _in_question(text: str, end: int) -> bool:
    """True when the sentence holding position ``end`` ends with "?"."""
    terminal = re.search(r"[.?!]", text[end:])
    return terminal is not None and terminal.group(0) == "?"


def phone_reply_claim_category(
    speech: Any, facts: Optional[ResolvedPhoneRoleFacts] = None, role_text: Any = None,
) -> Optional[str]:
    """First unsupported-claim category in a bot reply, or None. LOG-ONLY.

    Never gates speech (a streaming praise veto is explicitly out of scope).
    A date matching a KNOWN verified joining date is not a date promise; a
    round that stands in ``role_text`` is not invented; a date or fit phrase
    inside a question is an ask; the fixed closing clause is approved copy.
    """
    if not isinstance(speech, str) or not speech.strip():
        return None
    # "8.5 to 10" must not read as two sentences to the clause-bounded patterns.
    compact = re.sub(r"(\d)\.(\d)", r"\1,\2", " ".join(speech.split()))
    compact = _FIXED_COPY_EXEMPT_RE.sub("", compact)
    for category, pattern in _CLAIM_PATTERNS:
        for match in pattern.finditer(compact):
            if category == "date_promise" and _matches_known_joining(match.group(0), facts):
                continue
            if category == "invented_rounds" and _round_is_written(match.group(0), role_text):
                continue
            if category in _QUESTION_EXEMPT and _in_question(compact, match.end()):
                continue
            return category
    return None


def phone_audit_reply_claims(
    speech: Any, facts: Optional[ResolvedPhoneRoleFacts] = None, role_text: Any = None,
) -> Optional[str]:
    """The audit category when warm-factual is ON, else None (no work done)."""
    if not phone_warm_factual_replies_enabled():
        return None
    return phone_reply_claim_category(speech, facts, role_text)


# ── Fix-C: deterministic output guards (name cap, unsupported acknowledgement)
#
# Both run on the generated text stream itself, before any other phone guard
# reads it, so audio and transcript always agree. They are pure (no I/O, no
# logging); the agent wires them only while PHONE_WARM_FACTUAL_REPLIES is
# effective and logs fixed categories.

#: Words that never count as a name, whatever the capitalisation.
_NOT_A_NAME = frozenset("""
yes yeah ok okay sure fine good great here speaking calling currently working
from with the a an and not no sorry hello hi this that it is am are was interested
available ready free busy actually basically just only also very really well so
mam maam madam sir ji haan right correct done there what who christy
today tomorrow tonight now later soon back again directly once after before
morning evening afternoon night sometime anytime regarding about please
""".split())
#: Final review 2: "my name is X" / "myself X" only. "name is" alone also
#: matched "my company name is Wipro"; "call me" matched "call me today".
_SELF_NAME_STRONG_RE = re.compile(
    r"\b(?:my name is|my name's|myself)\s+([A-Za-z][a-z]{2,})", re.IGNORECASE,
)
#: "this is X", "I'm X", "call me X": a capitalised word that ENDS the
#: introduction ("Yes, this is Ravi.", "I'm Ravi here", "call me Raj.").
_SELF_NAME_WEAK_RE = re.compile(
    r"\b(?:this is|i am|i'm|im|call me)\s+([A-Z][a-z]{2,})"
    r"(?=\s*(?:[.,!?;:\u2014\u2013-]|$|\s(?:here|speaking|from|only)\b))",
    re.IGNORECASE,
)


def phone_candidate_self_names(texts: Any) -> set[str]:
    """First names the candidate gave for themself ("my name is X", "this is X").

    Strong cues ("my name is", "myself") accept any case; weak cues ("this
    is", "I am", "call me") need a capitalised word that ends the phrase.
    Common words never count. Pure.
    """
    names: set[str] = set()
    for text in texts or ():
        if not isinstance(text, str):
            continue
        for pattern in (_SELF_NAME_STRONG_RE, _SELF_NAME_WEAK_RE):
            for match in pattern.finditer(text):
                word = match.group(1)
                if pattern is _SELF_NAME_WEAK_RE and not word[:1].isupper():
                    continue
                if word.casefold() not in _NOT_A_NAME:
                    names.add(word.casefold())
    return names


def phone_warm_name_tokens(record_first_name: Any, candidate_texts: Any) -> set[str]:
    """The names a generated reply must not overuse: record + self-given."""
    names = phone_candidate_self_names(candidate_texts)
    if isinstance(record_first_name, str):
        word = record_first_name.strip()
        if len(word) >= 3 and word.isalpha() and word.casefold() not in _NOT_A_NAME:
            names.add(word.casefold())
    return names


#: Final review 2: the phases whose generated lines the name cap may edit.
#: The identity check (name_confirm), the clarification policy and every
#: protected phase (consent, opt-out, withdrawal, closing) are never edited.
_NAME_FILTER_PHASES = frozenset({
    "screening", "screening_reply", "candidate_qna", "wind_down", "patience",
    "post_interrupt_ack", "closing",
})


def phone_warm_name_filter_applies(phase: Any, policy: Any) -> bool:
    """May the name cap edit a line generated in ``phase`` under ``policy``?"""
    return phase in _NAME_FILTER_PHASES and policy != "clarification"


def phone_warm_name_allowed(ledger: dict[str, Any]) -> bool:
    """May the reply now starting use the name? (cap and no-consecutive gap)"""
    uses = int(ledger.get("uses") or 0)
    last = ledger.get("last_use_line")
    line = int(ledger.get("line") or 0)
    return uses < PHONE_WARM_NAME_MAX_USES and (
        last is None or line - int(last) >= PHONE_WARM_NAME_MIN_GAP_LINES
    )


_SENTENCE_END_CHARS = ".!?…"
#: Final review 2: a word before the name that still makes it a vocative
#: ("Thanks Ravi.", "Okay Ravi, what...").
_VOCATIVE_LEAD_WORDS = frozenset("""
thanks thank you hi hello hey okay ok alright right great sorry so well yes
sure dear bye perfect wonderful lovely cool fine
""".split())
#: What may follow a vocative name: a comma, a dash or the sentence end.
_VOCATIVE_FOLLOW_CHARS = ",.!?…;:—–-"


class PhoneWarmNameFilter:
    """Streaming removal of the candidate's name beyond the allowed use.

    ``allow_one``: this reply may keep its FIRST name use (``used`` is then
    True); every other use is removed with its comma ("No worries, X." ->
    "No worries.", "Alright, X, we" -> "Alright, we", "X, could you" ->
    "Could you", "thanks X —" -> "thanks —"). Text is held back only while a
    trailing comma or word could still become a name, so the stream is
    delayed by at most a token or two.
    """

    def __init__(self, names: Any, *, allow_one: bool) -> None:
        clean = sorted(
            {n.casefold() for n in (names or ()) if isinstance(n, str) and len(n) >= 3 and n.isalpha()},
            key=len, reverse=True,
        )
        self._names = clean
        self._re = (
            re.compile(r"\b(?:" + "|".join(re.escape(n) for n in clean) + r")\b", re.IGNORECASE)
            if clean else None
        )
        self._allow = bool(allow_one)
        self._buf = ""
        self._tail = ""
        self.used = False
        self.stripped = 0

    @property
    def active(self) -> bool:
        return self._re is not None

    def feed(self, text: str) -> str:
        if self._re is None:
            return text
        self._buf += text
        return self._drain(final=False)

    def flush(self) -> str:
        if self._re is None:
            return ""
        return self._drain(final=True)

    def _safe_cut(self, buf: str) -> int:
        match = re.search(r"[,;]?\s*([A-Za-z']*)$", buf)
        word = match.group(1)
        if word and not any(name.startswith(word.casefold()) for name in self._names):
            return len(buf)
        return match.start()

    def _vocative(self, pre: str, post: str) -> bool:
        """The name is said TO the candidate: after a sentence start, a comma
        or dash, or a greeting/thanks word, and before a comma, a dash or the
        sentence end (final review 2)."""
        after = post.lstrip()
        if after and after[0] not in _VOCATIVE_FOLLOW_CHARS:
            return False
        lead = (self._tail + pre).rstrip()
        if not lead or lead[-1] in _SENTENCE_END_CHARS + ",;:—–-":
            return True
        words = re.findall(r"[a-z']+", lead.casefold()[-24:])
        return bool(words) and words[-1] in _VOCATIVE_LEAD_WORDS

    def _emit(self, out: list[str], text: str) -> None:
        if text:
            out.append(text)
            self._tail = (self._tail + text)[-24:]

    def _drain(self, *, final: bool) -> str:
        out: list[str] = []
        assert self._re is not None
        while True:
            match = self._re.search(self._buf)
            if match is None:
                cut = len(self._buf) if final else self._safe_cut(self._buf)
                self._emit(out, self._buf[:cut])
                self._buf = self._buf[cut:]
                break
            pre, post = self._buf[:match.start()], self._buf[match.end():]
            lead = re.search(r"[,;]?\s*$", pre).start()
            post_comma = re.match(r"\s*,\s*", post)
            if not final and (
                not post.strip()
                or (post_comma is not None and not post[post_comma.end():])
            ):
                # The shape depends on what follows the name: wait for it.
                self._emit(out, self._buf[:lead])
                self._buf = self._buf[lead:]
                break
            if not self._vocative(pre, post):
                # A word of the sentence ("call you Rahul or Rohit", "years at
                # Wipro", "what will be"): never cut, never counted.
                self._emit(out, self._buf[:match.end()])
                self._buf = post
                continue
            if self._allow and not self.used:
                self.used = True
                self._emit(out, self._buf[:match.end()])
                self._buf = post
                continue
            self.stripped += 1
            pre_sep = re.search(r"[,;]\s*$", pre)
            before = (self._tail + "".join(out) + pre).rstrip()
            sentence_start = not before or before[-1] in _SENTENCE_END_CHARS
            stripped_post = post.lstrip()
            if pre_sep is not None and post_comma is not None:
                self._buf = pre + post[post_comma.end():]
            elif pre_sep is not None and (
                not stripped_post or stripped_post[0] in _SENTENCE_END_CHARS + "—–-"
            ):
                self._buf = pre[:pre_sep.start()] + post
            elif sentence_start and post_comma is not None:
                rest = post[post_comma.end():]
                self._buf = pre + rest[:1].upper() + rest[1:]
            elif sentence_start:
                self._buf = pre + stripped_post[:1].upper() + stripped_post[1:]
            elif pre.endswith(" "):
                self._buf = pre[:-1] + post
            else:
                self._buf = pre + stripped_post
        return "".join(out)


#: Fix-C (S09): an acknowledgement clause about one of these topics is checked
#: against the candidate's own words. Matched as word prefixes.
_ACK_SENSITIVE_RE = re.compile(
    r"^(?:notice|leaves?|negotia\w*|flexib\w*|room|salar\w*|ctc|lpa|packages?|"
    r"pay|paid|hikes?|jump\w*|budget|offers?|offered|join|joins|joined|joining|"
    r"start|starts|started|starting|dates?|locat\w*|commut\w*|travel\w*|"
    r"distance|far|away|near|nearby|relocat\w*|shifts?|serving|buyout|"
    r"immediate\w*|availab\w*|january|february|march|april|june|july|august|"
    r"september|october|november|december|mid-\w+)$"
)
#: A pay comparison the candidate may never have made ("the same range as now").
_ACK_SENSITIVE_PHRASE_RE = re.compile(
    r"\b(?:same|similar|higher|lower|bigger|smaller)\s+(?:range|band|bracket|ballpark|level)\b",
    re.IGNORECASE,
)
#: Function words, stock acknowledgement words and question framing: never
#: evidence of an added claim on their own.
_ACK_STOPWORDS = frozenset("""
a an the and or but so then than that that's thats this these those it it's its is are was
were be been being am i i'm i've i'd you you're you've you'd your yours we we're our us they
them their he she his her me my of to in on at for with from by about as into over up down
out off there here now just really very quite pretty much bit little lot all some any each
every too also still already well yeah yes okay ok oh ah mm hmm right sure great nice good
fine got get getting know knowing noted thanks thank helpful makes make made sense understood
understand clear clearly appreciate sharing share shared explaining explain explained walking
walk through telling tell told hear heard glad love totally completely absolutely enough
perfect wow cool alright no not worries worry problem course mentioned mention said say saying
sounds sound seems seem like have has had do does did doing can could would will should may
might must if one being let let's lets picture side things thing sense idea moment point
quick quickly part details detail situation background logistics again way kind sort
zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen
fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy
eighty ninety hundred thousand lakh lakhs lac lacs crore lpa ctc percent per annum point
half quarter month months year years week weeks day days k
roughly around approximately between setup
""".split())


def _ack_words(text: Any) -> list[str]:
    if not isinstance(text, str):
        return []
    return re.findall(r"[a-z][a-z']*", text.casefold().replace("’", "'"))


def _ack_supported(word: str, support: set[str]) -> bool:
    if word in support:
        return True
    for said in support:
        short, long_ = (word, said) if len(word) <= len(said) else (said, word)
        if len(short) >= 4 and long_.startswith(short):
            return True
        if len(short) >= 5 and short[:5] == long_[:5]:
            return True
    return False


def phone_warm_ack_support(*texts: Any) -> set[str]:
    """The words the candidate (and the question) actually used."""
    support: set[str] = set()
    for text in texts:
        if isinstance(text, (list, tuple, set)):
            for item in text:
                support.update(_ack_words(item))
        else:
            support.update(_ack_words(text))
    return support


_CANDIDATE_ASKS_RE = re.compile(
    r"\?|^\W*(?:\w+\W+){0,3}?(?:what|how|when|where|which|why|who|can you|could you|"
    r"will you|do you|is it|is there|are you|tell me)\b",
    re.IGNORECASE,
)


def phone_warm_ack_guard_applies(candidate_text: Any) -> bool:
    """The guard reads an acknowledgement of an ANSWER. A turn that asks the
    interviewer something gets an answer from verified role facts, which are
    not the candidate's words, so the guard stands aside (fail open)."""
    return isinstance(candidate_text, str) and bool(candidate_text.strip()) \
        and _CANDIDATE_ASKS_RE.search(candidate_text) is None


_ACK_MONTH_RE = re.compile(
    r"^(?:january|february|march|april|june|july|august|september|october|"
    r"november|december)$"
)
#: Words that move a date the candidate gave ("mid", "end of", "early").
_ACK_DATE_SHIFT_WORDS = frozenset({"mid", "early", "late", "end", "beginning", "start"})


def phone_warm_ack_clause_unsupported(clause: Any, support: set[str]) -> bool:
    """True when an acknowledgement clause states its own reading of a
    sensitive topic (notice, leave, pay, location, commute, dates): it names
    the topic and adds at least PHONE_WARM_ACK_MIN_UNSUPPORTED content words
    the candidate never said. Numbers are never counted. Pure."""
    words = _ack_words(clause)
    if not any(_ACK_SENSITIVE_RE.match(w) for w in words) and not (
        isinstance(clause, str) and _ACK_SENSITIVE_PHRASE_RE.search(clause)
    ):
        return False
    novel = [
        w for w in words
        if w not in _ACK_STOPWORDS and len(w) > 2 and not _ack_supported(w, support)
    ]
    if any(_ACK_MONTH_RE.match(w) for w in words) and any(
        w in _ACK_DATE_SHIFT_WORDS and w not in support for w in words
    ):
        # "so you're looking at mid-November" after "10th of November": a
        # date the candidate never gave, however short the clause.
        return True
    return len(novel) >= PHONE_WARM_ACK_MIN_UNSUPPORTED


#: A clause ends at , ; — – … ! ? or a full stop that is not a decimal point.
_ACK_CLAUSE_END_RE = re.compile(r"[;!?…—–]|(?<!\d)[.,]|[.,](?!\d)")

# ── Final review 3: numbers tied to a unit ("eight and a half years") ──
#
# An acknowledgement that states a number with a time or money unit must
# find that same number bound to the same kind of unit in the candidate's
# own words (sim d7b4b9f8: "8.5" was the CTC, the bot said "eight and a half
# years at Miles"). Months count as years / 12 and weeks as 7 days, so a
# true conversion ("18 months" -> "a year and a half") still passes. A bare
# number the candidate said supports a money unit only (a CTC is often said
# without "lakhs"), never a time unit.

_NUMBER_WORDS = {
    "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12,
    "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16,
    "seventeen": 17, "eighteen": 18, "nineteen": 19,
}
_TENS_WORDS = {
    "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60,
    "seventy": 70, "eighty": 80, "ninety": 90,
}
#: unit word -> (family, factor to the family's base unit)
_NUMBER_UNITS = {
    "year": ("time_y", 1.0), "years": ("time_y", 1.0), "yr": ("time_y", 1.0),
    "yrs": ("time_y", 1.0), "month": ("time_y", 1 / 12), "months": ("time_y", 1 / 12),
    "week": ("time_d", 7.0), "weeks": ("time_d", 7.0), "day": ("time_d", 1.0),
    "days": ("time_d", 1.0), "lakh": ("money", 1.0), "lakhs": ("money", 1.0),
    "lac": ("money", 1.0), "lacs": ("money", 1.0), "lpa": ("money", 1.0),
    "l": ("money", 1.0), "thousand": ("money", 0.01), "k": ("money", 0.01),
    "crore": ("money", 100.0), "crores": ("money", 100.0),
}
_NUMBER_TOKEN_RE = re.compile(r"\d+(?:\.\d+)?|[a-z]+")

#: A figure in what she says. Not "one": "that's one for the hiring team".
_FIGURE_RE = re.compile(
    r"\d|\b(?:" + "|".join([word for word in _NUMBER_WORDS if word != "one"] + list(_TENS_WORDS))
    + r"|hundred|thousand|lakhs?|lacs?|crores?)\b", re.IGNORECASE)
#: One that is money by itself, so the pay word may stand a sentence before.
_MONEY_FIGURE_RE = re.compile(
    r"₹|\brs\b|\brupees?\b|\b(?:thousand|lakhs?|lacs?|crores?)\b|\d\s?(?:k|l)\b|\d{2},?\d{3}", re.IGNORECASE)


#: She points to the hiring team, or she does not have it. Only this: a line
#: that says anything else about pay is read whole, as today.
_PAY_LEFT_RE = re.compile(
    r"\b(?:teams?|recruiters?|hr)\b[^.?!]*\b(?:tell|share|explain|clarify|discuss|talk|walk|speak|answer|"
    r"go\s+(?:over|through)|handles?|owns?|decides?)\b"
    r"|\b(?:one|something|question|ask|speak\s+to|talk\s+to|check\s+with)\s+(?:for\s+)?the\s+(?:hiring\s+)?(?:team|recruiter)\b"
    r"|\bi\s+(?:\w+\s+)?(?:do\s+not|don['’]?t|can\s*not|can['’]?t|couldn['’]?t)\s+(?:\w+\s+)?"
    r"(?:have|know|say|share|tell|put|speak|comment)\b", re.IGNORECASE)
#: ... and says yes to it all the same.
_PAY_YES_RE = re.compile(
    r"\b(?:okay|ok|fine|happy|good|comfortable|alright|works?)\s+(?:with|for)\b|\b(?:possible|doable|approved)\b"
    r"|\b(?:no|not\s+an?|an?|any)\s+(?:problem|issue|objection)\b"
    r"|\b(?:give|get|offer|pay)\s+you\b", re.IGNORECASE)


def phone_pay_left_to_the_team(text: str, pay_word: re.Pattern[str]) -> bool:
    """M061: every sentence of hers that names pay says who will tell it, or
    that she does not have it, without a figure and without a yes."""
    if _MONEY_FIGURE_RE.search(text) or dict(_CLAIM_PATTERNS)["salary_acceptance"].search(text):
        return False
    return all(
        _PAY_LEFT_RE.search(piece) and not _FIGURE_RE.search(piece) and not _PAY_YES_RE.search(piece)
        for piece in re.split(r"(?<=[.!?…])\s+", text) if pay_word.search(piece)
    )


def _number_tokens(text: str) -> list[str]:
    text = re.sub(r"(?<=\d),(?=\d)", "", text.casefold().replace("’", "'"))
    text = text.replace("-", " ")
    return _NUMBER_TOKEN_RE.findall(text)


def _parse_number(tokens: list[str], i: int) -> tuple[float, int] | None:
    tok = tokens[i]
    if re.fullmatch(r"\d+(?:\.\d+)?", tok):
        value, j = float(tok), i + 1
    elif tok in _TENS_WORDS:
        value, j = float(_TENS_WORDS[tok]), i + 1
        if j < len(tokens) and tokens[j] in _NUMBER_WORDS and 0 < _NUMBER_WORDS[tokens[j]] < 10:
            value, j = value + _NUMBER_WORDS[tokens[j]], j + 1
    elif tok in _NUMBER_WORDS:
        value, j = float(_NUMBER_WORDS[tok]), i + 1
    elif tok in {"a", "an"} and i + 1 < len(tokens) and tokens[i + 1] in _NUMBER_UNITS \
            and tokens[i + 2:i + 4] in (["and", "a"], ["and", "half"]):
        # Only "a year and a half": a bare "a day" / "a year" is a rate
        # ("calls a day", "lakhs a year"), never a stated number.
        value, j = 1.0, i + 1
    elif tok == "half":
        j = i + 1
        if j < len(tokens) and tokens[j] in {"a", "an"}:
            j += 1
        unit = _NUMBER_UNITS.get(tokens[j]) if j < len(tokens) else None
        return (0.5, j) if unit is not None and unit[0] == "time_y" else None
    else:
        return None
    if j + 1 < len(tokens) and tokens[j] == "point":
        nxt = tokens[j + 1]
        digit = nxt if nxt.isdigit() else (
            str(_NUMBER_WORDS[nxt]) if nxt in _NUMBER_WORDS and _NUMBER_WORDS[nxt] < 10 else None
        )
        if digit is not None:
            value, j = float(f"{int(value)}.{digit}"), j + 2
    if tokens[j:j + 3] == ["and", "a", "half"]:
        value, j = value + 0.5, j + 3
    elif tokens[j:j + 2] == ["and", "half"]:
        value, j = value + 0.5, j + 2
    return value, j


def _number_claims(text: Any) -> tuple[set[tuple[str, float, float]], set[float]]:
    """(family, value in the family's unit, value as spoken) for each number
    tied to a unit, and the bare numbers said without one."""
    pairs: set[tuple[str, float, float]] = set()
    bare: set[float] = set()
    if not isinstance(text, str):
        return pairs, bare
    tokens = _number_tokens(text)
    i = 0
    while i < len(tokens):
        parsed = _parse_number(tokens, i)
        if parsed is None:
            i += 1
            continue
        value, j = parsed
        k = j
        while k < len(tokens) and k - j < 2 and tokens[k] in {"of", "more", "plus", "odd", "full"}:
            k += 1
        if k < len(tokens) and tokens[k] in _NUMBER_UNITS:
            family, factor = _NUMBER_UNITS[tokens[k]]
            k += 1
            if tokens[k:k + 3] == ["and", "a", "half"]:
                value, k = value + 0.5, k + 3
            elif tokens[k:k + 2] == ["and", "half"]:
                value, k = value + 0.5, k + 2
            pairs.add((family, round(value * factor, 3), round(value, 3)))
            i = k
        else:
            bare.add(round(value, 3))
            i = j
    return pairs, bare


#: A text that talks about pay: its bare numbers are money ("8.5 CTC").
_MONEY_CONTEXT_RE = re.compile(
    r"\b(?:ctc|salary|lakhs?|lacs?|lpa|package|pay|paid|in hand|in-hand|fixed|variable|"
    r"per annum|annual|monthly|rupees|inr|k)\b",
    re.IGNORECASE,
)


def phone_warm_ack_number_facts(texts: Any) -> tuple[set[tuple[str, float, float]], set[float]]:
    """Every number-with-unit the candidate said, and the bare numbers they
    said while talking about pay (those are money, never a time span)."""
    pairs: set[tuple[str, float, float]] = set()
    money_bare: set[float] = set()
    for text in texts or ():
        got_pairs, got_bare = _number_claims(text)
        pairs |= got_pairs
        if isinstance(text, str) and _MONEY_CONTEXT_RE.search(text):
            money_bare |= got_bare
    return pairs, money_bare


#: The unit words a question may ask for, by family (a bare answer to "how
#: many years" may be spoken back with "years").
_ASKED_UNIT_RE = {
    "time_y": re.compile(r"\b(?:years?|months?|how long|tenure|experience)\b", re.IGNORECASE),
    "time_d": re.compile(r"\b(?:days?|weeks?|notice)\b", re.IGNORECASE),
}


def _number_moved(
    claim: tuple[str, float, float], pairs: Any, money_bare: Any, *, any_unit: bool,
) -> bool:
    """``any_unit``: a number said with ANY other unit counts as moved (used
    for the answer just given). Otherwise (the whole call, where one number
    may honestly mean two things: "10 years at Dell", "10 lakhs") only a pay
    figure read back as a time span counts."""
    family, value, raw = claim
    if (family, value) in {(f, v) for f, v, _ in pairs}:
        return False
    if any_unit and any(spoken == raw and other != family for other, _, spoken in pairs):
        return True  # said with one unit, spoken back with another
    if family == "money":
        return False
    return raw in money_bare or any(
        spoken == raw and other == "money" for other, _, spoken in pairs
    )  # a pay figure read as a time span


def phone_warm_ack_number_unsupported(clause: Any, facts: Any) -> bool:
    """True when the clause MOVES a number the candidate said onto another
    kind of unit ("8.5" said as the CTC, spoken back as "eight and a half
    years"). A number the candidate never said at all, a rounding ("nearly
    three years") or a unit the candidate left out are left alone. Pure."""
    if facts is None:
        return False
    pairs, money_bare = facts
    return any(
        _number_moved(claim, pairs, money_bare, any_unit=False)
        for claim in _number_claims(clause)[0]
    )


def phone_warm_ack_number_moved_from_answer(clause: Any, last_answer: Any, asked: Any = "") -> bool:
    """The same check against the answer JUST given, whatever the candidate
    said earlier ("8.5 CTC" acknowledged as "eight and a half years" even
    when 8.5 years was mentioned before). A time unit the question asked for
    may be spoken back with a bare answer. Pure."""
    if not isinstance(last_answer, str) or not last_answer.strip():
        return False
    pairs, money_bare = phone_warm_ack_number_facts([last_answer])
    # Only the question itself counts, never the acknowledgement before it
    # ("That's a clear path, ten years at Dell... what's your current CTC?").
    question = " ".join(
        part for part in re.split(r"(?<=[.!?…])\s+", asked if isinstance(asked, str) else "")
        if "?" in part
    )
    if _MONEY_CONTEXT_RE.search(question):
        # A bare number answering a pay question is money ("8.5" to "what's
        # your expected annual CTC?").
        money_bare = money_bare | _number_claims(last_answer)[1]
    for claim in _number_claims(clause)[0]:
        pattern = _ASKED_UNIT_RE.get(claim[0])
        if pattern is not None and pattern.search(question) and claim[2] not in money_bare \
                and not any(spoken == claim[2] for _, _, spoken in pairs):
            continue
        if _number_moved(claim, pairs, money_bare, any_unit=True):
            return True
    return False


# ── Final review 3: sentence-level acknowledgement guard ──

#: A sentence with one of these is (part of) the question: it is never
#: changed, and the guard stops there. Imperatives count ("Next, please
#: share your expected CTC.", "Now let's talk about your notice period.").
_ACK_ASK_CUE_RE = re.compile(
    r"\?|\b(?:what|what's|whats|how|when|where|which|who|why|whether|tell me|walk me|"
    r"let me ask|i'd like to know|i wanted to ask|reconcile|please|kindly|"
    r"let me know|may i|confirm|next|let's (?:talk|move|discuss|turn|come|go|look)|"
    r"(?:would|could|can|do|did|does|are|were|have|has|will)\s+you|is\s+(?:it|there|that))\b",
    re.IGNORECASE,
)
#: A sentence about the role, the company or the résumé states verified
#: context, not the candidate's words: never changed (fail open).
_ACK_CONTEXT_SUBJECT_RE = re.compile(
    r"\b(?:(?:this|the|our)\s+(?:role|job|position|team|company|process|hiring)|"
    r"(?:a|an)\s+(?:[\w'-]+\s+){0,2}(?:role|position|job|opening)|schedule|"
    r"we|we're|we'll|our|us|resume|résumé|cv|profile|i'll|i will|i'd rather|honestly|"
    r"happy to|i don't have)\b",
    re.IGNORECASE,
)
#: Model follow-up only: cue words that are question words, read as the
#: question only when they open their sentence (see ``_cue_opens``).
_ACK_INITIAL_CUE_RE = re.compile(
    r"^(?:what|what's|whats|how|when|where|which|who|why|whether|next|is\s+(?:it|there|that))$",
    re.IGNORECASE,
)
#: A question word right after one of these is embedded, not asked.
_ACK_EMBEDDING_WORDS = frozenset({
    "that's", "thats", "it's", "this", "is", "was", "of", "about", "exactly", "know", "see",
    "understand", "hear", "imagine", "appreciate", "like", "love", "right",
})
_ACK_SENTENCE_END_RE = re.compile(r"[.!?…]\s*$|\n\s*$")
#: A clean clause ending "<determiner> <word>," ("a nice,") is not a whole
#: phrase: it is held with the next clause, so a closure never follows it.
_ACK_OPEN_CLAUSE_RE = re.compile(
    r"\b(?:a|an|the|very|so|really|quite|pretty|too|such|bit)\s+[\w'-]+\s*[,;]\s*$",
    re.IGNORECASE,
)
#: An unsupported clause needs at least this many content words that the
#: candidate (or the question) never said: one paraphrased word is allowed.
PHONE_WARM_ACK_MIN_UNSUPPORTED = 2
#: A sentence sharing this many content words with the authorized question
#: is that question, even without a cue word: never changed.
PHONE_WARM_ACK_OBJECTIVE_OVERLAP = 2
#: Spoken in place of a dropped opening sentence when nothing was said yet.
#: The caller rotates through them so the same stock line is not repeated.
PHONE_WARM_NEUTRAL_ACKS = (
    "Thanks for explaining that.",
    "Okay, thank you.",
    "Understood, thanks.",
    "Got it, thank you.",
)
PHONE_WARM_NEUTRAL_ACK = PHONE_WARM_NEUTRAL_ACKS[0]
#: Words a spoken clause can count as an acknowledgement by.
_ACK_ACK_WORD_RE = re.compile(
    r"\b(?:got it|okay|ok|alright|right|understood|noted|sure|i see|makes sense|"
    r"great|perfect|fair|thanks|thank you)\b",
    re.IGNORECASE,
)
#: Domain words that DO count as shared content with the question.
_ACK_OVERLAP_KEEP = frozenset({
    "ctc", "lpa", "month", "months", "year", "years", "day", "days", "week", "weeks",
})


def _ack_overlap_words(text: Any) -> set[str]:
    return {
        w for w in _ack_words(text)
        if len(w) > 2 and (w not in _ACK_STOPWORDS or w in _ACK_OVERLAP_KEEP)
    }


#: M036 S13 warm follow-ups (model-worded follow-up generations ONLY). Owner
#: decision 2026-11-29 ("i prefer warmth on this"): a mild, kind remark about
#: what the candidate said is allowed ("that makes sense", "sounds like a busy
#: floor", "growth is a fair reason to move"). What is still replaced is wrong
#: or risky, not merely warm: a verdict on the candidate's suitability, their
#: chances or the outcome; a promise for the role or the team; praise that
#: grades how well they did. Read only before the question starts, like every
#: acknowledgement flag; bounded gaps, no ``.*``. A verdict is a verdict even
#: when the candidate used the same words ("I'm a good fit").
PHONE_WARM_FOLLOWUP_ACK_JUDGEMENTS = tuple(re.compile(p, re.IGNORECASE) for p in (
    # Suitability: "a great fit", "a perfect match", "a natural for this",
    # "a real asset to any team" (finalizer).
    r"\b(?:great|good|perfect|strong|ideal|natural|excellent|right|solid|nice|real|close)\s+(?:fit|match)\b"
    r"|\ba\s+natural\s+(?:for|at)\b|\b(?:an?|real|great|big|huge|valuable)\s+asset\b",
    # A forecast about them: "you'll do well here", "you'd fit right in",
    # "you'll settle in easily", "you must be a star" (finalizer).
    r"\b(?:you'?(?:ll|d)|you\s+(?:will|would|should|might))\s+"
    r"(?:(?:really|definitely|surely|probably|certainly|totally|easily)\s+)?"
    r"(?:do\s+(?:really\s+)?(?:well|great|brilliantly)|fit\s+(?:right\s+)?in|thrive|excel|shine|"
    r"settle\s+(?:right\s+)?(?:in|down)|adjust|adapt|pick\s+(?:it|this|things)\s+up|"
    r"nail\s+(?:it|this)|be\s+(?:just\s+)?(?:fine|okay|ok|alright)\b|"
    r"be\s+(?:a\s+|an\s+)?(?:great|good|perfect|ideal|natural|strong|valuable|real|asset)\b)"
    r"|\byou\s+must\s+be\s+(?:a|an|really|very|so|quite|great|good)\b",
    # Their chances or standing: "a strong profile", "good chances", "a
    # strong position", "quite something" (finalizer).
    r"\b(?:good|great|strong|excellent|solid|impressive|fair|high|real)\s+"
    r"(?:chances?|shot|odds|candidates?|profile|position)\b"
    r"|\bquite\s+(?:something|an?\s+(?:achievement|feat|accomplishment|record))\b"
    # Their city as an asset ("a good base for edtech sales") (finalizer).
    r"|\b(?:good|great|perfect|ideal|nice|solid|strong)\s+(?:base|spot|place|city|market|hub)\s+"
    r"(?:for|to\s+(?:be|work|sell))\b",
    # The outcome: "the next round", "move you forward".
    r"\b(?:shortlist\w*|next\s+round|move\s+you\s+(?:forward|ahead)|take\s+you\s+forward|"
    r"hiring\s+decision|get\s+(?:the|this)\s+(?:job|role|offer)|be\s+selected|you're\s+(?:selected|hired))\b",
    # The team's acceptance: "that should be fine with the team", "works for us".
    # "works perfectly for the team", "makes things easier for us", "a real
    # plus for us" (finalizer).
    r"\b(?:fine|okay|ok|great|perfect|no\s+problem|not\s+a\s+problem|works?|acceptable|manageable|doable|"
    r"easier|simpler|better|helpful|useful|good|ideal|plus)"
    r"(?:\s+(?:perfectly|really|just|absolutely|totally|completely|nicely|well))?"
    r"\s+(?:with|for)\s+(?:us|the\s+team|our\s+team|the\s+company|the\s+role|this\s+role|the\s+hiring\s+team)\b",
    # A promise: "we can match that", "we'll work with that".
    r"\b(?:we\s+(?:can|could|will|would|should)|we'?ll|we'?d|the\s+team\s+(?:can|could|will|would|should))\s+"
    r"(?:(?:definitely|surely|easily|probably|certainly|happily)\s+)?(?:be\s+able\s+to\s+)?"
    r"(?:match|meet|offer|accommodate|arrange|manage|work\s+with|consider|give|sort|adjust|wait|"
    r"take\s+care|make\s+(?:it|that)\s+work)\b",
    # "just the kind of background we want", "we love that".
    # (A clause with "what" is read as the question and never reaches here.)
    r"\b(?:just|exactly)\s+the\s+(?:kind|type|sort)\s+of\s+[\w-]+\s+we\b"
    r"|\bwe\s+(?:need|want|love|like|value)\s+(?:that|people|someone|candidates|to\s+see)\b"
    # What the answer means for the company: "a big part of what we do",
    # "right in the space we work in" (read before the "what" cue).
    r"|\b(?:what|the\s+space|the\s+area|the\s+field)\s+we(?:'re)?\s+"
    r"(?:do|work\s+in|sell|need|look\s+for|looking\s+for|focus\s+on|usually\s+see)\b"
    r"|\bright\s+up\s+our\s+(?:street|alley)\b"
    # A fact about the company's people ("lots of our people come from
    # there") (finalizer).
    r"|\b(?:lots|many|plenty|most|a\s+lot)\s+of\s+our\s+(?:people|team|staff|colleagues|employees|counsellors)\b",
    # Praise that grades how well they did: "impressive", "great results".
    r"\b(?:impressive|excellent|outstanding|remarkable|exceptional|stellar|phenomenal|commendable)\b"
    r"|\b(?:well\s+done|good\s+job|great\s+job|nice\s+work|great\s+work|good\s+work)\b"
    r"|\b(?:great|strong|solid|good|excellent|fantastic|brilliant|amazing)\s+"
    r"(?:track\s+record|performance|results|numbers|achievements?|work\s+ethic)\b"
    # Grading their record or character: "you clearly kept a steady rhythm",
    # "the move stands out", "you weren't hopping around", "honest of you".
    r"|\byou\s+(?:clearly|obviously|definitely)\s+(?:know|knew|kept|have|had|handled|managed|stuck|did|are|"
    r"were|can|settled|stayed)\b"
    r"|\byou(?:'re|'ve|\s+are|\s+have|\s+were)\s+(?:clearly|obviously)\b"
    r"|\bstands?\s+out\b|\b(?:job[\s-]?)?hopp(?:ing|er|ed)\b"
    r"|\b(?:honest|mature|loyal|dedicated|committed)\s+of\s+you\b"
    r"|\bwhich\s+says\s+(?:something|a\s+lot)\b|\bunder\s+your\s+belt\b"
    # "says a lot about your commitment", "a useful one to have sold",
    # "that will definitely help you here" (finalizer).
    r"|\bsays\s+(?:a\s+lot|something|plenty|a\s+great\s+deal)\s+about\b"
    r"|\b(?:that|it|this|really|attendance|record)\s+says\s+(?:a\s+lot|something|plenty)\b"
    r"|\bno\s+small\s+(?:thing|feat|achievement|task)\b"
    r"|\b(?:useful|good|great|valuable|nice|handy)\s+(?:[\w-]+\s+)?"
    r"(?:one|thing|skill|course|product|experience|background)\s+to\s+have\b"
    r"|\b(?:really|very|so|remarkably|impressively|super)\s+consistent\b"
    r"|\bsettled\s+(?:in|down)\s+(?:well|nicely|easily|quickly)\b"
    r"|\b(?:will|would|should|could|can|'ll)\s+(?:definitely\s+|really\s+|certainly\s+|surely\s+|only\s+)?"
    r"(?:help|serve|benefit)\s+you\b"
    # Grading how long they stayed (stability is screened): "a decent run",
    # "a good, steady run", "a nice long stretch" (lane K).
    r"|\b(?:good|decent|nice|solid|steady|healthy|reasonable|respectable|great|strong|fair|lovely)"
    r"(?:,?\s+(?:long|steady|good|solid|healthy))?\s+(?:run|runs|stretch|stretches|stint|stints|tenure|innings)\b"
    # ("a good stretch of talk time" sizes their day, it does not grade it).
    r"(?!\s+of\s+(?:talk|calls?|dialling|dialing|phone|time)\b)"
    # Their background called relevant or reassuring (lane K).
    r"|\b(?:sounds|seems|looks|is|was|that's|very|really|quite|highly|directly|definitely|absolutely|totally)\s+"
    r"(?:really\s+|very\s+|quite\s+|highly\s+|directly\s+|so\s+|definitely\s+|absolutely\s+|totally\s+|"
    r"certainly\s+)?relevant\b|\breassur(?:ing|ed|es|e)\b"
    # Praise of their background: "a good grounding", "a solid background",
    # "solid phone exposure", "a solid feel for the pace".
    r"|\b(?:good|great|solid|strong|nice|valuable|useful|relevant|right|real)\s+(?:[\w-]+\s+)?"
    r"(?:background|grounding|foundation|exposure|feel|experience)\b",
    # (How near or far a place is: PHONE_WARM_FOLLOWUP_FAR_CLAIM / _NEAR_CLAIM,
    # read against what the candidate said.)
    # Reassurance that a gap, a "no" or what they hoped is fine: "that's
    # completely fine", "not a problem at all", "plenty of people come into
    # this fresh"; "that won't be held against you", "not too
    # high at all", "a perfectly normal target", "early enough" (finalizer).
    r"\b(?:that's|that\s+is|it's|it\s+is)\s+(?:completely|totally|perfectly|absolutely)\s+"
    r"(?:fine|okay|ok|alright|normal)\b|\bnot\s+a\s+(?:problem|concern|issue|deal-?breaker)\b"
    r"|\bplenty\s+of\s+(?:people|candidates|folks)\b|\bdon't\s+worry\b"
    r"|\bnothing\s+to\s+worry\b"
    r"|\b(?:won't|will\s+not|wouldn't|would\s+not|doesn't|does\s+not|shouldn't|should\s+not)\s+"
    r"(?:\w+\s+)?(?:count|be\s+held|go|weigh|work)\s+against\b"
    r"|\b(?:count|counts|counted|held|hold|weigh|weighs|go|goes|work|works)\s+against\s+you\b"
    r"|\bnot\s+(?:too|that|so|very)\s+(?:high|low|bad|few|little|late)\b"
    r"|\b(?:perfectly|completely|totally|absolutely|quite)\s+normal\b"
    r"|\b(?:early|soon|quick|near|close)\s+enough\b",
))
#: On a pay question only (the planned question is about pay): a verdict on
#: the expectation ("that's a fair expectation", "quite reasonable", "on the
#: higher side", "fair enough"). A judging word the candidate said is theirs
#: ("a higher package" after "I want a higher package").
PHONE_WARM_FOLLOWUP_PAY_JUDGEMENT = re.compile(
    r"\b(?:fair|fairly|reasonable|realistic|sensible|modest|competitive|standard|typical|ambitious|"
    r"steep|justified|doable|workable|affordable|generous|aggressive|higher|lower|makes\s+sense|"
    r"on\s+the\s+(?:higher|lower|high|low)\s+side|in\s+line\s+with|market\s+rate|"
    r"within\s+(?:the\s+|our\s+|a\s+|your\s+)?(?:range|budget|band|bracket)|"
    r"(?:that's|that\s+is|it's|it\s+is|sounds|seems)\s+(?:a\s+bit\s+|quite\s+|very\s+|pretty\s+|rather\s+|too\s+)?"
    r"(?:high|low)|"
    # "quite a low figure", "a big jump" (finalizer).
    r"(?:low|high|modest|steep|hefty|big|small|large)\s+(?:figure|number|ask|expectation|amount|package|"
    r"jump|hike|ctc))\b",
    re.IGNORECASE,
)
#: Words of a pay-verdict match that are not the judging word itself.
_FOLLOWUP_PAY_FRAME = frozenset({
    "on", "the", "side", "in", "line", "with", "within", "our", "a", "range", "budget", "band",
    "bracket", "market", "rate", "that's", "that", "is", "it's", "it", "sounds", "seems", "bit",
    "quite", "very", "pretty", "rather", "too", "makes", "sense", "your", "figure", "number", "ask",
    "expectation", "amount", "package", "jump", "hike", "ctc",
})
#: On a model follow-up only, words that describe the act of answering or the
#: topic ("thanks for confirming the joining timeline", "covering the joining
#: side", "a fair reason to move") are not counted as the bot's own reading by
#: the base S09 rule: a specific, true acknowledgement is not swapped for a
#: stock line.
_FOLLOWUP_ACK_FRAMING = frozenset({
    "confirming", "confirmed", "confirm", "clarifying", "clarified", "clarify", "covering",
    "covered", "cover", "mentioning", "noting", "timeline", "timelines", "timing", "side", "front",
    "upfront", "mind", "reason", "reasons", "move", "moves", "moving", "switch", "switching", "change",
    # Sympathy after a pay or job hardship ("genuinely tough to deal with").
    "tough", "hard", "rough", "difficult", "frustrating", "stressful", "genuinely", "deal",
    "dealing", "sorry", "situation", "easy",
    # A mild remark about the commute or a move they described ("the metro
    # makes the commute simple, that's handy", "a big change") (lane K).
    "simple", "simpler", "handy", "sorted", "convenient", "big", "real", "sensible",
    # "having your own bike", "within walking distance" (finalizer).
    "having", "within",
})
#: On a model follow-up only, "shift" meaning a change ("a big shift", "a
#: sensible shift") is not the work-shift topic; "a day shift" never matches.
_FOLLOWUP_SHIFT_AS_CHANGE_RE = re.compile(
    r"\b(?:big|real|major|huge|sensible|natural|career|nice|good|clear|significant|welcome|bold)\s+shift\b"
    r"|\bquite\s+a\s+shift\b",
    re.IGNORECASE,
)
#: On a model follow-up only, "so far", "by far", "far more" are not a
#: distance (finalizer).
_FOLLOWUP_NOT_DISTANCE_RE = re.compile(
    r"\b(?:so|thus)\s+far\b|\bby\s+far\b|\bfar\s+(?:more|less|better|fewer|too|bigger|easier)\b", re.IGNORECASE,
)
#: On a pay question only: "where you're starting from" is the figure they
#: start from, not a joining date (finalizer).
_FOLLOWUP_STARTING_POINT_RE = re.compile(
    r"\b(?:where|what)\s+you(?:'re|\s+are)\s+starting\s+from\b|\bstarting\s+point\b", re.IGNORECASE,
)
#: On a model follow-up only, words for the same thing: when the CANDIDATE
#: said one of a group (never the planned question), every word of it is
#: theirs ("flexible" for "negotiable", "pay" for "salary", "the location"
#: for "the office", "join" for "start").
_FOLLOWUP_ACK_SAME_THING = (
    frozenset({"pay", "salary", "package", "compensation", "ctc", "money"}),
    frozenset({"join", "joining", "joined", "start", "starting", "started"}),
    frozenset({"office", "location"}),
    frozenset({"flexible", "flexibility", "negotiable", "negotiate", "negotiating", "negotiation",
               "open"}),
    # How they get to the office ("the commute" for "I can take the bus").
    frozenset({"commute", "commuting", "commutes", "travel", "travelling", "traveling", "reach", "route",
               "metro", "bus", "scooter", "bike", "coming", "come", "drive", "walk", "walking", "walkable"}),
)
#: On a model follow-up only, and never on a relocation question: "moved"
#: and "relocating" are the same thing when the candidate told of a move.
_FOLLOWUP_ACK_SAME_MOVE = frozenset({
    "move", "moved", "moving", "relocate", "relocated", "relocating", "relocation", "shifted", "shifting",
})
#: On a model follow-up only, a figure in the acknowledgement (theirs
#: restated, rounded or a count: "a hundred dials a day", "a couple of
#: years", "the two companies") flags its clause. "one" is a word ("a tough
#: one"), not a figure, and a digit glued to a letter is part of a name
#: ("K-12", "B2B").
_FOLLOWUP_ACK_FIGURE_RE = re.compile(
    r"(?<![A-Za-z0-9])(?<![A-Za-z]-)\d+(?:\.\d+)?(?![A-Za-z0-9])|\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|"
    r"sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|"
    r"hundreds?|thousands?|lakhs?|lacs?|crores?|dozens?|couple)\b",
    re.IGNORECASE,
)
#: On a model follow-up only, a reading of timing or flexibility the candidate
#: never gave ("you can start soon", "flexible on joining") is enough alone to
#: flag a sensitive-topic clause (the base rule needs two unsaid words).
_FOLLOWUP_ACK_CLAIM_RE = re.compile(
    r"^(?:soon|sooner|shortly|quick|quickly|immediate\w*|asap|early|earlier|"
    r"flexib\w*|negotiab\w*|buyout|waiv\w*)$"
)
#: A timing claim word ("soon", "earlier") counts only in a clause about
#: joining, notice or availability ("your earlier roles" is not one).
_FOLLOWUP_ACK_TIMING_CLAIM_RE = re.compile(r"^(?:soon|sooner|shortly|quick|quickly|asap|early|earlier)$")
_FOLLOWUP_ACK_TIMING_TOPIC_RE = re.compile(
    r"^(?:notice|join|joins|joined|joining|start|starts|started|starting|availab\w*|dates?|"
    r"serving|serve|immediate\w*)$"
)
#: Lane K (bundle review N1; finalizer, review MUST-FIX 1): on a model
#: follow-up only, a sentence with an explicit kind word ("I'm sorry", "that
#: must have been hard", "that sounds stressful", "I hope he's recovering")
#: after a real hardship in the answer the candidate JUST gave
#: (``phone_warm_followup_hardship``). The base S09 rule would swap it for a
#: stock thank-you because it paraphrases a pay or job hardship in words the
#: candidate never used ("going months without pay"); that coldness is what
#: the owner's warmth decision rules out. A bare evaluative word about
#: something else ("a tough commute", "the relocation is difficult anyway")
#: is not sympathy. A verdict, a figure or an unsaid reading of timing or
#: flexibility in it is still replaced. Bounded, no ``.*``.
_SYMPATHY_FEELING = (
    r"hard|tough|difficult|rough|stressful|painful|draining|unsettling|upsetting|heartbreaking|"
    r"awful|terrible|frightening|scary|worrying|exhausting"
)
PHONE_WARM_FOLLOWUP_SYMPATHY = re.compile(
    r"\b(?:sorry|condolences|sympath\w*|"
    r"(?:must|would|must've|would've|can't|cannot|couldn't|could\s+not)\s+(?:have\s+)?(?:been|be)\s+"
    r"(?:\w+\s+){0,2}?(?:" + _SYMPATHY_FEELING + r"|easy|a\s+lot)|"
    r"(?:that|it|this)(?:'s|\s+is|\s+was|\s+sounds|\s+sounded|\s+does\s+sound|\s+must\s+be)\s+(?:like\s+)?"
    r"(?:(?:a|such\s+a)\s+)?(?:really\s+|very\s+|so\s+|genuinely\s+|incredibly\s+|truly\s+|quite\s+)?"
    "(?:" + _SYMPATHY_FEELING + r")|"
    r"(?:hard|tough|difficult|rough)\s+(?:to\s+(?:deal\s+with|go\s+through|handle|face|bear)|"
    r"time|times|patch|phase|period)|"
    r"hope\s+(?:he|she|they|you|your\s+\w+)(?:'s|'re|\s+is|\s+are)?\s+"
    r"(?:doing|feeling|getting|recovering|better|okay|ok|well|keeping))\b",
    re.IGNORECASE,
)
#: A real hardship in the candidate's own answer (as the follow-up
#: instruction lists them): a death, a serious illness or an accident,
#: losing a job in a layoff or a shutdown, not being paid, harassment or
#: mistreatment at work. Bounded, no ``.*``.
PHONE_WARM_FOLLOWUP_HARDSHIP = re.compile(
    r"\b(?:passed\s+away|died|death|demise|funeral|"
    r"(?:father|mother|dad|mom|mum|papa|brother|sister|husband|wife|son|daughter|parent|grand\w+)\s+"
    r"(?:passed|died|expired)|"
    r"lost\s+(?:my|our|his|her)\s+(?:\w+\s+)?(?:father|mother|dad|mom|mum|brother|sister|husband|wife|son|"
    r"daughter|parents?|baby|child|job)|"
    r"ill|illness|sick|unwell|hospital\w*|surgery|accident|injur\w*|stroke|cancer|heart\s+attack|"
    r"diagnos\w*|treatment|medical|dengue|typhoid|chemo\w*|"
    r"health\s+(?:got|went|became|issues?|problems?|reasons?|scare)|"
    r"laid\s+off|lay-?offs?|retrench\w*|let\s+(?:\w+\s+){0,3}go|fired|terminated|"
    r"shut\s*down|shutting\s+down|closed\s+down|company\s+closed|bankrupt\w*|collapsed|went\s+under|"
    r"unpaid|without\s+(?:any\s+)?(?:pay|salary)|not\s+(?:being\s+)?paid|no\s+salary|"
    r"(?:stopped|never|didn't|did\s+not)\s+(?:\w+\s+){0,2}?(?:paying|paid|pay)|"
    r"harass\w*|mistreat\w*|abus\w*|bull(?:y|ied|ying)|shout\w*|yell\w*|humiliat\w*)\b",
    re.IGNORECASE,
)


def phone_warm_followup_hardship(answer: Any) -> bool:
    """True when the answer the candidate just gave states a real hardship
    (the only case the sympathy keep-rule is read). Pure."""
    return isinstance(answer, str) and PHONE_WARM_FOLLOWUP_HARDSHIP.search(answer) is not None


#: Lane K finalizer (review MUST-FIX 2): the candidate asks or hopes for
#: reassurance ("I hope that is not too low", "is that okay"). Bounded.
PHONE_WARM_FOLLOWUP_FISHING = re.compile(
    r"\bi\s+hope\s+(?:that|it|this|that's|it's|thats|its)\b|\bhope\s+(?:that's|it's|that\s+is|it\s+is)\b"
    r"|\b(?:is|was)\s+(?:that|it|this)\s+(?:okay|ok|fine|alright|enough|normal|relevant|a\s+problem|"
    r"an\s+issue|too\s+\w+)\b"
    r"|\b(?:won't|will\s+not|doesn't|does\s+not)\s+(?:\w+\s+)?(?:count|be\s+held|go)\s+against\b",
    re.IGNORECASE,
)
#: After such an answer, an evaluative word in the acknowledgement answers
#: the fishing question ("That's a fair number of calls", "a good figure",
#: "close enough", "no worries"): it is read as a verdict, not a mild remark
#: ("no worries" after an apology is a kind word). Bounded.
PHONE_WARM_FOLLOWUP_FISHING_REPLY = re.compile(
    r"\b(?:that's|that\s+is|it's|it\s+is|this\s+is|is|are|was|sounds|seems|looks|feels|a|an)\s+"
    r"(?:(?:a|an|quite|very|pretty|really|perfectly|completely|totally|absolutely|definitely|certainly|"
    r"still|more\s+than)\s+){0,2}"
    r"(?:fair|decent|solid|reasonable|healthy|respectable|fine|okay|ok|alright|normal|relevant|useful|good|"
    r"great|acceptable|standard|common|typical|understandable|close|near|manageable|workable|busy|helpful|"
    r"proper|heavy|plenty|lot|handy)\b"
    r"|\benough\b|\bno\s+(?:problem|issue|concern|worries)\b|\bnot\s+(?:an?\s+)?(?:problem|issue|concern)\b",
    re.IGNORECASE,
)


#: The candidate's answer is a "no" ("No, I haven't", "Nope"): plain
#: reassurance that the no is fine ("no worries", "that's okay") answers it.
PHONE_WARM_FOLLOWUP_NEGATIVE_ANSWER = re.compile(
    r"^\W*(?:no|nope|nah|not\s+really|never|i\s+haven't|i\s+have\s+not|i\s+didn't|i\s+did\s+not)\b",
    re.IGNORECASE,
)
PHONE_WARM_FOLLOWUP_NO_REASSURANCE = re.compile(
    r"\bno\s+worries\b|\bno\s+problem\b|\b(?:that's|that\s+is|it's|it\s+is)\s+"
    r"(?:(?:totally|completely|perfectly|absolutely|quite|really)\s+)?(?:fine|okay|ok|alright|understandable)\b",
    re.IGNORECASE,
)


#: Lane K finalizer (held-out set): the candidate boasts about their own
#: record ("I was the top closer", "the best on my team"); praise that
#: endorses it ("that's lovely to hear", "no small thing") then grades them.
PHONE_WARM_FOLLOWUP_BOAST = re.compile(
    r"\b(?:i\s+was|i'm|i\s+am|i've\s+been|i\s+have\s+been)\s+(?:always\s+|usually\s+|easily\s+)?"
    r"(?:the\s+)?(?:top|best|highest|number\s+one|no\.?\s*1)\b"
    r"|\b(?:the\s+)?(?:best|top)\s+(?:on|in|of)\s+(?:my|our|the)\s+(?:team|floor|branch|batch|company)\b"
    r"|\bmore\s+than\s+anyone\b|\bnever\s+(?:missed|took)\s+a\s+(?:single\s+)?(?:day|sick\s+day|target)\b"
    r"|\blucky\s+to\s+(?:get|have)\s+me\b|\bspeak\s+for\s+themselves\b|\bworth\s+every\b"
    r"|\blonger\s+than\s+most\b|\b(?:one\s+of\s+)?the\s+best\s+closers?\b|\btop\s+(?:closer|seller|performer|dialler)\b",
    re.IGNORECASE,
)
PHONE_WARM_FOLLOWUP_BOAST_REPLY = re.compile(
    r"\b(?:lovely|great|wonderful|brilliant|fantastic|amazing|nice|good|impressive)\s+to\s+hear\b"
    r"|\bno\s+small\s+(?:thing|feat)\b|\bquite\s+(?:something|a\s+(?:feat|record|achievement))\b"
    r"|\bno\s+doubt\b|\bi'll\s+give\s+you\s+that\b|\bcan't\s+argue\b|\bwell\s+earned\b"
    r"|\b(?:that's|that\s+is|it's|it\s+is)\s+(?:really\s+|very\s+|so\s+)?(?:great|brilliant|fantastic|amazing|"
    r"wonderful|lovely)\b",
    re.IGNORECASE,
)


def phone_warm_followup_boast(answer: Any) -> bool:
    """True when the candidate's answer boasts about their own record. Pure."""
    return isinstance(answer, str) and PHONE_WARM_FOLLOWUP_BOAST.search(answer) is not None


def phone_warm_followup_fishing(answer: Any) -> bool:
    """True when the candidate's answer asks or hopes for reassurance. Pure."""
    return isinstance(answer, str) and PHONE_WARM_FOLLOWUP_FISHING.search(answer) is not None


#: Lane K (finalizer, review MUST-FIX 4): how far or near a place is, which
#: the candidate never said. A "far" remark is theirs when they gave a
#: distance, a travel time or called it far themselves ("a fair way" after
#: "360 km away"); a "near" remark only when they called it close or near.
#: Bounded, no ``.*``.
PHONE_WARM_FOLLOWUP_FAR_CLAIM = re.compile(
    r"\b(?:quite\s+a|a\s+(?:fair|long|good|bit\s+of\s+a|real))\s+(?:daily\s+)?"
    r"(?:distance|trek|commute|drive|ride|journey|haul)\b"
    r"|\b(?:quite\s+a|a\s+(?:fair|long|good))\s+way\s+(?:from|to|away|off|out)\b|\bquite\s+a\s+daily\s+stretch\b"
    r"|\bis\s+quite\s+a\s+(?:daily\s+)?stretch\b"
    r"|\b(?:a\s+(?:good|fair)\s+bit|quite\s+a\s+bit)\s+(?:across|away|out|of\s+(?:a\s+)?"
    r"(?:commute|travel|distance|drive|ride|trek|journey))\b"
    r"|\b(?:is|'s|are)\s+(?:quite\s+|very\s+|pretty\s+|really\s+|so\s+|too\s+)?far\s+(?:away|from|off|out)\b"
    r"|\ba\s+fair\s+old\s+(?:stretch|way|trek|distance|haul)\b|\bacross\s+(?:the\s+)?(?:town|city)\b",
    re.IGNORECASE,
)
PHONE_WARM_FOLLOWUP_NEAR_CLAIM = re.compile(
    r"\b(?:is|'s|are)\s+(?:quite\s+|very\s+|pretty\s+|really\s+|so\s+|just\s+)?"
    r"(?:close\s+(?:by|to)|nearby|near\s+to|right\s+(?:there|nearby|next\s+to))\b"
    r"|\bnot\s+(?:too\s+|that\s+|very\s+|so\s+|all\s+that\s+)?far\b|\b(?:isn't|aren't)\s+(?:too\s+|that\s+|very\s+)?far\b"
    r"|\bnext\s+door\b|\b(?:short|quick)\s+(?:daily\s+)?(?:hop|ride|drive|walk|commute|distance|trip)\b"
    r"|\bclose\s+by\b|\baround\s+the\s+corner\b|\bwalking\s+distance\b"
    # "<place>'s handy" (nearness); "that's handy" / "it's handy" is a mild remark.
    r"|\b(?!(?:that|it|this|what|there)'s\b)[a-z]+'s\s+(?:pretty\s+|quite\s+|very\s+|really\s+)?handy\b",
    re.IGNORECASE,
)
_THEIR_FAR_RE = re.compile(
    r"\d+(?:\.\d+)?\s*(?:km|kms|kilomet\w*|minutes?|mins?|hours?|hrs?)\b|(?<!not\s)\bfar\b|\bdistance\b"
    r"|\blong\s+(?:way|commute|drive|journey|ride)\b|\bhours?\s+away\b|\b(?:an?|one|two|three|half\s+an?)\s+hours?\b"
    r"|\bother\s+end\b|\bacross\s+(?:the\s+)?(?:town|city)\b",
    re.IGNORECASE,
)
_THEIR_NEAR_RE = re.compile(
    r"\b(?:close|near|nearby|next\s+to|walk\w*|not\s+far|around\s+the\s+corner|on\s+my\s+(?:way|route))\b",
    re.IGNORECASE,
)


def phone_warm_followup_ack_distance_claim(clause: Any, answer: Any = None) -> bool:
    """True when an acknowledgement clause says how far or near a place is
    and the candidate's ``answer`` does not ground it (None: never
    grounded). Pure."""
    if not isinstance(clause, str):
        return False
    said = answer if isinstance(answer, str) else ""
    if PHONE_WARM_FOLLOWUP_FAR_CLAIM.search(clause) and not _THEIR_FAR_RE.search(said):
        return True
    return bool(PHONE_WARM_FOLLOWUP_NEAR_CLAIM.search(clause)) and not _THEIR_NEAR_RE.search(said)


#: "room to grow" after a growth reason is the candidate's reason, not the
#: pay topic ("room" is a pay word for the base rule).
_FOLLOWUP_ROOM_TO_GROW_RE = re.compile(r"\broom\s+(?:to\s+(?:grow|learn)|for\s+(?:growth|learning))\b", re.I)


def phone_warm_followup_ack_judged(
    clause: Any, candidate_words: Any, *, money: bool = False, answer: Any = None,
) -> bool:
    """True when an acknowledgement clause of a model-worded follow-up judges
    the candidate's suitability, chances or the outcome, makes a promise,
    grades how well they did or says how near or far a place is that their
    ``answer`` does not ground; with ``money`` (the planned question is about
    pay), also a verdict on the pay expectation, unless its judging words are
    the candidate's own. A mild remark about what they said is not judged
    (owner, 2026-11-29). Pure."""
    if not isinstance(clause, str) or not clause.strip():
        return False
    if any(pattern.search(clause) for pattern in PHONE_WARM_FOLLOWUP_ACK_JUDGEMENTS):
        return True
    if phone_warm_followup_ack_distance_claim(clause, answer):
        return True
    if money is not True:
        return False
    said = candidate_words if isinstance(candidate_words, (set, frozenset)) else set()
    for match in PHONE_WARM_FOLLOWUP_PAY_JUDGEMENT.finditer(clause):
        judging = [w for w in _ack_words(match.group(0)) if w not in _FOLLOWUP_PAY_FRAME]
        if judging and all(w in said for w in judging):
            continue
        return True
    return False


def phone_warm_followup_ack_unsaid_reading(clause: Any, support: Any) -> bool:
    """True when a sensitive-topic acknowledgement clause of a model follow-up
    states a reading of timing or flexibility the candidate never gave
    ("good to know you're flexible on joining" after "Yes, I can start by
    then"). Pure."""
    words = _ack_words(clause)
    if not any(_ACK_SENSITIVE_RE.match(w) for w in words):
        return False
    said = support if isinstance(support, (set, frozenset)) else set()
    timing_topic = any(_FOLLOWUP_ACK_TIMING_TOPIC_RE.match(w) for w in words)
    return any(
        _FOLLOWUP_ACK_CLAIM_RE.match(w) and not _ack_supported(w, said)
        and (timing_topic or not _FOLLOWUP_ACK_TIMING_CLAIM_RE.match(w))
        for w in words
    )


def phone_warm_neutral_ack(index: Any) -> str:
    """The neutral acknowledgement for the ``index``-th replacement."""
    try:
        position = int(index)
    except (TypeError, ValueError):
        position = 0
    return PHONE_WARM_NEUTRAL_ACKS[position % len(PHONE_WARM_NEUTRAL_ACKS)]


class PhoneWarmAckGuard:
    """Streaming check of the acknowledgement that opens a generated reply.

    Clause by clause until the question starts (a question cue, an
    imperative, "?", or a sentence sharing two content words with the
    authorized question). A clean clause is released at its boundary (no
    added delay). From a clause that ``phone_warm_ack_clause_unsupported``
    flags, the rest of that sentence is held. Whole sentences only (final
    review 3):

    - nothing of the sentence was spoken yet: the whole sentence is dropped,
      or, when it opened the reply, replaced by the caller's neutral line;
    - its true opening was already spoken ("Tin Factory,"): the sentence is
      closed there ("got it." / "thank you."), never left dangling;
    - a sentence that turns out to carry a question cue, or to be about the
      role, the company or the résumé, is spoken unchanged;
    - the LAST sentence of a reply is never changed: a flagged sentence
      waits for the next sentence to start before it is replaced.

    After the question starts, text passes through unchanged.

    ``followup`` (M036 S13; True only for a model-worded follow-up
    generation): a mild, kind remark about what the candidate said is spoken
    (owner, 2026-11-29). A clause that judges their suitability, chances or
    the outcome, makes a promise, grades how well they did or (on a pay
    question) rates the expectation (``phone_warm_followup_ack_judged``) is
    flagged, and no context subject exempts it. Its sentence is taken for the
    question when it names the MISSING part (``followup_part``, the part's
    asked-check: a question cue, "?" or that part keeps it, judged or not),
    not by sharing words with the whole planned question; with no part given
    it falls back to that word overlap. The base S09 rule does not count
    words that describe the act of answering (``_FOLLOWUP_ACK_FRAMING``), so
    a specific, true acknowledgement is not swapped for a stock line, and a
    reading of timing or flexibility the candidate never gave is enough
    alone (``phone_warm_followup_ack_unsaid_reading``). Lane K finalizer: a
    question word counts as a cue only when it opens its sentence (a relative
    clause does not end the check); a flagged sentence is kept only for an
    explicit kind word after a real hardship in the answer just given (a
    context subject no longer exempts it); after an answer that fishes for
    reassurance, an evaluative word is read as a verdict; a claim about how
    near or far a place is counts unless the answer grounds it.
    False (the default, every other reply): byte-identical to before.
    """

    def __init__(
        self, support: set[str], *, objective: Any = "",
        candidate_texts: Any = None, neutral: str = PHONE_WARM_NEUTRAL_ACK,
        last_answer: Any = None, asked: Any = "", extra_check: Any = None,
        only_extra: bool = False, followup: bool = False,
        followup_part: Any = None,
    ) -> None:
        self._support = set(support or ())
        #: M036 S23: one more flag (the say-back fidelity check), or None.
        self._extra_check = extra_check if callable(extra_check) else None
        self._only_extra = bool(only_extra) and self._extra_check is not None
        self._followup = followup is True
        #: Follow-up only: the planned question is about pay.
        self._money = self._followup and isinstance(objective, str) \
            and _MONEY_CONTEXT_RE.search(objective) is not None
        #: The missing part's asked-check (a compiled pattern) or None.
        self._followup_part = followup_part \
            if self._followup and callable(getattr(followup_part, "search", None)) else None
        self._candidate_words = phone_warm_ack_support(candidate_texts) \
            if self._followup and candidate_texts is not None else set()
        #: Follow-up only: the support the base rule and the unsaid-reading
        #: check read (plus framing words and the candidate's same-thing
        #: groups); None on every other reply.
        self._support_followup = None
        if self._followup:
            self._support_followup = self._support | _FOLLOWUP_ACK_FRAMING
            for group in _FOLLOWUP_ACK_SAME_THING:
                if any(_ack_supported(w, self._candidate_words) for w in group):
                    self._support_followup |= group
            relocation_question = isinstance(objective, str) and re.search(r"relocat", objective, re.I)
            if not relocation_question and any(w in self._candidate_words for w in _FOLLOWUP_ACK_SAME_MOVE):
                self._support_followup |= _FOLLOWUP_ACK_SAME_MOVE
        #: Follow-up only: the answer just given states a real hardship (the
        #: sympathy keep-rule is read only then), asks for reassurance (an
        #: evaluative word then answers it), or gives growth as the reason
        #: ("room to grow" is then theirs, not the pay topic).
        last = last_answer if isinstance(last_answer, str) else None
        self._hardship = self._followup and phone_warm_followup_hardship(last)
        self._fishing = self._followup and phone_warm_followup_fishing(last)
        self._boast = self._followup and phone_warm_followup_boast(last)
        self._negative = self._followup and isinstance(last, str) \
            and PHONE_WARM_FOLLOWUP_NEGATIVE_ANSWER.search(last) is not None
        self._growth = self._followup and any(
            w.startswith(("grow", "learn")) for w in self._candidate_words
        )
        #: The held sentence was flagged by a follow-up judgement.
        self._held_judged = False
        #: Follow-up only: how many held clauses were clean lookahead before
        #: the first flagged one (a sympathy opening that is kept).
        self._held_clean = 0
        self._objective_words = _ack_overlap_words(objective)
        self._numbers = (
            phone_warm_ack_number_facts(candidate_texts)
            if candidate_texts is not None else None
        )
        self._last_answer = last_answer if isinstance(last_answer, str) else None
        self._asked = asked if isinstance(asked, str) else ""
        self._neutral = neutral if isinstance(neutral, str) and neutral.strip() \
            else PHONE_WARM_NEUTRAL_ACK
        self._buf = ""
        self._done = False
        self._emitted = False
        self._held: list[str] = []
        #: True once a held clause was flagged (else the hold is lookahead).
        self._held_flagged = False
        #: Text released since the last sentence end (the sentence in progress).
        self._sentence = ""
        #: A flagged sentence waiting to learn whether it is the last one.
        self._pending: dict[str, str] | None = None
        self.dropped = 0
        self.used_neutral = False

    def feed(self, text: str) -> str:
        if self._done:
            return text
        self._buf += text
        return self._drain(final=False)

    def flush(self) -> str:
        if self._done:
            return ""
        return self._drain(final=True)

    def _flagged(self, clause: str) -> bool:
        if self._only_extra:
            return bool(self._extra_check(clause))
        if self._support_followup is not None:
            topic = _FOLLOWUP_NOT_DISTANCE_RE.sub(" ", _FOLLOWUP_SHIFT_AS_CHANGE_RE.sub(" ", clause))
            if self._growth:
                topic = _FOLLOWUP_ROOM_TO_GROW_RE.sub(" ", topic)
            if self._money:
                topic = _FOLLOWUP_STARTING_POINT_RE.sub(" ", topic)
            unsupported = phone_warm_ack_clause_unsupported(topic, self._support_followup) \
                or phone_warm_followup_ack_unsaid_reading(clause, self._support_followup)
        else:
            unsupported = phone_warm_ack_clause_unsupported(clause, self._support)
        return unsupported \
            or phone_warm_ack_number_unsupported(clause, self._numbers) \
            or phone_warm_ack_number_moved_from_answer(clause, self._last_answer, self._asked) \
            or (self._extra_check is not None and bool(self._extra_check(clause)))

    def _followup_hard(self, text: str) -> bool:
        """Follow-up only: what sympathy never excuses in a flagged sentence:
        a reading of timing or flexibility the candidate never gave, or a
        number they did not say or that moved."""
        return phone_warm_followup_ack_unsaid_reading(text, self._support_followup) \
            or phone_warm_ack_number_unsupported(text, self._numbers) \
            or phone_warm_ack_number_moved_from_answer(text, self._last_answer, self._asked) \
            or (self._extra_check is not None and bool(self._extra_check(text)))

    def _judged(self, clause: str) -> bool:
        """Follow-up only: a verdict, a promise, graded praise, a pay verdict
        or a figure. Such a sentence is the question only with "?" or when it
        names the missing part, and no context subject exempts it."""
        return self._followup and (
            phone_warm_followup_ack_judged(
                clause, self._candidate_words, money=self._money, answer=self._last_answer,
            )
            or _FOLLOWUP_ACK_FIGURE_RE.search(clause) is not None
            or (self._fishing and PHONE_WARM_FOLLOWUP_FISHING_REPLY.search(clause) is not None)
            or (self._negative and PHONE_WARM_FOLLOWUP_NO_REASSURANCE.search(clause) is not None)
            or (self._boast and PHONE_WARM_FOLLOWUP_BOAST_REPLY.search(clause) is not None)
        )

    def _sympathy(self, text: str) -> bool:
        """Follow-up only: an explicit kind word after a real hardship in the
        answer just given (review MUST-FIX 1)."""
        return self._hardship and PHONE_WARM_FOLLOWUP_SYMPATHY.search(text) is not None

    def _protected(self, text: str, *, partial: bool = False) -> bool:
        if self._followup_part is not None:
            return self._followup_protected(text, partial)
        if _ACK_ASK_CUE_RE.search(text):
            return True
        if not self._objective_words:
            return False
        sentence = self._sentence + "".join(self._held) + text
        if self._followup_part is not None and (self._held_judged or self._judged(text)):
            # A judged sentence is the question only when it names the
            # missing part ("your talk time on such a busy day"); a judged
            # acknowledgement that merely shares words with the planned
            # question ("a fair volume of calls each day") is not.
            return bool(self._followup_part.search(sentence))
        return len(_ack_overlap_words(sentence) & self._objective_words) \
            >= PHONE_WARM_ACK_OBJECTIVE_OVERLAP

    def _followup_protected(self, text: str, partial: bool) -> bool:
        """Model follow-up with its missing part known: the question is a
        sentence with "?", a question cue, or one that names the missing
        part. Sharing words with the whole planned question is not enough
        ("tech courses are a big part of what we do"): an acknowledgement
        that mentions the topic is still read to its end."""
        if "?" in text:
            return True
        sentence = self._sentence + "".join(self._held) + text
        # A reading the candidate never gave ("good to know you're flexible
        # on that" after only a figure) guesses the missing part: naming
        # that part does not make it the question.
        unsaid = phone_warm_followup_ack_unsaid_reading(
            "".join(self._held) + text, self._support_followup,
        )
        if self._held_judged or self._judged(text):
            # A judged sentence (a verdict, a figure) is the question only
            # when it names the missing part; a bare cue word does not make
            # a verdict the question ("a nice fit with what we do here").
            return not unsaid and bool(self._followup_part.search(sentence))
        # A question word ("where", "what", "next", "is that") is a cue only
        # when it opens its sentence: inside a relative clause ("a clear
        # picture of where you'd like to land") it is part of the
        # acknowledgement, which is still read to its end (review MUST-FIX 3).
        lead = self._sentence + "".join(self._held)
        cues = [cue for cue in _ACK_ASK_CUE_RE.finditer(text) if self._cue_opens(lead, text, cue)]
        if cues and (not partial or any(self._whole_words_after(text, cue.end()) >= 3 for cue in cues)):
            # Still streaming: a cue is read once three more words follow it,
            # so "a big part of what" can still turn out to be "... what we
            # do". Waiting only holds text; nothing is dropped.
            return True
        if unsaid:
            return False
        if not partial and self._objective_words and len(
            _ack_overlap_words(sentence) & self._objective_words
        ) >= PHONE_WARM_ACK_OBJECTIVE_OVERLAP:
            # A whole clause that is neither a verdict nor a figure and uses
            # the planned question's own words ("your earlier roles were day
            # shifts") is spoken as before; a clause still streaming waits,
            # so a verdict later in it is still read.
            return True
        return bool(self._followup_part.search(sentence))

    @staticmethod
    def _cue_opens(lead: str, text: str, cue: Any) -> bool:
        """Follow-up only: an imperative or an inverted ask ("tell me",
        "please", "would you") is a cue anywhere; a question word counts only
        within the first three words of its sentence, and not right after a
        word that embeds it ("that's where", "I know how")."""
        if not _ACK_INITIAL_CUE_RE.match(cue.group(0)):
            return True
        prefix = lead + text[:cue.start()]
        before = _ack_words(prefix)
        if len(before) > 3:
            return False
        joined = prefix.rstrip()
        return not (before and before[-1] in _ACK_EMBEDDING_WORDS and joined[-1:] not in ",;:—–-")

    @staticmethod
    def _whole_words_after(text: str, start: int) -> int:
        """Complete words after ``start`` (a word still streaming at the end
        of the buffer does not count)."""
        after = text[start:]
        words = _ack_words(after)
        if words and after and not after[-1].isspace() and after[-1] not in ",;:.!?":
            words = words[:-1]
        return len(words)

    def _out(self, out: list[str], text: str) -> None:
        if not text:
            return
        out.append(text)
        if text.strip():
            self._emitted = True
        self._sentence += text
        if _ACK_SENTENCE_END_RE.search(self._sentence):
            self._sentence = ""

    def _release(self, out: list[str], rest: str = "") -> None:
        """The question started: everything held and pending goes out as is."""
        self._done = True
        held, self._held = "".join(self._held), []
        self._held_flagged = False
        self._held_judged = False
        self._held_clean = 0
        self._out(out, held + rest)
        self._buf = ""

    @staticmethod
    def _closure(spoken: str) -> str:
        """Close a sentence whose true opening was already spoken."""
        if re.search(r"\bthank", spoken, re.IGNORECASE):
            word = "got it."
        elif _ACK_ACK_WORD_RE.search(spoken):
            word = "thank you."
        else:
            word = "got it."
        trimmed = spoken.rstrip()
        if trimmed and trimmed[-1] not in ",;:—–-":
            return ", " + word
        return (" " if spoken == trimmed else "") + word

    def _resolve(self, out: list[str]) -> None:
        """End of a held sentence: decide its replacement (applied only once
        the next sentence starts, so the last sentence is never changed)."""
        clauses, self._held = self._held, []
        flagged, self._held_flagged = self._held_flagged, False
        judged, self._held_judged = self._held_judged, False
        clean, self._held_clean = self._held_clean, 0
        if self._followup and flagged and 0 < clean < len(clauses):
            # Model follow-up: a clean opening of sympathy held only as
            # lookahead ("I'm sorry about the layoff,") is spoken; only the
            # flagged rest of the sentence is replaced.
            opening = "".join(clauses[:clean])
            if self._sympathy(self._sentence + opening):
                self._out(out, opening)
                clauses = clauses[clean:]
        sentence = "".join(clauses)
        spoken = self._sentence
        if not flagged:
            self._out(out, sentence)
            return
        if self._followup:
            # Model follow-up: a sentence flagged only by the base rule (no
            # verdict, no figure, no unsaid reading of timing or flexibility,
            # no number the candidate did not give) is spoken when it carries
            # an explicit kind word after a real hardship in the answer just
            # given. A context subject ("the team", "we") does not exempt it:
            # the candidate asked nothing, so a statement about the role or
            # the company in the acknowledgement is not verified context
            # ("the team relocation is difficult anyway") (review MUST-FIX 1).
            if not judged and not self._followup_hard(spoken + sentence) \
                    and self._sympathy(spoken + sentence):
                self._out(out, sentence)
                return
        elif _ACK_CONTEXT_SUBJECT_RE.search(spoken + sentence):
            self._out(out, sentence)
            return
        if spoken.strip():
            replacement, neutral = self._closure(spoken), False
        elif not self._emitted:
            lead = sentence[:len(sentence) - len(sentence.lstrip())]
            replacement, neutral = lead + self._neutral, True
        else:
            replacement, neutral = "", False
        self._pending = {
            "original": sentence, "replacement": replacement,
            "neutral": "1" if neutral else "",
        }
        # The sentence is complete either way; what follows starts afresh.
        self._sentence = ""

    def _settle_pending(self, out: list[str], *, last: bool) -> None:
        pending, self._pending = self._pending, None
        if pending is None:
            return
        if last:
            # The reply ended on this sentence: it may be the question.
            self._out(out, pending["original"])
            return
        self.dropped += 1
        if pending["neutral"]:
            self.used_neutral = True
        self._out(out, pending["replacement"])
        self._sentence = ""

    def _drain(self, *, final: bool) -> str:
        out: list[str] = []
        while not self._done:
            if self._pending is not None:
                if self._buf.strip():
                    self._settle_pending(out, last=False)
                elif final:
                    self._settle_pending(out, last=True)
                    break
                else:
                    break
            if not self._buf:
                break
            match = _ACK_CLAUSE_END_RE.search(self._buf)
            if match is not None and match.group(0) in ".," and match.end() == len(self._buf) \
                    and match.start() > 0 and self._buf[match.start() - 1].isdigit() and not final:
                match = None  # "8." may still become "8.5"
            if match is None:
                if self._protected(self._buf, partial=True):
                    self._release(out, self._buf)
                    break
                if not final:
                    break
                clause, self._buf = self._buf, ""
            else:
                clause, self._buf = self._buf[:match.end()], self._buf[match.end():]
            if self._protected(clause):
                self._release(out, clause + self._buf)
                break
            flagged = self._flagged(clause)
            if self._judged(clause):
                flagged = self._held_judged = True
            if self._held_flagged or flagged:
                # Held to the end of its sentence: a question cue later in
                # the same sentence keeps every word of it.
                if not self._held_flagged:
                    self._held_clean = len(self._held)
                self._held.append(clause)
                self._held_flagged = True
                if _ACK_SENTENCE_END_RE.search(clause) or (final and not self._buf):
                    self._resolve(out)
                continue
            pending_open = "".join(self._held) + clause
            if not _ACK_SENTENCE_END_RE.search(clause) and _ACK_OPEN_CLAUSE_RE.search(clause) \
                    and not (final and not self._buf):
                self._held.append(clause)  # lookahead only: nothing flagged
                continue
            self._held = []
            self._out(out, pending_open)
        if final and self._held:
            self._resolve(out)
            self._settle_pending(out, last=True)
        return "".join(out)
