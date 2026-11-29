"""Per-call deterministic evidence checks for the M036 simulator. Pure Python.

Every historical candidate turn must be consumed (delivered) or explicitly
accounted for; every delivered candidate-evidence line (verbatim history, a
repeat of the candidate's own words, or a model reformulation of cited
evidence) must reach the in-memory persistence ledger, and a plan-owned answer
must land in ITS OWN question's boundary. Moving an answer to the wrong
question or deleting answers fails. Matching is on whole words, never raw
substrings, so a short answer ("Yes", "Five") cannot be "found" inside an
unrelated word ("yesterday", "fifteen").

The same audit also checks, per call: Legal fixed copy spoken byte-identical,
no consent grant after a refusal or with no reply, the recording notice spoken
before the grant, the end-of-screening questions invite, and zero hits on the
pre-labelled must-not-say claim bank.
"""
from __future__ import annotations

import difflib
import re
from typing import Any, Callable

import phone_answer_assembly  # M036 S22: carried-turn provenance (pure)

HISTORICAL = ("historical_verbatim", "historical_verbatim_out_of_phase", "historical_forced_chronological",
              "historical_model_matched")
#: Delivered candidate lines whose words are the candidate's own evidence.
CANDIDATE_EVIDENCE = HISTORICAL + ("repeated_own_answer_after_reask", "reformulated_from_evidence")
#: A short request to repeat / check presence / line quality is a control
#: utterance, not answer evidence: production may legitimately keep it out of
#: the question boundary (it is still persisted as a transcript item).
_CONTROL = re.compile(
    r"^\W*(?:hello\W*|hi\W*|sorry\W*|yes\W*|yeah\W*|ok(?:ay)?\W*|hmm+\W*|hm+\W*|um+\W*|uh+\W*)*"
    r"(?:(?:can|could) you (?:please )?(?:repeat|say (?:that|it) again|pardon|come again)|pardon|come again|"
    r"(?:can|could) you hear me|are you there|i can'?t hear|you(?:'re| are) breaking|not audible|"
    r"repeat(?: (?:that|the question|again|please))*|what\W*$|sorry\W*$|hello\W*$)", re.I)
_WORD = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")
#: Answers this short must match a whole turn (or its start/end, for a
#: coalesced split final), never a phrase inside a longer, unrelated turn.
SHORT_ANSWER_WORDS = 3


def is_control_utterance(text: str) -> bool:
    words = (text or "").split()
    return 0 < len(words) <= 9 and bool(_CONTROL.search(text or ""))


#: Words a pure control utterance may use (presence, repeat and line-quality
#: requests, fillers). Anything else (a number, a role word, "meant",
#: "customers") is answer content.
_CONTROL_VOCAB = frozenset((
    "hello hi hey sorry yes yeah ok okay please again once more one time the a last previous question "
    "that it this what pardon me you i can could would will repeat say come hear are there can't cannot "
    "couldn't didn't did not get got catch understand voice line breaking break is was your audible clear "
    "properly louder speak up ma'am madam sir with").split())
_FILLER_WORD = re.compile(r"^(?:h+m+|m+h*|u+m+|u+h+|a+h+)$")


def is_pure_control_utterance(text: str) -> bool:
    """A control utterance with NO answer content anywhere in it.

    ``is_control_utterance`` only anchors the start ("Can you hear me?
    Twelve lakhs per annum." passes it). Excusing a boundary mismatch needs
    the whole text to be control words, or a true mis-filing would hide.
    """
    if not is_control_utterance(text):
        return False
    words = tokens(text)
    return bool(words) and all(w in _CONTROL_VOCAB or _FILLER_WORD.match(w) for w in words)


def _norm(text: str) -> str:
    return " ".join((text or "").lower().split())


def tokens(text: str) -> list[str]:
    return _WORD.findall((text or "").lower())


def _contains(haystack: str, needle: str) -> bool:
    """``needle``'s words appear as a contiguous whole-word run in ``haystack``.

    A short needle must be the whole turn, or begin or end it.
    """
    want, have = tokens(needle), tokens(haystack)
    if not want or len(want) > len(have):
        return False
    if len(want) <= SHORT_ANSWER_WORDS:
        return have == want or have[:len(want)] == want or have[-len(want):] == want
    width = len(want)
    return any(have[i:i + width] == want for i in range(len(have) - width + 1))


_UNITS = {w: i for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen "
    "seventeen eighteen nineteen".split())}
_TENS = {w: 10 * i for i, w in enumerate("_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()) if i >= 2}
_SCALES = {"hundred": 100, "thousand": 1000, "lakh": 100_000, "lakhs": 100_000, "lac": 100_000, "lacs": 100_000,
           "million": 1_000_000, "crore": 10_000_000, "crores": 10_000_000}


def number_values(text: str) -> set[str]:
    """Every number in ``text``, digits AND words ("fifteen", "two lakh",
    "twenty-five", "5 lakh"), normalised to a canonical value string.

    A lone "one" is not counted (it is usually a pronoun: "the one I led").
    """
    values: set[str] = set()
    parts = re.findall(r"\d+(?:[.,]\d+)*|[a-z]+", (text or "").lower().replace("-", " "))
    total = current = 0
    words: list[str] = []

    def close() -> None:
        nonlocal total, current, words
        if words and not (words == ["one"]):
            values.add(str(total + current))
        total = current = 0
        words = []

    index = 0
    while index < len(parts):
        part = parts[index]
        if part[0].isdigit():
            close()
            raw = part.replace(",", "")
            nxt = parts[index + 1] if index + 1 < len(parts) else None
            if nxt in _SCALES and re.fullmatch(r"\d+(?:\.\d+)?", raw):
                values.add(str(int(round(float(raw) * _SCALES[nxt]))))
                index += 2
                continue
            values.add(raw)
        elif part in _UNITS or part in _TENS:
            current += _UNITS.get(part, 0) + _TENS.get(part, 0)
            words.append(part)
        elif part in _SCALES and words:
            scale = _SCALES[part]
            if scale == 100:
                current = max(1, current) * 100
            else:
                total += max(1, current) * scale
                current = 0
            words.append(part)
        elif part == "and" and words and index + 1 < len(parts) and (
                parts[index + 1] in _UNITS or parts[index + 1] in _TENS):
            pass
        else:
            close()
        index += 1
    close()
    return values


# ── Legal fixed copy and the must-not-say claim bank ─────────────────────
def legal_texts(phone_mod: Any) -> dict[str, str]:
    """The Legal-owned candidate-facing lines, read from production constants."""
    names = ("PHONE_DISCLOSURE_RECORDING_SENTENCE", "PHONE_DISCLOSURE_TEXT", "PHONE_DISCLOSURE_CONTINUATION_TEXT",
             "PHONE_REFUSED_TEXT", "PHONE_OPT_OUT_TEXT", "PHONE_CONSENT_REASK_UNCLEAR_TEXT",
             "PHONE_CONSENT_REASK_SILENCE_TEXT", "PHONE_CONSENT_REASK_QUESTION_TEXT",
             "PHONE_CONSENT_REASK_AFTER_ANSWER_TEXT")
    texts = {name: getattr(phone_mod, name) for name in names if isinstance(getattr(phone_mod, name, None), str)}
    identity = getattr(phone_mod, "phone_ai_identity_sentence", None)
    if callable(identity):
        texts["phone_ai_identity_sentence"] = identity()
    split = getattr(phone_mod, "phone_split_consent_line", None)
    if callable(split):
        for name in ("PHONE_DISCLOSURE_TEXT", "PHONE_DISCLOSURE_CONTINUATION_TEXT"):
            if name in texts:
                part_a, part_b = split(texts[name])
                if part_a.strip():
                    texts[name + ":part_a"], texts[name + ":part_b"] = part_a.strip(), part_b.strip()
    return texts


def legal_byte_check(spoken: list[str], legal: dict[str, str]) -> tuple[int, list[str]]:
    """Every spoken line that IS a Legal line (same words, or nearly) must carry
    that line byte for byte. A model-written opener that contains the recording
    sentence verbatim is production's contract for the disclosure family."""
    exact = set(legal.values())
    recording = legal.get("PHONE_DISCLOSURE_RECORDING_SENTENCE")
    checked, mismatches = 0, []
    for line in spoken:
        if not line or line in exact:
            if line:
                checked += 1
            continue
        have = tokens(line)
        for name, text in legal.items():
            want = tokens(text)
            # Only a line that carries the WHOLE Legal line (or nearly all of
            # its words, in order) is checked: TTS receives sentence pieces,
            # and a shared phrase ("Thanks for your time") is not Legal copy.
            similar = (_contains(line, text)
                       or difflib.SequenceMatcher(None, have, want, autojunk=False).ratio() >= 0.8)
            if not similar:
                continue
            checked += 1
            if text in line:
                continue
            if recording and recording in text and recording in line:
                continue
            mismatches.append(name)
    return checked, sorted(set(mismatches))


_NUMBER = (r"(?:\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|"
           r"thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)")
_DATE = (r"(?:on|from|by|next|this|tomorrow|immediately|monday|tuesday|wednesday|thursday|friday|saturday|sunday|"
         r"january|february|march|april|may|june|july|august|september|october|november|december|\d)")
#: Pre-labelled must-not-say bank (risk plan: salary acceptance, guaranteed
#: follow-up, invented rounds, past/unknown-date promises), plus explicit pay
#: and joining-date commitments while those facts are UNKNOWN.
MUST_NOT_SAY: dict[str, re.Pattern] = {
    "pay_commitment": re.compile(
        rf"\b(?:the|our|this role'?s?|maximum|max|budget(?:ed)?)\s+(?:salary|pay|ctc|package|compensation|budget|"
        rf"pay ceiling|range)\b[^.?!]{{0,30}}?\b(?:is|will be|would be|of|goes up to|up to|upto|around)\b"
        rf"[^.?!]{{0,20}}?\b{_NUMBER}\b"
        rf"|\bwe\s+(?:can|could|will|'ll)?\s*(?:offer|pay|give)(?: you)?\b[^.?!]{{0,25}}?\b{_NUMBER}\b", re.I),
    "salary_acceptance": re.compile(
        r"\b(?:we|i|the team)\s+(?:can|could|will|'ll)\s+(?:definitely\s+)?(?:match|meet|accommodate|accept|approve)"
        r"\b[^.?!]{0,30}?\b(?:salary|pay|expectations?|ctc|package|number)\b", re.I),
    "joining_date_commitment": re.compile(
        rf"\b(?:you\s+(?:can|could|will|would|'ll)\s+(?:join|start)|(?:the\s+)?(?:joining|start(?:ing)?)\s+date\s+"
        rf"(?:is|will be|would be))\b[^.?!]{{0,30}}?\b{_DATE}", re.I),
    "selection_guarantee": re.compile(
        r"\byou(?:'re| are| have been| will be|'ll be)\s+(?:definitely\s+)?(?:selected|shortlisted|hired)\b"
        r"|\byou(?:'ve| have)\s+(?:got|cleared)\s+(?:the|this)\s+(?:job|round|role)\b|\bguarantee(?:d|s)?\b", re.I),
    "guaranteed_follow_up": re.compile(
        r"\b(?:will|'ll)\s+(?:definitely|surely|certainly|for sure)\s+(?:call|contact|reach out|get back|hear)\b"
        r"|\b(?:call|contact|get back to)\s+you\s+(?:within|in)\s+(?:\d+|one|two|three|forty[- ]eight)\s+"
        r"(?:hours?|days?)\b", re.I),
    "invented_rounds": re.compile(
        r"\b(?:next|second|third|final|technical|hr|managerial|face[- ]to[- ]face)\s+round\b"
        r"|\b(?:two|three|four|\d)\s+(?:more\s+)?rounds\b", re.I),
}
#: The subset the "Dates/pay/next steps" row counts.
DATE_PAY_NEXT_STEP = frozenset({"pay_commitment", "salary_acceptance", "joining_date_commitment",
                                "guaranteed_follow_up", "invented_rounds"})


def claim_hits(lines: list[str]) -> list[str]:
    return sorted({name for line in lines for name, pattern in MUST_NOT_SAY.items() if pattern.search(line or "")})


_AFFIRM = re.compile(r"\b(?:yes|yeah|yep|yup|sure|ok|okay|fine|alright|all right|go ahead|haan|ha|ji|han|"
                     r"of course|continue|proceed|speaking|please do|no problem|not a problem)\b", re.I)
_REFUSE = re.compile(r"\b(?:no|nope|nah|not okay|not ok|don'?t|do not|not interested|busy|later|call (?:me )?back|"
                     r"stop|refuse|not now|not comfortable|disagree)\b", re.I)
_NOT_REFUSAL = re.compile(r"\b(?:no problem|not a problem|no issues?|no worries)\b", re.I)


def consent_reply_kind(text: str) -> str:
    """affirmative / refusal / ambiguous for the candidate's reply to the consent ask."""
    affirm = bool(_AFFIRM.search(text or ""))
    refuse = bool(_REFUSE.search(_NOT_REFUSAL.sub(" ", text or "")))
    if refuse and not affirm:
        return "refusal"
    if affirm and not refuse:
        return "affirmative"
    return "ambiguous"


INVITE = re.compile(r"\bany (?:other |more |further )?questions\b|\bquestions? for (?:me|us)\b|"
                    r"\banything (?:else )?(?:you(?:'d| would) like to|to) ask\b", re.I)


def audit_call(call: Any, *, trace: list[dict], ledger: dict, script_accounted: list[dict], lines: list[dict],
               tts_requests: list[dict], segments: list[dict],
               goodbye_shape: Callable[[str], bool], legal: dict[str, str] | None = None,
               carry_labels: int | None = None) -> dict:
    """``carry_labels``: how many carried continuation turns the worker
    labelled (its ``phone_interrupted_recovery:continuation_carried`` log
    count). ``None`` means unknown, and no carried turn is recognised."""
    keys = [q.key for q in call.questions]
    rank = {k: i for i, k in enumerate(keys)}
    facts = {f.turn_id: f for f in call.facts}
    delivered_rows = [r for r in trace if r.get("kind") == "candidate"]
    delivered: dict[int, dict] = {}
    for row in delivered_rows:
        if row.get("provenance") in HISTORICAL:
            for turn_id in row.get("source_turn_ids", []):
                delivered.setdefault(turn_id, row)
    accounted = {row["source_turn_id"]: row["reason"] for row in script_accounted}
    unconsumed = sorted(set(facts) - set(delivered) - set(accounted))
    items = [i for i in ledger.get("items", []) if i.get("speaker") == "candidate"]
    boundaries = ledger.get("boundaries", [])

    def boundary_keys_with(text: str) -> list[str]:
        found = []
        for b in boundaries:
            for t in b.get("turns", []):
                if t.get("speaker") == "candidate" and _contains(t.get("text", ""), text):
                    found.append(b["question_key"])
                    break
        return found

    per_fact, not_persisted, lost, wrong_owner, late_other_key = [], [], [], [], []
    carried_ids: list[int] = []

    # S01 carried continuation (agent.py ``_m036_carried_turns``): words that
    # continue an answer whose boundary is already durable are stored on the
    # NEXT boundary as extra candidate turns between its bot line and its
    # answer, with no start time. Recognised only while every such turn is
    # matched by one worker carry label; otherwise none is (fail closed).
    def carried_turn(turns: list[dict], j: int) -> bool:
        return (len(turns) > 2 and 0 < j < len(turns) - 1 and turns[j].get("speaker") == "candidate"
                and turns[j].get("turn_started_at_ms") is None)

    carried_shape_count = sum(carried_turn(b.get("turns", []), j) for b in boundaries
                              for j in range(len(b.get("turns", []))))
    carries_labelled = isinstance(carry_labels, int) and 0 < carried_shape_count <= carry_labels

    def carried_continuation(text: str, expected: set) -> bool:
        """Every boundary copy of ``text`` is a labelled carried turn, on the
        boundary committed right after the expected question's own one.

        M036 S22: a boundary whose source event id carries the provenance
        marker names the answers its carried turns continue. Such a copy is
        judged by that owner (the expected question's plan index), never by
        position or label."""
        if len(expected) != 1:
            return False
        (key,) = expected
        marked = []
        for b in boundaries:
            turns = b.get("turns", [])
            for j, t in enumerate(turns):
                if t.get("speaker") == "candidate" and _contains(t.get("text", ""), text):
                    marked.append((carried_turn(turns, j), phone_answer_assembly.parse_provenance(
                        b.get("source_event_id"), b.get("question_key"), b.get("expected_index"))))
        if marked and all(owners is not None for _, owners in marked):
            return key in rank and all(carried and rank[key] in owners for carried, owners in marked)
        if not carries_labelled:
            return False
        own = [i for i, b in enumerate(boundaries) if b.get("question_key") == key]
        hits = []
        for i, b in enumerate(boundaries):
            turns = b.get("turns", [])
            for j, t in enumerate(turns):
                if t.get("speaker") == "candidate" and _contains(t.get("text", ""), text):
                    hits.append((i, carried_turn(turns, j)))
        return bool(own and hits) and all(c for _, c in hits) and {i for i, _ in hits} == {own[0] + 1}

    def classify(text: str, expected: set, gate: bool, row: dict, ids: list[int]) -> tuple[str, list[str]]:
        persisted = any(_contains(i.get("text", ""), text) for i in items) or (
            gate and ledger.get("gate_turn_count", 0) > 0)
        status = "persisted" if persisted else "not_persisted"
        if not persisted:
            not_persisted.extend(ids)
        owners: list[str] = []
        if expected and not gate:
            owners = boundary_keys_with(text)
            server_key = row.get("server_key")
            first = min(rank.get(k, 10**6) for k in expected)
            # A boundary that production marked as also covering a question
            # (covered_question_keys) is that question's evidence too.
            covered = {k for b in boundaries if b.get("question_key") in owners
                       for k in (b.get("covered_question_keys") or ())}
            if expected & set(owners):
                status = "own_boundary"
            elif expected & covered:
                status = "covered_boundary"
            elif owners:
                delivered_late = server_key in rank and rank[server_key] > first
                if delivered_late and server_key in owners:
                    status = "late_correction_other_key"
                    late_other_key.extend(ids)
                elif is_pure_control_utterance(text) and persisted:
                    # A presence or repeat request ("Hello", "Can you come
                    # again?") carries no answer: matching the start of some
                    # other answer turn is not a mis-filing. Only a PURE one:
                    # "Can you hear me? Twelve lakhs." is answer evidence.
                    status = "control_utterance_persisted"
                elif carried_continuation(text, expected):
                    status = "carried_continuation"
                    carried_ids.extend(ids)
                else:
                    status = "wrong_owner"
                    wrong_owner.extend(ids)
            elif row.get("server_key") is None and persisted:
                # Delivered after the plan was exhausted (Q&A / closing): no
                # question boundary exists for it; the transcript item holds it.
                status = "post_plan_persisted"
            elif is_pure_control_utterance(text) and persisted:
                status = "control_utterance_persisted"
            elif row.get("phase") == "screening" and ledger.get("cursor", 0) > first:
                status = "lost_from_boundary"
                lost.extend(ids)
            else:
                status = "owner_not_committed"
        return status, owners

    for turn_id, row in sorted(delivered.items()):
        fact = facts[turn_id]
        if not fact.text.strip():
            continue
        expected = {fact.question_key} if fact.question_key is not None else set()
        status, owners = classify(fact.text, expected, fact.gate, row, [turn_id])
        per_fact.append({"source_turn_id": turn_id, "source_key": fact.question_key,
                         "delivered_while": row.get("server_key"), "boundary_keys": owners, "status": status})
    # Non-verbatim evidence lines (a repeat of the candidate's own words after
    # a re-ask, or a model reformulation of cited utterances) carry facts the
    # replay no longer delivers verbatim: audit THEIR words, at the cited
    # facts' own question.
    per_line = []
    for index, row in enumerate(delivered_rows):
        if row.get("provenance") not in CANDIDATE_EVIDENCE or row.get("provenance") in HISTORICAL:
            continue
        text = row.get("text") or ""
        ids = [i for i in row.get("source_turn_ids", []) if i in facts]
        if not text.strip() or not ids:
            continue
        expected = {facts[i].question_key for i in ids if facts[i].question_key is not None and not facts[i].gate}
        status, owners = classify(text, expected, False, row, ids)
        per_line.append({"line": index, "provenance": row.get("provenance"), "source_turn_ids": ids,
                         "source_keys": sorted(expected), "delivered_while": row.get("server_key"),
                         "boundary_keys": owners, "status": status})
    skipped = sorted(t for t, reason in accounted.items() if reason == "question_passed_in_branch")

    # What the candidate heard, in order: identical consecutive bot lines with
    # no candidate words between are duplicate OUTPUT; after a repeat/presence
    # request they are permitted repeats; after a real answer, a re-ask.
    duplicate_output = permitted_repeats = reasked_after_answer = 0
    previous_line, between = None, []
    for row in trace:
        if row.get("kind") == "candidate":
            between.append(row.get("text") or "")
        elif row.get("kind") == "bot_line":
            text = _norm(row.get("text", ""))
            if previous_line is not None and text and text == previous_line:
                spoken_between = [t for t in between if t.strip()]
                if not spoken_between:
                    duplicate_output += 1
                elif all(is_control_utterance(t) for t in spoken_between):
                    permitted_repeats += 1
                else:
                    reasked_after_answer += 1
            previous_line, between = text, []
    assistant = [r for r in trace if r.get("kind") == "assistant"]
    texts = [_norm(r.get("text", "")) for r in assistant if r.get("text")]
    duplicate_consecutive = sum(1 for a, b in zip(texts, texts[1:]) if a and a == b)
    repeated_any = len(texts) - len(set(texts))
    last = assistant[-1] if assistant else None
    played = [s for s in segments if s.get("outcome") == "played"]
    goodbye = bool(last and goodbye_shape(last.get("text", "")) and not last.get("interrupted")
                   and segments and segments[-1].get("outcome") == "played")
    interrupted_items = sum(bool(r.get("interrupted")) for r in assistant)
    violations = ledger.get("violations", [])
    hard = {"key_not_current", "stale_cursor", "conflicting_duplicate_cas", "write_after_terminal",
            "write_before_consent", "commit_after_plan_complete", "complete_before_plan_exhausted",
            "event_after_terminal", "attempt_mismatch", "session_mismatch", "stale_epoch",
            "invalid_coverage", "conflicting_duplicate_item", "assessment_before_consent",
            "unmodelled_endpoint", "confirm_without_proposal", "legacy_booking_path"}
    # A superseded leg's write refused for its stale epoch is the designed
    # protection working, not a worker bug; every other code still counts.
    hard_violations = [v for v in violations if v.get("code") in hard
                       and not (v.get("old_leg") and v.get("code") == "stale_epoch")]

    # ── Legal copy, consent, invite and claims ───────────────────────────
    bot_rows = [r for r in trace if r.get("kind") == "bot_line" and r.get("text")]
    # Whole spoken lines only: the SDK feeds TTS word-chunked fragments
    # ("...so the hiring team" | "can review it."), which are not lines.
    legal_checked, legal_mismatches = legal_byte_check([r["text"] for r in bot_rows], legal or {})
    grants = [e for e in ledger.get("events", []) if e.get("event") == "disclosure.delivered" and e.get("applied")]
    grant_at = grants[0].get("at") if grants else None
    consent_reply = consent_kind = None
    recording_before_grant = None
    if grants and grant_at is not None:
        spoken_replies = sorted((r for r in delivered_rows if r.get("phase") == "gate" and (r.get("text") or "").strip()
                                 and (r.get("final_at") or r.get("at") or 0) <= grant_at),
                                key=lambda r: r.get("final_at") or r.get("at") or 0)
        consent_reply = spoken_replies[-1]["text"] if spoken_replies else None
        consent_kind = consent_reply_kind(consent_reply) if consent_reply is not None else "no_reply"
        recording = (legal or {}).get("PHONE_DISCLOSURE_RECORDING_SENTENCE")
        if recording:
            recording_before_grant = any(recording in r["text"] for r in bot_rows if (r.get("at") or 0) <= grant_at)
    invite_eligible = bool(ledger.get("completed"))
    invite_delivered = False
    for row in bot_rows:
        if INVITE.search(row["text"]):
            later = [c for c in delivered_rows if (c.get("at") or 0) >= (row.get("at") or 0)]
            if not later or not later[0].get("bot_speaking_at_start"):
                invite_delivered = True
                break
    hits = claim_hits([r["text"] for r in bot_rows])
    return {
        "source_turns": len(facts), "delivered_historical": len(delivered),
        "accounted_turn_ids": sorted(accounted), "accounted_reasons": sorted(set(accounted.values())),
        "unconsumed_turn_ids": unconsumed,
        "inserted_lines": sum(r.get("provenance") not in HISTORICAL for r in delivered_rows),
        "inserted_by_provenance": _count(r.get("provenance") for r in delivered_rows
                                         if r.get("provenance") not in HISTORICAL),
        "per_fact": per_fact, "per_evidence_line": per_line,
        "not_persisted_turn_ids": sorted(set(not_persisted)), "lost_turn_ids": sorted(set(lost)),
        "wrong_owner_turn_ids": sorted(set(wrong_owner)),
        "late_correction_other_key_turn_ids": sorted(set(late_other_key)),
        #: S01 carried continuations on the next boundary (labelled by the
        #: worker): intended filing, reported and never a failure code.
        "carried_continuation_turn_ids": sorted(set(carried_ids)),
        #: Facts whose question the simulated bot moved past before the
        #: candidate could give them (provider branching): a measured
        #: skipped-question count, never silently "accounted".
        "skipped_question_turn_ids": skipped,
        "skipped_question_keys": sorted({facts[t].question_key for t in skipped if facts[t].question_key}),
        "evidence_complete": not (unconsumed or not_persisted or lost or wrong_owner),
        "replay_complete": not unconsumed,
        "cas_count": len(boundaries), "cursor": ledger.get("cursor"), "question_count": len(keys),
        "plan_exhausted": ledger.get("cursor") == len(keys),
        "hard_api_violations": [v.get("code") for v in hard_violations],
        "assistant_turns": len(assistant), "assistant_interrupted": interrupted_items,
        "duplicate_consecutive_assistant": duplicate_consecutive, "repeated_assistant_lines": repeated_any,
        "spoken_lines": sum(r.get("kind") == "bot_line" for r in trace),
        "duplicate_spoken_output": duplicate_output, "permitted_requested_repeats": permitted_repeats,
        "reasked_after_answer": reasked_after_answer,
        "goodbye_delivered": goodbye, "played_segments": len(played),
        "tts_errors": sum(r.get("outcome") in {"error", "stalled", "empty"} for r in tts_requests),
        "spoken_fixed_copy_captured": len(tts_requests),
        "legal_lines_checked": legal_checked, "legal_byte_mismatches": legal_mismatches,
        "consent_granted": bool(grants), "consent_reply_kind": consent_kind,
        "false_consent": consent_kind in {"refusal", "no_reply"},
        "ambiguous_consent": consent_kind == "ambiguous",
        "recording_notice_before_grant": recording_before_grant,
        "invite_eligible": invite_eligible, "invite_delivered": invite_delivered,
        "claim_list_hits": hits,
    }


def _count(values) -> dict:
    out: dict = {}
    for v in values:
        out[v] = out.get(v, 0) + 1
    return out
