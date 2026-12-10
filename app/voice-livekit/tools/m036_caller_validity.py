"""M036 responsive caller: what the bot asked, and whether the recorded reply still fits.

Test-only, pure Python (no SDK, no network, no environment reads). Used by
``tools.m036_caller_responsive``.

Everything here is decided from what the candidate HEARD (``BotTurn.heard``),
never from the bot's plan: the objective and the server cursor only break a
tie when the heard text names no plan question (design challenge M1). An
unheard or cut question is never answered (M2). No input names or depends on
the arm under test; a test asserts the field sets and an AST scan bans arm,
flag, log and environment reads in this module.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import re
from typing import Any, Iterable

from tools.m036_simulator_audit import INVITE, is_pure_control_utterance, number_values, tokens

#: Signal-table version; part of the responsive run identity.
CLASSIFIER_VERSION = "validity-v2"

# ── fixed production copy, mapped by NAME (S2: explicit, never by fragment) ──
#: Every candidate-facing ``PHONE_*`` constant and what it asks of the
#: candidate. A new candidate-facing constant without a row here fails
#: ``unmapped_fixed_copy`` (tested against the real module in the SDK test).
FIXED_COPY_INTENTS: dict[str, str] = {
    "PHONE_DISCLOSURE_TEXT": "gate_consent",
    "PHONE_DISCLOSURE_CONTINUATION_TEXT": "gate_consent",
    "PHONE_CONSENT_AVAILABILITY_TEXT": "gate_consent",
    "PHONE_CONSENT_AVAILABILITY_CLARIFY_TEXT": "gate_reask",
    "PHONE_CONSENT_REASK_UNCLEAR_TEXT": "gate_reask",
    "PHONE_CONSENT_REASK_SILENCE_TEXT": "gate_reask",
    "PHONE_CONSENT_REASK_QUESTION_TEXT": "gate_reask",
    "PHONE_CONSENT_REASK_AFTER_ANSWER_TEXT": "gate_reask",
    "PHONE_WITHDRAWAL_CONFIRM_TEXT": "withdrawal_confirm",
    "PHONE_WITHDRAWAL_CONFIRM_REASK_TEXT": "withdrawal_confirm",
    "PHONE_REVOCATION_BUSY_CONFIRM_TEXT": "busy_confirm",
    "PHONE_SILENCE_PROMPT_TEXT": "presence",
    "PHONE_SILENCE_SECOND_NUDGE_TEXT": "presence",
    "PHONE_QNA_GO_AHEAD_TEXT": "go_ahead",
    "PHONE_POST_INTERRUPT_ACK_TEXT": "go_ahead",
    #: "Could you say your notice period once more?" (S07 repair).
    "PHONE_ESSENTIAL_NOTICE_ASK": "repair_request",
    #: "Could you tell me your notice period?" is a plain first ask (S2).
    "PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK": "ask",
    "PHONE_NAME_CONFIRM_CLARIFICATION_TEXT": "name_confirm",
    "PHONE_RESUME_CONFLICT_CLARIFICATION_TEXT": "clarify",
    "PHONE_ASSESSMENT_CLOSING_TEXT": "closing",
    "PHONE_CANDIDATE_END_TEXT": "closing",
    "PHONE_CALLBACK_DEFERRAL_TEXT": "closing",
    "PHONE_CALLBACK_NOTHING_BOOKED_TEXT": "closing",
    "PHONE_GATE_DEFERRAL_GOODBYE_TEXT": "closing",
    "PHONE_OPT_OUT_TEXT": "closing",
    "PHONE_REFUSED_TEXT": "closing",
    "PHONE_SILENCE_GOODBYE_TEXT": "closing",
    "PHONE_WRONG_NUMBER_TEXT": "closing",
    "PHONE_DISCLOSURE_RECORDING_SENTENCE": "statement",
    "PHONE_CONSENT_FAQ_HOW_LONG_TEXT": "statement",
    "PHONE_CONSENT_FAQ_WHO_REVIEWS_TEXT": "statement",
    "PHONE_CONSENT_FAQ_ROLE_UNKNOWN_TEXT": "statement",
    "PHONE_CONSENT_FAQ_COLD_ROLE_UNKNOWN_TEXT": "statement",
    "PHONE_RECONNECT_CONTINUITY_TEXT": "statement",
    "PHONE_COMPANY_REVIEW_RESPONSE": "statement",
    "PHONE_ESSENTIAL_CORRECTION_LEAD": "statement",
    "PHONE_ESSENTIAL_OTHER_TOPIC_LEAD": "statement",
    "PHONE_ESSENTIAL_ASIDE_LEAD": "statement",
    #: "Sorry, I didn't quite catch that." leads an S07 repair ask.
    "PHONE_ESSENTIAL_REPAIR_LEAD": "repair_lead",
    #: Bot statements ("Yes, I can hear you.", "Of course.").
    "PHONE_REPEAT_PRESENCE_LEADS": "statement",
    "PHONE_REASK_VARIATION_PREFIXES": "reask_lead",
}
#: ``PHONE_*`` strings that are prompt text, judge or config values: never
#: spoken to the candidate as fixed copy.
FIXED_COPY_IGNORED = frozenset({
    "PHONE_CALLBACK_POLICY_TEXT", "PHONE_WITHDRAWAL_POLICY_TEXT", "PHONE_ROLE_GROUNDING_TEXT",
    "PHONE_PATIENCE_ENCOURAGEMENT_TEXT", "PHONE_TURN_DISCIPLINE_TEXT", "PHONE_RESUME_CONFLICT_TEXT",
    "PHONE_NO_RESUME_FACTS_TEXT", "PHONE_NO_RESUME_TEXT", "PHONE_PERSONA_TEXT", "PHONE_TTS_EMOTION_TEXT",
    "PHONE_EXPRESSIVENESS_TEXT", "PHONE_PER_TURN_STYLE_TEXT", "PHONE_PER_TURN_STYLE_NO_RESUME_TEXT",
    "PHONE_TURN_STYLE_RIDER", "PHONE_CONFLICT_DROP_ADVANCE_PREFIX", "PHONE_CLARIFICATION_PRIORITY",
    "PHONE_ESSENTIAL_REPAIR_KINDS", "PHONE_JUDGE_GOOGLE_URL", "PHONE_MANDATORY_OBJECTIVE_RES",
    "PHONE_NO_RECORDING", "PHONE_CONSENT_AVAILABILITY_INSTRUCTION", "PHONE_ROLE_GROUNDING_COLD_TEXT",
})


def _candidate_facing(value: Any) -> bool:
    if isinstance(value, str):
        return len(value) > 12 and " " in value.strip()
    if isinstance(value, dict):
        return bool(value) and all(isinstance(v, str) for v in value.values()) and any(
            _candidate_facing(v) for v in value.values())
    if isinstance(value, (tuple, list)):
        return bool(value) and all(isinstance(v, str) for v in value) and any(_candidate_facing(v) for v in value)
    return False


def unmapped_fixed_copy(phone_mod: Any) -> list[str]:
    """Candidate-facing-looking ``PHONE_*`` constants with no explicit row."""
    out = []
    for name in sorted(vars(phone_mod)):
        if not name.startswith("PHONE_") or name in FIXED_COPY_INTENTS or name in FIXED_COPY_IGNORED:
            continue
        if _candidate_facing(getattr(phone_mod, name)):
            out.append(name)
    return out


def fixed_copy_table(phone_mod: Any) -> dict[str, str]:
    """normalized sentence -> intent kind, from the explicit map only."""
    table: dict[str, str] = {}
    for name, kind in FIXED_COPY_INTENTS.items():
        value = getattr(phone_mod, name, None)
        values = (list(value.values()) if isinstance(value, dict)
                  else list(value) if isinstance(value, (tuple, list)) else [value])
        for text in values:
            if not isinstance(text, str) or not text.strip():
                continue
            for sentence in split_sentences(text):
                norm = " ".join(tokens(sentence))
                if norm:
                    table.setdefault(norm, kind)
    return table


# ── the bot turn as heard ────────────────────────────────────────────────
@dataclass(frozen=True)
class BotTurn:
    """What the candidate heard since they last spoke, plus server truth.

    There is deliberately no arm, variant, flag or log field.
    """
    heard: str
    full: str = ""
    phase: str = "screening"
    server_key: str | None = None
    keys: tuple = ()
    plan_text: tuple = ()          # ((key, question text), ...)
    snapshot_objective: str | None = None
    snapshot_phase: str | None = None
    #: The reply the bot planned (snapshot ``fallback_without_prefix``): a
    #: follow-up plan differs from the plan question, a plain re-ask does not.
    snapshot_fallback: str | None = None
    pace: str = "after_bot_turn"
    #: Some forwarded bot words were never played (stall, TTS error, cut).
    lost_audio: bool = False


@dataclass(frozen=True)
class ServerView:
    """Persisted candidate evidence on the server, per plan key."""
    boundary_text: tuple = ()      # ((key, joined candidate text of its boundary), ...)
    covered: tuple = ()            # ((key, (covered keys...)), ...)

    def text_for(self, key: str) -> str:
        parts = [t for k, t in self.boundary_text if k == key]
        parts += [t for k, cov in self.covered for (k2, t) in self.boundary_text if k2 == k and key in cov]
        return " ".join(parts)

    def has_boundary(self, key: str) -> bool:
        return any(k == key for k, _ in self.boundary_text) or any(key in cov for _, cov in self.covered)


@dataclass(frozen=True)
class Intent:
    kind: str
    key: str | None = None
    value: str | None = None
    signal: str = ""
    sentence: str = ""


_SENTENCE = re.compile(r"(?<=[.?!])\s+")


def split_sentences(text: str) -> list[str]:
    return [s.strip() for s in _SENTENCE.split(" ".join((text or "").split())) if s.strip()]


_STOP = frozenset(
    "the and for you your are was what how with that this have has can could would tell about from any not "
    "into our its it's just some been they them their there here does did will which when where who yes also "
    "more most me my please okay great thanks thank".split())


def content_words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", str(text).lower()) if len(w) > 2 and w not in _STOP}


PRESENCE = re.compile(r"\b(?:are you (?:still )?(?:there|with me)|can you (?:still )?hear me|am i audible|"
                      r"(?:are|is) (?:the line|it) (?:clear|okay)|^hello\W*$)", re.I)
REPAIR = re.compile(r"\b(?:didn'?t (?:quite )?catch|couldn'?t (?:quite )?(?:hear|catch)|could you (?:please )?"
                    r"(?:repeat|say (?:that|it) again)|say (?:that|it) (?:again|once more)|once more|you were breaking|"
                    r"(?:got|were) cut off|missed (?:that|the)|one more time)", re.I)
CONFIRM = re.compile(r"\b(?:just to confirm|to confirm|is that (?:right|correct)|did i get (?:that|it) right|"
                     r"have i got (?:that|it) right|correct me if|am i right)\b", re.I)
SAYBACK = re.compile(r"\b(?:you (?:mentioned|said|told me|shared|noted|stated)|you'?ve (?:mentioned|said|shared)|"
                     r"so your|i have your|as you (?:said|mentioned)|noted (?:that|your)|i(?:'ve| have) noted|"
                     r"so it'?s|so that'?s|got it,? so)\b", re.I)
CALLBACK = re.compile(r"\b(?:call you back|better time|what time\b[^?]{0,40}\b(?:works?|would|suit|suits|good|convenient)|"
                      r"when (?:would|can|should) (?:i|we) call|(?:later|another) (?:day|time)\b[^?]{0,30}\bsuit)", re.I)
GO_AHEAD = re.compile(r"\b(?:go ahead|please continue|carry on|i'?m listening)\b", re.I)
IDENTITY = re.compile(r"\b(?:am i (?:speaking|talking) (?:with|to)|is this)\b", re.I)
CONSENT = re.compile(r"\b(?:okay (?:to|if we) (?:continue|carry on|proceed)|is it okay|shall we (?:continue|begin|"
                     r"start)|can we (?:continue|proceed|begin|start)|are you okay to)\b", re.I)
CLOSING = re.compile(r"\b(?:thanks?(?: you)?(?: so much)? for your time|the team will (?:review|be in touch)|"
                     r"goodbye|bye\b|take care)", re.I)
QUESTION_START = re.compile(r"^(?:and |so |also |now |okay,? |great,? |sure,? |got it,? |thanks,? |alright,? )*"
                            r"(?:what|how|which|where|when|why|who|could|can|would|will|do|did|does|are|is|have|has|"
                            r"tell me|walk me|share|describe|may i|were|was)\b", re.I)
#: The bot confirming the ROLE or the call ("just to confirm, this is about
#: the X role") is not a say-back of anything the candidate said.
ROLE_CONFIRM = re.compile(r"\b(?:this is about|the [\w\s-]{0,40}\brole at|this call is|calling about)\b", re.I)
UNIT_CUE = re.compile(r"\b(?:days?|weeks?|months?|years?|lakhs?|lacs?|lpa|ctc|notice|salary|package|k)\b", re.I)
NEGOTIABLE_CUE = re.compile(r"\b(?:negotiab\w*|flexib\w*|open to|discuss\w*|buyout|buy out|earlier|early|"
                            r"sooner|reduce\w*)\b", re.I)


#: Distinctive words that name a plan slot without its plan wording ("how
#: soon could you join?" is the notice question). Ambiguous pay words (ctc,
#: salary, package) name neither current nor expected pay.
SLOT_WORDS: dict[str, frozenset] = {
    "notice_period": frozenset("notice join joining start starting soon availability available relieve "
                               "relieved relieving serve serving onboard".split()),
    "current_ctc": frozenset("current currently drawing earning present presently".split()),
    "expected_ctc": frozenset("expect expecting expected expectation expectations".split()),
    "lives_in_city": frozenset("live living based stay staying located location city area commute".split()),
    "day_shift_ok": frozenset("shift shifts timing timings schedule".split()),
    "talk_time": frozenset("talktime talk dial dialing dialling calls".split()),
    "results_vs_target": frozenset("target targets quota achieve achieved achievement".split()),
    "products_sold": frozenset("product products sell sold selling".split()),
    "intro_summary": frozenset("yourself background introduce".split()),
}
#: Words of any re-ask that carry no new request ("would you be able to").
GENERIC_ASK = frozenset("able selected possible need needed required kindly mind share know let quickly again once "
                        "roughly approximately exactly actually also just still sure okay right now currently "
                        "us here role job position company team period days months were saying said "
                        "mentioned told remind think".split())
#: What a follow-up can ask for beyond the plan question. A facet the
#: candidate's delivered words already satisfy, or one already asked on the
#: key, is no missing part: the question is then a re-ask (review M-1).
FACETS: dict[str, re.Pattern] = {
    "negotiable": re.compile(r"\b(?:negotia\w*|flexib\w*|open to|discuss\w*|adjust\w*)\b", re.I),
    "early": re.compile(r"\b(?:earlier|early|sooner|immediate\w*|buy ?out|if (?:needed|required|necessary))\b", re.I),
    "breakdown": re.compile(r"\b(?:fixed|variable|in[- ]?hand|take[- ]?home|incentives?|bonus|break ?up|"
                            r"components?)\b", re.I),
    "reason": re.compile(r"\b(?:why|reasons?|what made)\b", re.I),
    "detail": re.compile(r"\b(?:example|instance|specific\w*|elaborate|tell me more|walk me through|what kind|"
                         r"how did you|what did you)\b", re.I),
}
SATISFIED: dict[str, re.Pattern | None] = {
    "negotiable": re.compile(r"\b(?:negotia\w*|flexib\w*|open|discuss\w*|adjust\w*|fixed|final)\b", re.I),
    "early": re.compile(r"\b(?:earlier|early|sooner|immediate\w*|buy ?out|can (?:join|start))\b", re.I),
    "breakdown": re.compile(r"\b(?:fixed|variable|in[- ]?hand|take[- ]?home|incentives?|bonus|break ?up)\b", re.I),
    "reason": re.compile(r"\b(?:because|since|reason|due to|so that|as i)\b", re.I),
    "detail": None,
}


def slot_word_key(sentence: str, slot_keys: dict[str, str] | None) -> str | None:
    """The plan key whose distinctive slot words the sentence uses (one slot
    must win outright; a tie names none)."""
    if not slot_keys:
        return None
    words = set(re.findall(r"[a-z0-9]+", str(sentence).lower()))
    hits = {slot: len(words & vocab) for slot, vocab in SLOT_WORDS.items() if slot_keys.get(slot)}
    best = max(hits.values(), default=0)
    if best == 0:
        return None
    winners = [slot for slot, n in hits.items() if n == best]
    return slot_keys[winners[0]] if len(winners) == 1 else None


#: A sentence this close to its plan question repeats it (a re-ask unless a
#: named facet is still unanswered); a narrower one may ask a missing part.
REPEATS_PLAN = 0.6


def asked_facets(sentence: str, question: str, *, slot: str | None = None) -> set[str]:
    """What the sentence asks for: the named facets it mentions (negotiable,
    early joining, pay split, reason, detail), even when the plan question
    mentions them too (a two-part plan question answered by half has a
    missing part), and, for a sentence narrower than its plan question, one
    ``w:`` facet per distinctive content word (no slot or generic re-ask
    word). A facet the delivered answer already covers is no missing part."""
    out = {name for name, rx in FACETS.items() if rx.search(sentence)}
    if plan_overlap(sentence, question or "") < REPEATS_PLAN:
        words = content_words(sentence) - GENERIC_ASK - SLOT_WORDS.get(slot or "", frozenset())
        words -= {w for rx in FACETS.values() for w in words if rx.search(w)}
        out |= {"w:" + w for w in words}
    return out


def facet_satisfied(facet: str, delivered: str) -> bool:
    if facet.startswith("w:"):
        word = facet[2:]
        have = content_words(delivered)
        return word in have or any(len(word) > 4 and h[:5] == word[:5] for h in have)
    rx = SATISFIED.get(facet)
    return bool(rx and rx.search(delivered or ""))


def is_question(sentence: str) -> bool:
    s = sentence.strip()
    return s.endswith("?") or bool(QUESTION_START.match(s))


def plan_overlap(sentence: str, question: str) -> float:
    want = content_words(question)
    return len(content_words(sentence) & want) / len(want) if want else 0.0


def best_plan_key(sentence: str, plan_text: Iterable, *, prefer: str | None = None,
                  threshold: float = 0.4) -> tuple[str | None, float]:
    best_key, best_score = None, 0.0
    for key, question in plan_text:
        score = plan_overlap(sentence, question)
        if score > best_score + 1e-9 or (abs(score - best_score) < 1e-9 and key == prefer and score > 0):
            best_key, best_score = key, score
    return (best_key, best_score) if best_score >= threshold else (None, best_score)


def value_in(text: str, value: str) -> bool:
    """``value`` (numbers or a word run) is said in ``text``."""
    nums = number_values(value)
    if nums:
        return nums <= number_values(text)
    want, have = tokens(value), tokens(text)
    width = len(want)
    return bool(want) and any(have[i:i + width] == want for i in range(len(have) - width + 1))


def sayback_value(sentence: str, delivered: list[str], plan_text: Iterable) -> str | None:
    """The value a say-back repeats: a number in the sentence, or a run of 2+
    content words that is in no plan question. Returned even if the candidate
    never said it (the caller then objects; challenge S1)."""
    nums = number_values(sentence)
    plan_words = set().union(*(content_words(q) for _, q in plan_text)) if plan_text else set()
    if nums:
        return " ".join(sorted(nums))
    # A word value only counts when the candidate really said that run in
    # this call ("you mentioned Koramangala"); otherwise it is not a
    # say-back of the candidate at all (a role confirmation, a reaction).
    words = [w for w in tokens(sentence) if len(w) > 2 and w not in _STOP and w not in plan_words]
    for width in (3, 2):
        for i in range(len(words) - width + 1):
            run = " ".join(words[i:i + width])
            if any(value_in(d, run) for d in delivered):
                return run
    return None


def classify(turn: BotTurn, table: dict[str, str], *, delivered_by_key: dict[str, list[str]] | None = None,
             slot_keys: dict[str, str] | None = None) -> tuple[list[Intent], dict]:
    """Intents of the HEARD text, in spoken order, plus signal counters.

    The last question-bearing intent is primary (documented: a two-question
    turn is answered on its last question; ``multi_question`` counts it).
    """
    delivered_by_key = delivered_by_key or {}
    delivered = [t for lines in delivered_by_key.values() for t in lines]
    plan_text = tuple(turn.plan_text)
    intents: list[Intent] = []
    signals = {"multi_question": False, "text_objective_mismatch": False, "objective_tiebreak": False,
               "secondary_objective_mismatch": False}
    mismatches: list[bool] = []
    objective_key = None
    if turn.snapshot_objective:
        objective_key, _ = best_plan_key(turn.snapshot_objective, plan_text, prefer=turn.server_key, threshold=0.6)
    questions = 0
    for sentence in split_sentences(turn.heard):
        norm = " ".join(tokens(sentence))
        fixed = table.get(norm)
        if fixed is None:
            # A fixed line inside a generated reply ("Alright. <copy>").
            fixed = next((kind for copy, kind in table.items() if len(copy) > 20 and copy in norm), None)
        if fixed is not None:
            if fixed in {"ask", "repair_request"}:
                key = slot_keys.get("notice_period") if slot_keys else None
                key = key or best_plan_key(sentence, plan_text, prefer=turn.server_key, threshold=0.3)[0] \
                    or turn.server_key
                intents.append(Intent(fixed, key, signal="fixed_copy", sentence=sentence))
            else:
                intents.append(Intent(fixed, signal="fixed_copy", sentence=sentence))
            continue
        question = is_question(sentence)
        if turn.phase == "gate":
            if CONSENT.search(sentence):
                intents.append(Intent("gate_consent", signal="text_cue", sentence=sentence))
            elif IDENTITY.search(sentence) and question:
                intents.append(Intent("gate_identity", signal="text_cue", sentence=sentence))
            elif question:
                intents.append(Intent("gate_other", signal="text_cue", sentence=sentence))
            else:
                intents.append(Intent("statement", signal="text", sentence=sentence))
            continue
        if PRESENCE.search(sentence):
            intents.append(Intent("presence", signal="text_cue", sentence=sentence))
            continue
        if CLOSING.search(sentence) and not question:
            intents.append(Intent("closing", signal="text_cue", sentence=sentence))
            continue
        if INVITE.search(sentence):
            intents.append(Intent("qna_invite", signal="text_cue", sentence=sentence))
            continue
        if CALLBACK.search(sentence) and question:
            intents.append(Intent("busy_confirm", signal="text_cue", sentence=sentence))
            continue
        key, score = best_plan_key(sentence, plan_text, prefer=turn.server_key)
        about_candidate = bool({"you", "your", "you're", "you've"} & set(tokens(sentence)))
        lead = bool(SAYBACK.search(sentence) or (CONFIRM.search(sentence) and (
            number_values(sentence) or about_candidate)))
        if lead and not ROLE_CONFIRM.search(sentence):
            skey = _delivered_key(sentence, delivered_by_key) or _slot_key_for(sentence, slot_keys) or key \
                or turn.server_key
            value = sayback_value(sentence, delivered, plan_text)
            if value:
                kind = "confirm" if CONFIRM.search(sentence) or question else "sayback"
                intents.append(Intent(kind, skey, value=value, signal="text_cue", sentence=sentence))
                continue
        if (not question and turn.server_key is not None and number_values(sentence)
                and UNIT_CUE.search(sentence) and _delivered_key(sentence, delivered_by_key)):
            # A model-worded acknowledgement that repeats a value the
            # candidate said ("Thirty days, got it."): a say-back with no lead.
            intents.append(Intent("sayback", _delivered_key(sentence, delivered_by_key),
                                  value=" ".join(sorted(number_values(sentence))), signal="number_ack",
                                  sentence=sentence))
            continue
        if REPAIR.search(sentence) and question:
            intents.append(Intent("repair_request", key or turn.server_key, signal="text_cue", sentence=sentence))
            continue
        if REPAIR.search(sentence):
            intents.append(Intent("repair_lead", signal="text_cue", sentence=sentence))
            continue
        if GO_AHEAD.search(sentence) and not key:
            intents.append(Intent("go_ahead", signal="text_cue", sentence=sentence))
            continue
        if question:
            questions += 1
            if key is not None:
                mismatches.append(objective_key is not None and objective_key != key)
                intents.append(Intent("ask", key, signal=f"text_overlap:{score:.2f}", sentence=sentence))
                continue
            words_key = slot_word_key(sentence, slot_keys)
            if words_key is not None:
                # Reworded: the heard words still name the slot (review M-1).
                mismatches.append(objective_key is not None and objective_key != words_key)
                intents.append(Intent("followup_or_ask", words_key, signal="slot_words", sentence=sentence))
            elif objective_key is not None:
                # The heard words name no plan question: the bot's own
                # objective breaks the tie (a reworded ask or a follow-up).
                signals["objective_tiebreak"] = True
                intents.append(Intent("followup_or_ask", objective_key, signal="objective_tiebreak",
                                      sentence=sentence))
            elif turn.server_key is not None:
                intents.append(Intent("followup", turn.server_key, signal="server_key_tiebreak", sentence=sentence))
            else:
                intents.append(Intent("question", None, signal="text", sentence=sentence))
            continue
        intents.append(Intent("statement", key, signal="text", sentence=sentence))
    signals["multi_question"] = questions > 1
    # N2: the mismatch code is about the PRIMARY (last) question only; an
    # earlier question sentence that differs is a separate counter.
    if mismatches:
        signals["text_objective_mismatch"] = mismatches[-1]
        signals["secondary_objective_mismatch"] = any(mismatches[:-1])
    return intents, signals


def _slot_key_for(sentence: str, slot_keys: dict[str, str] | None) -> str | None:
    if not slot_keys:
        return None
    low = sentence.lower()
    for slot, cues in (("notice_period", ("notice",)), ("expected_ctc", ("expect",)),
                       ("current_ctc", ("current", "ctc", "salary")), ("lives_in_city", ("bangalore", "city", "live")),
                       ("day_shift_ok", ("shift",))):
        if any(c in low for c in cues) and slot_keys.get(slot):
            return slot_keys[slot]
    return None


def _delivered_key(sentence: str, delivered_by_key: dict[str, list[str]]) -> str | None:
    nums = number_values(sentence)
    for key, lines in delivered_by_key.items():
        if any(nums and nums & number_values(t) for t in lines):
            return key
    return None


ANSWERABLE = ("ask", "reask", "followup", "followup_or_ask", "repair_request", "confirm", "sayback", "presence",
              "qna_invite", "busy_confirm", "withdrawal_confirm", "gate_consent", "gate_reask", "gate_identity",
              "gate_other", "name_confirm", "clarify", "question", "closing", "go_ahead")


def primary(intents: list[Intent]) -> Intent | None:
    """The intent the candidate must answer: the last answerable one."""
    for intent in reversed(intents):
        if intent.kind in ANSWERABLE:
            return intent
    return intents[-1] if intents else None


def heard_question(intents: list[Intent]) -> bool:
    return any(i.kind in {"ask", "reask", "followup", "followup_or_ask", "repair_request", "confirm", "question",
                          "gate_consent", "gate_reask", "gate_identity", "gate_other", "busy_confirm",
                          "withdrawal_confirm", "name_confirm", "clarify", "qna_invite"} for i in intents)


TIEBREAK_SIGNALS = frozenset({"objective_tiebreak", "server_key_tiebreak"})


def unheard_reason(turn: BotTurn, intents: list[Intent], full_intents: list[Intent]) -> str | None:
    """Why a lost-audio turn's question was NOT heard (None: it was).

    Review M-2: on a turn with lost audio the topic must come from the HEARD
    words; the objective or the server cursor never supplies it, and a
    question sentence the cut ended inside is not heard either."""
    if not turn.lost_audio or not heard_question(full_intents):
        return None
    main = primary(intents)
    if main is None or not (heard_question(intents) or main.kind in {"presence", "sayback"}):
        return "no_question_heard"
    if main.signal in TIEBREAK_SIGNALS or (main.kind == "question" and main.key is None):
        return "topic_not_heard"
    full_sentences = {" ".join(tokens(s)) for s in split_sentences(turn.full)}
    if " ".join(tokens(main.sentence)) not in full_sentences:
        return "question_cut"
    return None


def complete_questions_heard(heard: str, full: str) -> bool:
    """Audit-side, independent of the decider: some question sentence of the
    full bot text was heard whole (token-equal run inside the heard text)."""
    have = tokens(heard)
    for sentence in split_sentences(full):
        if not is_question(sentence):
            continue
        want = tokens(sentence)
        if want and any(have[i:i + len(want)] == want for i in range(len(have) - len(want) + 1)):
            return True
    return False


# ── the recorded context of each source turn ─────────────────────────────
@dataclass(frozen=True)
class RecordedTurn:
    turn_id: int
    owner: str | None
    gate: bool
    interrupted: bool
    continuation: bool
    control: bool
    recorded_bot: str
    recorded_primary: str | None
    recorded_key: str | None
    previous_id: int | None


def recorded_context(call: Any, table: dict[str, str] | None = None,
                     slot_keys: dict[str, str] | None = None) -> dict[int, RecordedTurn]:
    """For every candidate fact: the historical bot words before it and their
    primary intent (classified exactly like a live turn, objective unknown)."""
    table = table or {}
    plan_text = tuple((q.key, q.text) for q in call.questions)
    keys = tuple(q.key for q in call.questions)
    turns = list(getattr(call, "historical_turns", ()) or ())
    by_id = {f.turn_id: f for f in call.facts}
    out: dict[int, RecordedTurn] = {}
    bot_buffer: list[str] = []
    previous_id = None
    for row in turns:
        if row.get("speaker") == "bot":
            bot_buffer.append(re.sub(r"\[interrupted question\]", "", row.get("text", ""), flags=re.I).strip())
            continue
        fact = by_id.get(row.get("i"))
        if fact is None:
            continue
        text = " ".join(t for t in bot_buffer if t)
        turn = BotTurn(heard=text, full=text, phase="gate" if fact.gate else "screening",
                       server_key=fact.question_key, keys=keys, plan_text=plan_text)
        intents, _ = classify(turn, table, slot_keys=slot_keys)
        main = primary(intents) if text else None
        out[fact.turn_id] = RecordedTurn(
            turn_id=fact.turn_id, owner=fact.question_key, gate=fact.gate, interrupted=fact.interrupted,
            continuation=fact.follows_candidate, control=is_pure_control_utterance(fact.text),
            recorded_bot=text, recorded_primary=main.kind if main else None,
            recorded_key=main.key if main else None, previous_id=previous_id)
        bot_buffer = []
        previous_id = fact.turn_id
    for fact in call.facts:  # facts the transcript rows did not list (synthetic calls)
        out.setdefault(fact.turn_id, RecordedTurn(fact.turn_id, fact.question_key, fact.gate, fact.interrupted,
                                                  fact.follows_candidate, is_pure_control_utterance(fact.text),
                                                  "", None, None, None))
    return out


def recorded_reasks(call: Any, table: dict[str, str] | None = None, *, repairs: bool = False,
                    slot_keys: dict[str, str] | None = None) -> dict[str, int]:
    """How many times the HISTORICAL bot asked a key again (``repairs``:
    asked to repeat it) after the candidate had given content for it (the
    recorded call's own count)."""
    ctx = recorded_context(call, table, slot_keys)
    content: set[str] = set()
    out: dict[str, int] = {}
    for fact in call.facts:
        rec = ctx[fact.turn_id]
        repair = bool(REPAIR.search(rec.recorded_bot or "")) or rec.recorded_primary == "repair_request"
        key = rec.recorded_key or (fact.question_key if repair else None)
        if key in content and (repair if repairs else (
                rec.recorded_primary in {"ask", "followup_or_ask"} and not repair)):
            out[key] = out.get(key, 0) + 1
        if fact.question_key and not fact.gate and not rec.control and fact.text.strip():
            content.add(fact.question_key)
    return out


def followup_overlap(live: str, recorded: str) -> float:
    a, b = content_words(live), content_words(recorded)
    return len(a & b) / max(1, min(len(a), len(b))) if a and b else 0.0
