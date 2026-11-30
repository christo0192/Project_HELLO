"""M036 responsive caller: the candidate's facts card, its traceability check, style.

Test-only, pure Python. A card is extracted ONCE per recorded call (by
``tools.m036_caller_cards build``) and cached outside the repository; this
module never calls a model. ``verify_card`` is deterministic and runs at build
time and again at every load: every fact the persona may state must be
traceable to the candidate's own words in that call (no invented facts).

Rules (design section 3.3 with challenge M6/M7):
T1 evidence cites a candidate turn of this call (gate turns only for consent,
   callback and withdrawal); T2 the quote is a contiguous whole-word run in the
   cited turn; T3 every number in a value is in the number set of ONE of its
   quotes (computed per quote, never on joined quotes); T4 the value's content
   words are in its quotes, a paraphrase keeps 80% of them, and its polarity
   (a negator) matches its quote; T5 a boolean flag needs its cue word; T6 no
   bot turn is cited (else the card is low trust); T7 the plan key is derived
   from the slot by a fixed per-call map, never taken from the model; T8 when a
   quote carries two money or time values, each value sits after its own cue
   word; T9 the value cites the latest evidence turn of its slot and every
   history turn is earlier.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
from typing import Any

from tools.m036_simulator_audit import consent_reply_kind, is_pure_control_utterance, number_values, tokens

CARD_SCHEMA = "m036.caller_card.v1"
VERIFIER_VERSION = "verify-v6"
MAX_QUOTE_WORDS = 60
_AFFIRM_WORDS = frozenset("yes yeah yep yup sure okay ok haan ha ji definitely possible fine".split())
SLOTS = ("intro_summary", "years_experience", "current_role", "day_shift_ok", "current_ctc", "expected_ctc",
         "expected_negotiable", "lives_in_city", "relocation_ok", "notice_period", "early_join", "products_sold",
         "results_vs_target", "talk_time", "tenure_history", "other")
#: Slots that are answers to one plan question (the per-call slot map).
_QUESTION_SLOTS = (
    ("intro_summary", re.compile(r"about yourself|walk me through|introduce yourself|your background", re.I)),
    ("day_shift_ok", re.compile(r"day shift|shifts?\b", re.I)),
    ("expected_ctc", re.compile(r"\bexpect\w*\b[^?]{0,40}\b(?:ctc|salary|compensation|package|pay)\b", re.I)),
    ("current_ctc", re.compile(r"\b(?:current|present)\b.*\b(?:ctc|salary|compensation|package|pay)\b|"
                               r"\b(?:ctc|salary)\b", re.I)),
    ("notice_period", re.compile(r"\bnotice\b", re.I)),
    ("lives_in_city", re.compile(r"\bliving in\b|\bbased in\b|\bbangalore\b|\bbengaluru\b|relocat|which part of",
                                 re.I)),
    ("talk_time", re.compile(r"talk ?time|calls (?:a|per) day|dial", re.I)),
    ("results_vs_target", re.compile(r"\btarget", re.I)),
    ("products_sold", re.compile(r"\bproducts?\b|\bcourses?\b|\bsold\b|\bsell", re.I)),
    ("tenure_history", re.compile(r"how long|tenure|stayed|years at", re.I)),
)
#: Card slots answered under another slot's question.
SLOT_ALIASES = {"expected_negotiable": "expected_ctc", "early_join": "notice_period",
                "relocation_ok": "lives_in_city", "years_experience": "intro_summary",
                "current_role": "intro_summary"}
_UNIT_WORDS = frozenset("days day weeks week months month years year lakh lakhs lac lacs lpa thousand crore crores "
                        "per annum rupees rs inr k ctc".split())
_STOPWORDS = frozenset(
    "the and for you your are was what how with that this have has can could would tell about from any not into "
    "our its it's just some been they them their there here does did will which when where who yes also more most "
    "is am i me my mine we us a an of in on at to be it so do or as by but if then than very really like okay ok "
    "yeah sir madam ma'am um uh hmm actually basically".split())
_NEGATORS = frozenset("not no never nahi nahin cannot cant can't won't wont didn't didnt don't dont haven't havent "
                      "isn't isnt wasn't wasnt couldn't couldnt nope".split())
_CUES_CURRENT = frozenset("current currently present presently now drawing getting earning existing".split())
_CUES_EXPECTED = frozenset("expect expecting expected expectation expectations looking want wanting hike asking".split())
FLAG_CUES = {
    "negotiable": re.compile(r"\b(?:negotia\w*|flexib\w*|open|discuss\w*|adjust\w*|reduce\w*|buy ?out)\b", re.I),
    "early_join": re.compile(r"\b(?:early|earlier|sooner|immediate\w*|buy ?out|can (?:join|start)|start (?:from|by|on)|"
                             r"join (?:in|within|by|from|on))\b",
                             re.I),
}


def slot_for_question(text: str) -> str:
    for slot, pattern in _QUESTION_SLOTS:
        if pattern.search(text or ""):
            return slot
    return "other"


def slot_keys(call: Any) -> dict[str, str]:
    """slot -> plan key, fixed per call (first question matching a slot)."""
    out: dict[str, str] = {}
    for q in call.questions:
        slot = slot_for_question(q.text)
        if slot != "other":
            out.setdefault(slot, q.key)
    for alias, base in SLOT_ALIASES.items():
        if base in out:
            out.setdefault(alias, out[base])
    return out


def _turns(call: Any) -> dict[int, dict]:
    rows = list(getattr(call, "historical_turns", ()) or ())
    if rows:
        return {r["i"]: r for r in rows}
    return {f.turn_id: {"i": f.turn_id, "speaker": "candidate", "text": f.text, "gate": f.gate} for f in call.facts}


def _contains_run(haystack: str, needle: str) -> bool:
    want, have = tokens(needle), tokens(haystack)
    width = len(want)
    return bool(want) and width <= len(have) and any(have[i:i + width] == want for i in range(len(have) - width + 1))


def _content(text: str) -> list[str]:
    return [w for w in tokens(text) if len(w) > 2 and w not in _STOPWORDS and w not in _UNIT_WORDS
            and not number_values(w)]


def negated(text: str) -> bool:
    return any(w in _NEGATORS or w.endswith("n't") for w in tokens(text))


def _bot_before(turns: dict, turn_id: int) -> str:
    for i in range(turn_id - 1, max(-1, turn_id - 6), -1):
        row = turns.get(i)
        if row is not None and row.get("speaker") == "bot":
            return row.get("text", "")
    return ""


def _check_evidence(evidence: Any, turns: dict, *, allow_gate: bool) -> tuple[str | None, bool]:
    """(failed rule or None, cited a bot turn)."""
    if not isinstance(evidence, list) or not evidence:
        return "T1", False
    for ev in evidence:
        if not isinstance(ev, dict) or type(ev.get("turn")) is not int or not isinstance(ev.get("quote"), str):
            return "T1", False
        row = turns.get(ev["turn"])
        if row is None:
            return "T1", False
        if row.get("speaker") != "candidate":
            return "T6", True
        if row.get("gate") and not allow_gate:
            return "T1", False
        quote = ev["quote"]
        if not 1 <= len(tokens(quote)) <= MAX_QUOTE_WORDS or not _contains_run(row.get("text", ""), quote):
            return "T2", False
    return None, False


def _check_value(value: Any, evidence: list, *, paraphrase: bool = False, polarity: bool = True) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > 300:
        return "T4"
    quotes = [ev["quote"] for ev in evidence]
    per_quote = [number_values(q) for q in quotes]
    if not number_values(value) <= set().union(*per_quote):
        return "T3"
    quote_words = set().union(*(set(tokens(q)) for q in quotes))
    words = _content(value)
    if words:
        share = sum(w in quote_words for w in words) / len(words)
        if share < (0.8 if paraphrase else 1.0):
            return "T4"
    if polarity and negated(value) != any(negated(q) for q in quotes):
        return "T4"
    return None


_CUE_RE = re.compile(r"\b(" + "|".join(sorted(_CUES_CURRENT | _CUES_EXPECTED, key=len, reverse=True)) + r")\b",
                     re.I)


def cue_segments(quote: str) -> list[tuple[str | None, set]]:
    """The quote split at money cue words: (cue kind, numbers in the segment).
    Numbers before the first cue belong to that first cue ("8.5 LPA I'm
    expecting")."""
    parts = _CUE_RE.split(quote or "")
    segments: list[tuple[str | None, set]] = []
    lead = number_values(parts[0]) if parts else set()
    for i in range(1, len(parts), 2):
        word = parts[i].lower()
        kind = "current" if word in _CUES_CURRENT else "expected"
        segments.append((kind, number_values(parts[i + 1] if i + 1 < len(parts) else "")))
    if segments and lead:
        segments[0] = (segments[0][0], segments[0][1] | lead)
    elif lead:
        segments.append((None, lead))
    return segments


def _check_t8(slot: str, value: str | None, evidence: list, call_owner: dict[int, str | None],
              keys: dict[str, str], turns: dict | None = None) -> str | None:
    """Current versus expected CTC: a value must sit with its own cue word.
    With both cue kinds in one quote each number goes to the cue before it
    (or the first cue for leading numbers). With no cue the call context
    decides: the cited turn answers the slot's question, or the bot turn just
    before it asked about that slot."""
    if slot not in {"current_ctc", "expected_ctc"} or not value:
        return None
    want = "current" if slot == "current_ctc" else "expected"
    nums = number_values(value)
    if not nums:
        return None
    for ev in evidence:
        quote = ev["quote"]
        if not nums & number_values(quote):
            continue
        segments = cue_segments(quote)
        kinds = {k for k, _ in segments if k}
        turn_text = ((turns or {}).get(ev["turn"]) or {}).get("text", "")
        if not kinds and _WEAK_CURRENT.search(quote) and (_corrects(quote) or _corrects(turn_text)):
            # Review M-8: "No, the fixed part is ..." corrects the CURRENT pay
            # even while the bot is asking the expected figure (the quote may
            # be only the tail of the correcting turn).
            kinds = {"current"}
        if len(kinds) == 2:
            owned = set().union(*(n for k, n in segments if k == want))
            if not nums <= owned:
                return "T8"
        elif kinds and kinds != {want}:
            return "T8"
        elif not kinds and not _asks_pay_slot(_bot_before(turns or {}, ev["turn"]), want):
            # No cue word: the bot turn just before must have asked THIS
            # slot (the transcript owner alone no longer vouches; M-8).
            return "T8"
    return None


#: Pay words that name the current figure only inside a correction (an
#: expected answer may well say "ten lakhs fixed"); "fake" is a common STT
#: form of "fixed" in this corpus.
_WEAK_CURRENT = re.compile(r"\b(?:fixed|fix|fake|basic)\b", re.I)
_CORRECTION = re.compile(r"^\W*(?:no+|nope|sorry|actually|i mean|wait|correction|not)\b", re.I)
#: "<figure> I said, that is my fixed": restating a value already given.
_RESTATED = re.compile(r"\b(?:i (?:said|told you|mentioned)|as i said|like i said|i meant)\b", re.I)


def _corrects(text: str) -> bool:
    return bool(_CORRECTION.match(text or "") or _RESTATED.search(text or ""))


def _asks_pay_slot(bot: str, want: str) -> bool:
    low = (bot or "").lower()
    expect = re.search(r"\bexpect|\blooking for\b|\bhike\b", low)
    if want == "expected":
        return bool(expect)
    current = re.search(r"\b(?:current|currently|present|right now|at the moment|drawing|existing)\b", low)
    pay = re.search(r"\b(?:ctc|salary|package|compensation|pay)\b", low)
    return bool(current) or (bool(pay) and not expect)


def _check_history(fact: dict) -> str | None:
    evidence = fact.get("evidence") or []
    latest = max(ev["turn"] for ev in evidence)
    for old in fact.get("history") or []:
        if not isinstance(old, dict) or not old.get("evidence"):
            return "T9"
        if any(type(ev.get("turn")) is not int or ev["turn"] >= latest for ev in old["evidence"]
               if isinstance(ev, dict)):
            return "T9"
    return None


def verify_card(card: dict, call: Any) -> tuple[dict, dict]:
    """(verified card, report). Failing facts/points are DROPPED, never fixed."""
    turns = _turns(call)
    owners = {f.turn_id: f.question_key for f in call.facts}
    keys = slot_keys(call)
    out = copy.deepcopy(card if isinstance(card, dict) else {})
    dropped: list[dict] = []
    bot_cited = False
    total = 0
    facts_in = out.get("facts") if isinstance(out.get("facts"), list) else []
    facts: list[dict] = []
    seen_slots: set[str] = set()
    seen_ids: set[str] = set()
    for fact in facts_in:
        total += 1
        fid = fact.get("id") if isinstance(fact, dict) else None
        rule = None
        if not isinstance(fact, dict) or not isinstance(fid, str) or fid in seen_ids:
            rule = "schema"
        elif fact.get("slot") not in SLOTS:
            rule = "schema"
        elif fact["slot"] != "other" and fact["slot"] in seen_slots:
            rule = "duplicate_slot"
        if rule is None:
            rule, bot = _check_evidence(fact.get("evidence"), turns, allow_gate=False)
            bot_cited = bot_cited or bot
        if rule is None:
            polarity = fact["slot"] not in {"current_ctc", "expected_ctc", "notice_period", "talk_time",
                                            "years_experience", "tenure_history"}
            rule = _check_value(fact.get("value"), fact["evidence"], polarity=polarity)
        if rule is None:
            rule = _check_t8(fact["slot"], fact.get("value"), fact["evidence"], owners, keys, turns)
        if rule is None:
            for old in fact.get("history") or []:
                if not isinstance(old, dict):
                    rule = "T9"
                    break
                rule, bot = _check_evidence(old.get("evidence"), turns, allow_gate=False)
                bot_cited = bot_cited or bot
                rule = rule or _check_value(old.get("value"), old.get("evidence") or [], polarity=False)
                if rule:
                    break
            rule = rule or _check_history(fact)
        if rule is None:
            flags = fact.get("flags") or {}
            if not isinstance(flags, dict) or set(flags) - set(FLAG_CUES):
                rule = "T5"
            else:
                joined = " ".join(ev["quote"] for ev in fact["evidence"])
                # A bare "yes" / "no" carries a flag only when the bot turn just
                # before the cited turn asked about that very thing.
                asked = " ".join(_bot_before(turns, ev["turn"]) for ev in fact["evidence"])
                said = set(tokens(joined))
                kept = {}
                for name, flag in flags.items():
                    topic = bool(FLAG_CUES[name].search(asked))
                    bad = (flag is True and not (FLAG_CUES[name].search(joined) or topic and said & _AFFIRM_WORDS)
                           or flag is False and not negated(joined) or flag not in (True, False, None))
                    if bad:
                        # The unverified FLAG is removed (never fixed); the
                        # value it rode on is still checked on its own.
                        total += 1
                        dropped.append({"id": fid, "rule": "T5", "part": f"flag:{name}"})
                        kept[name] = None
                    else:
                        kept[name] = flag
                fact["flags"] = kept
        if rule:
            dropped.append({"id": fid if isinstance(fid, str) else None, "rule": rule})
            continue
        seen_ids.add(fid)
        seen_slots.add(fact["slot"])
        fact["key"] = keys.get(fact["slot"])  # T7: derived, never the model's
        facts.append(fact)
    out["facts"] = facts
    answers_in = out.get("answers") if isinstance(out.get("answers"), dict) else {}
    plan_keys = {q.key for q in call.questions}
    answers: dict[str, dict] = {}
    for key, row in answers_in.items():
        if key not in plan_keys or not isinstance(row, dict):
            dropped.append({"id": f"answers:{key}", "rule": "schema"})
            continue
        points = []
        for point in row.get("points") or []:
            total += 1
            if not isinstance(point, dict) or not isinstance(point.get("id"), str):
                dropped.append({"id": None, "rule": "schema"})
                continue
            rule, bot = _check_evidence(point.get("evidence"), turns, allow_gate=False)
            bot_cited = bot_cited or bot
            if rule is None and any(owners.get(ev["turn"]) != key for ev in point["evidence"]):
                # T7 for answer points: a point of a plan question cites turns
                # the transcript gives to THAT question (an early answer to
                # another question is a slot fact, never a point).
                rule = "T7"
            if rule:
                dropped.append({"id": point["id"], "rule": rule})
                continue
            if _check_value(point.get("text"), point.get("evidence") or [], paraphrase=True):
                # The persona speaks quotes, never paraphrases: an untraceable
                # paraphrase is discarded, the verified quotes stay.
                point = {k: v for k, v in point.items() if k != "text"}
                point["text_dropped"] = True
            points.append(point)
        answers[key] = {"points": points}
    out["answers"] = answers
    asked = []
    for q in out.get("asked") or []:
        total += 1
        rule, bot = (_check_evidence(q.get("evidence"), turns, allow_gate=False) if isinstance(q, dict)
                     else ("schema", False))
        bot_cited = bot_cited or bot
        if rule:
            dropped.append({"id": q.get("id") if isinstance(q, dict) else None, "rule": rule})
            continue
        asked.append(q)
    out["asked"] = asked
    for name, field_name in (("consent", "value"), ("callback", "asked"), ("withdrawal", "withdrew")):
        row = out.get(name) if isinstance(out.get(name), dict) else {}
        evidence = row.get("evidence") or []
        value = row.get(field_name)
        positive = value in {"granted", "refused"} if name == "consent" else value is True
        if positive:
            total += 1
            rule, bot = _check_evidence(evidence, turns, allow_gate=True)
            bot_cited = bot_cited or bot
            if not rule and name == "consent":
                kinds = {consent_reply_kind(ev["quote"]) for ev in evidence}
                if (value == "granted" and "affirmative" not in kinds and not _please_go_ahead(evidence)) or (
                        value == "refused" and "refusal" not in kinds):
                    rule = "T5"
            if not rule and name == "callback" and row.get("when") is not None:
                rule = _check_value(row.get("when"), evidence, polarity=False)
            if rule:
                dropped.append({"id": name, "rule": rule})
                row = {field_name: "unclear" if name == "consent" else False, "evidence": []}
        out[name] = {**{field_name: "absent" if name == "consent" else False, "evidence": []}, **row}
    trust = "low" if bot_cited or (total and len(dropped) / total > 0.2) else "ok"
    report = {"verifier": VERIFIER_VERSION, "facts_total": total, "facts_dropped": len(dropped),
              "dropped": dropped, "bot_turn_cited": bot_cited, "trust": trust}
    out["verification"] = report
    out["slot_keys"] = keys
    return out, report


def _please_go_ahead(evidence: list) -> bool:
    """ "Please" / "go ahead" alone, in reply to "is it okay to continue?"."""
    return any(set(tokens(ev["quote"])) & {"please", "ahead", "continue", "proceed"} for ev in evidence)


def card_digest(card: dict) -> str:
    return hashlib.sha256(json.dumps(card, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()


# -- style traits ------------------------------------------------------------
_BACKCHANNEL = frozenset("yes yeah ok okay hmm mm haan ji right sure achha accha hm mhm".split())
_REPEAT = re.compile(r"\b(?:repeat|again|pardon|come again|didn'?t get|didn'?t catch)\b", re.I)
_PRESENCE = re.compile(r"\b(?:hello|hear|there)\b", re.I)
_ACK_LEAD = frozenset("yes yeah ok okay sure right haan ji so actually basically".split())
_FILLER = frozenset("um uh like actually basically hmm".split())
_HINGLISH = frozenset("haan nahi nahin hai ka ki ke mein kya toh ji theek achha accha karta karti hoon hu matlab "
                      "bhi aur par se ko woh yeh kuch bahut".split())


def _rate(num: int, den: int) -> dict:
    return {"num": num, "den": den, "rate": round(num / den, 4) if den else 0.0}


def _pct(values: list[int], q: float) -> int:
    if not values:
        return 0
    values = sorted(values)
    return values[min(len(values) - 1, int(round(q * (len(values) - 1))))]


def measure_style(call: Any) -> dict:
    """Deterministic, auditable style traits of the recorded candidate."""
    facts = [f for f in call.facts if not f.gate and f.text.strip()]
    rows = list(getattr(call, "historical_turns", ()) or ())
    previous_bot: dict[int, str] = {}
    last_bot = ""
    for row in rows:
        if row.get("speaker") == "bot":
            last_bot = row.get("text", "")
        else:
            previous_bot[row["i"]] = last_bot
    answers = [f for f in facts if not is_pure_control_utterance(f.text)]
    words = [len(tokens(f.text)) for f in answers]
    all_words = [w for f in facts for w in tokens(f.text)]
    median = _pct(words, 0.5)
    verbosity = "terse" if median <= 4 else "brief" if median <= 12 else "normal" if median <= 30 else "talkative"
    backchannel = sum(1 for f in facts if 0 < len(tokens(f.text)) <= 3 and set(tokens(f.text)) <= _BACKCHANNEL
                      and (f.interrupted or "?" not in previous_bot.get(f.turn_id, "?")))
    controls = [f for f in facts if is_pure_control_utterance(f.text)]
    hinglish = sum(w in _HINGLISH for w in all_words)
    share = hinglish / len(all_words) if all_words else 0.0
    digits = sum(bool(re.search(r"\d", f.text)) for f in facts)
    numbers = sum(bool(number_values(f.text)) for f in facts)
    lower = sum(f.text == f.text.lower() for f in facts)
    punct = sum(f.text.rstrip()[-1:] in ".?!" for f in facts)
    return {
        "answer_words": {"p25": _pct(words, 0.25), "median": median, "p75": _pct(words, 0.75),
                         "p90": _pct(words, 0.9), "n": len(words)},
        "verbosity": verbosity,
        "short_share": _rate(sum(len(tokens(f.text)) <= 3 for f in facts), len(facts)),
        "split_rate": _rate(sum(f.follows_candidate for f in facts), len(facts)),
        "barge_rate": _rate(sum(f.interrupted for f in facts), len(facts)),
        "backchannel_rate": _rate(backchannel, len(facts)),
        "repeat_request_rate": _rate(sum(bool(_REPEAT.search(f.text)) for f in controls), len(facts)),
        "presence_rate": _rate(sum(bool(_PRESENCE.search(f.text)) for f in controls), len(facts)),
        "ack_lead_rate": _rate(sum(bool(tokens(f.text)) and tokens(f.text)[0] in _ACK_LEAD for f in answers),
                               len(answers)),
        "filler_per_100w": round(100 * sum(w in _FILLER for w in all_words) / len(all_words), 2) if all_words else 0.0,
        "hinglish_share": round(share, 4),
        "mix": "none" if share < 0.01 else "light" if share < 0.08 else "heavy",
        "number_form": _rate(digits, numbers),
        "surface": {"lowercase": _rate(lower, len(facts)), "terminal_punctuation": _rate(punct, len(facts))},
        "questions_asked": sum(1 for f in facts if f.question_key is None and "?" in f.text),
    }


def deterministic_card(call: Any) -> dict:
    """A card built with no model: ownership, consent kind and style only.

    It drives the zero-cost path (templates and reuse); it carries no facts,
    so the persona declines what it cannot quote."""
    answers = {q.key: {"points": [], "recorded_turns": [f.turn_id for f in call.facts if f.question_key == q.key]}
               for q in call.questions}
    gate = [f for f in call.facts if f.gate and f.text.strip()]
    consent = {"value": "absent", "evidence": []}
    for fact in gate:
        kind = consent_reply_kind(fact.text)
        if kind in {"affirmative", "refusal"}:
            consent = {"value": "granted" if kind == "affirmative" else "refused",
                       "evidence": [{"turn": fact.turn_id, "quote": " ".join(tokens(fact.text)[:40])}]}
    card = {"schema": CARD_SCHEMA, "source_id": call.source_id, "source_sha256": call.source_sha256,
            "extraction": {"status": "deterministic_only", "model": None, "prompt_version": None},
            "facts": [], "answers": answers, "asked": [], "consent": consent,
            "callback": {"asked": False, "when": None, "evidence": []},
            "withdrawal": {"withdrew": False, "evidence": []}, "style": measure_style(call)}
    verified, _ = verify_card(card, call)
    for key, row in answers.items():
        verified["answers"].setdefault(key, {"points": []})["recorded_turns"] = row["recorded_turns"]
    return verified


def facts_for_key(card: dict, key: str | None) -> list[dict]:
    if key is None:
        return []
    return [f for f in card.get("facts") or [] if f.get("key") == key]


def fact_quotes(card: dict, key: str | None) -> list[str]:
    quotes = [ev["quote"] for f in facts_for_key(card, key) for ev in f.get("evidence") or []]
    for point in (card.get("answers") or {}).get(key or "", {}).get("points") or []:
        quotes += [ev["quote"] for ev in point.get("evidence") or []]
    return quotes
