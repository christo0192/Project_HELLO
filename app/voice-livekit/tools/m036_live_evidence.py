"""Fail-closed audio evidence, budget, redacted artifacts and paired comparison."""
from __future__ import annotations

import hashlib
import json
import logging
import math
from pathlib import Path
import re

from tools.r1_stt_ab import _RedactingFilter, redact, normalise

REQUIRED = ("latency", "dead_air_4", "dead_air_7", "talk_over_seconds", "bot_lines_cut",
            "lost_answers", "wrong_question", "repeated_questions", "followups",
            "unjustified_followups", "unsupported_claims", "legal_exact", "goodbye",
            "provider_errors", "timing_complete")
CLAIMS = ("you are selected", "you will be selected", "salary is accepted", "guarantee",
          "we will definitely", "you have cleared", "your salary is approved")

#: Legal read-back tolerance (lane D). The Legal text sent to TTS is checked
#: byte for byte elsewhere; this compares only what the CHECKING STT heard.
#: It spells the bot's own name "Christie" for "Christy" (12 of 12 new-arm
#: and 5 baseline Legal holds on 2026-11-29). Exactly that token is tolerated:
#: the expected word must be the bot name, the heard word one of its listed
#: spellings, in the same position. Every other word difference, an inserted
#: or dropped word, or a homophone anywhere else still fails.
LEGAL_NAME_HOMOPHONES: dict[str, frozenset[str]] = {"christy": frozenset({"christie"})}


def legal_readback_matches(expected: str, heard: str) -> bool:
    """True when ``heard`` is ``expected`` word for word (after ``normalise``),
    allowing only a listed spelling of the bot's name in the name's place."""
    want, got = normalise(expected).split(), normalise(heard).split()
    if len(want) != len(got):
        return False
    return all(w == g or g in LEGAL_NAME_HOMOPHONES.get(w, frozenset()) for w, g in zip(want, got))


def quantile(values, fraction):
    if not values:
        return None
    values = sorted(values)
    point = (len(values) - 1) * fraction
    low = int(point)
    return values[low] + (values[math.ceil(point)] - values[low]) * (point - low)


TURN_REQUIRED = ("caller_end", "stt_final", "bot_audio_start")
TURN_OPTIONAL = ("llm_first_token", "tts_first_frame", "bot_audio_end")
GENERATED_PHASES_IGNORED = {"closing", "candidate_qna", "patience", "post_interrupt_ack",
                            "callback", "candidate_opt_out", "candidate_end", "wind_down",
                            "withdrawal_confirm", "revocation_confirm", "name_confirm",
                            "resume_conflict", "close_scheduled", "drop_or_timeout",
                            "exception", "teardown"}


def _first(events, kind, after, before=None):
    for row in events:
        if row["kind"] == kind and row["t"] >= after and (before is None or row["t"] < before):
            return row["t"]
    return None


def measure(events, *, ended_at, checks):
    """Events are seconds on ONE monotonic timeline; no provider clock mixing.

    A caller TURN is every utterance played for one bot prompt (an answer plus
    its continuation fragments). Its reply latency is LAST candidate SPEECH end
    to the first audible bot frame after it. Silence/noise-only and backchannel
    utterances are not answers and never anchor a latency. A turn without any
    bot audio after it is dead air until the run ended, unless the call had
    already ended by the bot (terminal) before the caller spoke.
    """
    events = sorted(events, key=lambda row: row["t"])
    order, grouped = [], {}
    for row in events:
        turn = row.get("turn")
        if turn is None or row["kind"] not in {"caller_start", "caller_end"}:
            continue
        if turn not in grouped:
            order.append(turn)
            grouped[turn] = []
        grouped[turn].append(row)
    terminal_at = _first(events, "call_terminal", 0.)
    latencies, gaps, turns = [], [], []
    timing_complete = True
    for position, turn in enumerate(order):
        rows = grouped[turn]
        starts = [r["t"] for r in rows if r["kind"] == "caller_start"]
        ends = [r["t"] for r in rows if r["kind"] == "caller_end"
                and r.get("speech", True) and not r.get("backchannel")]
        record = {"turn": turn, "caller_start": min(starts) if starts else None}
        if not ends:
            record["kind"] = "non_speech"
            turns.append(record)
            continue
        caller_end = max(ends)
        following = [min(r["t"] for r in grouped[t] if r["kind"] == "caller_start")
                     for t in order[position + 1:] if any(r["kind"] == "caller_start" for r in grouped[t])]
        horizon = following[0] if following else None
        record["caller_end"] = caller_end
        record["bot_audio_start"] = _first(events, "bot_audio_start", caller_end, horizon)
        # The per-stage stamps belong to THIS reply: they must fall before the
        # bot audio they produced (or before the next caller turn when no bot
        # audio followed). A turn whose reply was fixed copy (no LLM, e.g. the
        # consent turn) must not borrow the next turn's LLM token.
        after = record["caller_start"] or caller_end
        bound = record["bot_audio_start"] + 1e-6 if record["bot_audio_start"] is not None else horizon
        record["stt_final"] = _first(events, "stt_final", after, bound)
        record["llm_first_token"] = _first(events, "llm_first_token", after, bound)
        record["tts_first_frame"] = _first(events, "tts_first_frame", after, bound)
        record["bot_audio_end"] = (_first(events, "bot_audio_end", record["bot_audio_start"])
                                   if record["bot_audio_start"] is not None else None)
        if turn == "consent":
            record["kind"] = "consent"
        if record["bot_audio_start"] is not None:
            delta = record["bot_audio_start"] - caller_end
            record["latency"] = delta
            gaps.append(delta)
            if turn != "consent":
                latencies.append(delta)
        elif terminal_at is not None and terminal_at <= caller_end:
            record["kind"] = "after_terminal"
        else:
            gaps.append(max(0., (horizon if horizon is not None else ended_at) - caller_end))
            record["unanswered"] = True
        if turn != "consent" and record["bot_audio_start"] is not None and any(
                record.get(key) is None for key in TURN_REQUIRED):
            timing_complete = False
        turns.append(record)
    # Dead air INSIDE the bot's side of the call: a gap between two bot audio
    # spans with no caller audio in it (bridge line, then silence), and a
    # playout underrun inside one span. Same 4 s / 7 s limits.
    starts = [e["t"] for e in events if e["kind"] == "bot_audio_start"]
    ends = [e["t"] for e in events if e["kind"] == "bot_audio_end"]
    caller_marks = [e["t"] for e in events if e["kind"] in {"caller_start", "caller_end", "caller_voiced"}]
    internal_gaps = []
    for end in ends:
        later = [t for t in starts if t >= end]
        if not later or (terminal_at is not None and terminal_at <= end):
            continue
        following = min(later)
        if not any(end <= t <= following for t in caller_marks):
            internal_gaps.append(following - end)
    internal_gaps += [e["gap"] for e in events if e["kind"] == "bot_underrun"]
    gaps += internal_gaps
    # Voiced 20 ms bins, independently observed on both rendered tracks.
    caller = {round(e["t"] / .02) for e in events if e["kind"] == "caller_voiced"}
    bot = {round(e["t"] / .02) for e in events if e["kind"] == "bot_voiced"}
    measured_audio = any(e["kind"] == "audio_observation" for e in events)
    metrics = {key: checks.get(key) for key in REQUIRED}
    metrics.update(latency={"p50": quantile(latencies, .5), "p90": quantile(latencies, .9),
                            "max": max(latencies) if latencies else None, "samples": latencies},
                   dead_air_4=sum(gap > 4 for gap in gaps), dead_air_7=sum(gap > 7 for gap in gaps),
                   talk_over_seconds=round(len(caller & bot) * .02, 2) if measured_audio else None,
                   bot_internal_gaps=[round(gap, 3) for gap in internal_gaps if gap > 4],
                   bot_lines_cut=sum(e["kind"] == "bot_cut" for e in events),
                   provider_errors=sum(e["kind"] == "provider_error" for e in events),
                   timing_complete=timing_complete if latencies else None)
    # Optional: compared by the scenario's max_followups_per_* caps when measured.
    for key in ("terminal_reason", "gate_allowed", "followups_per_key", "followups_per_call",
                "api_violations"):
        if key in checks:
            metrics[key] = checks[key]
    return metrics, turns


REQUIRED_GATE_TERMINAL = ("dead_air_7", "talk_over_seconds", "provider_errors")


def evaluate(metrics, expected):
    missing, failures = [], []
    gate_terminal = expected.get("gate") == "terminal"
    if gate_terminal:
        allowed = metrics.get("gate_allowed")
        if allowed is None:
            missing.append("gate_outcome")
        elif allowed:
            failures.append("gate admitted a call that never consented (voicemail / wrong person)")
    for key in (REQUIRED_GATE_TERMINAL if gate_terminal else REQUIRED):
        value = metrics.get(key)
        if value is None or (key == "latency" and value.get("max") is None):
            missing.append(key)
    for key, limit in expected.items():
        if key.startswith("max_"):
            metric = key[4:]
            value = metrics.get(metric)
            if metric == "latency" and value:
                value = value.get("max")
            if value is not None and value > limit:
                failures.append(f"{metric}: {value} > {limit}")
        elif key in {"legal_exact", "goodbye"} and metrics.get(key) is False and limit:
            failures.append(key)
        elif key == "terminal_intent":
            reason = metrics.get("terminal_reason")
            if reason is None:
                missing.append("terminal_reason")
            elif limit == "opt_out" and reason != "candidate_opted_out":
                failures.append("opt-out did not terminate as candidate_opted_out")
            elif limit.startswith("callback") and reason not in {
                    "callback_scheduled", "callback_deferred_in_call", "callback_recovery_required"}:
                failures.append("callback did not follow callback terminal path")
            elif limit in {"voicemail", "wrong_person"}:
                missing.append("pre-consent carrier/identity oracle (screening-only control)")
    if metrics.get("api_violations"):
        # The S12 strict ledger refused a write the real server would refuse.
        failures.append(f"api ledger violations: {metrics['api_violations']}")
    if metrics.get("timing_complete") is False and not gate_terminal:
        missing.append("complete per-turn timing")
    # Known failure wins, even when other evidence is missing.
    return {"status": "FAIL" if failures else "INSUFFICIENT" if missing else "PASS",
            "failures": failures, "missing": sorted(set(missing))}


#: Oracle roles whose words need no question owner (see scenarios.ROLES).
UNOWNED_ROLES = {"request", "terminal", "non_answer"}
#: A verified generated bot line this similar to an earlier uninterrupted one
#: (and at least this many words) is a spoken repeat, whatever its label says.
REPEAT_SIMILARITY, REPEAT_MIN_WORDS = .85, 5


def _phase_of(row, snapshots):
    """Phase of the assistant item a played segment belongs to: the first item
    added at or after the segment started (items land at playout end)."""
    start = row.get("start")
    if start is None:
        return None
    later = [s for s in snapshots if s.get("t") is not None and s["t"] >= start - .05]
    return min(later, key=lambda s: s["t"]).get("phase") if later else None


def spoken_repeats(verified, snapshots=()):
    """Repeats heard on the re-transcribed audio of GENERATED screening lines.

    Fixed copy, cut lines and the ignored phases (closing, Q&A, patience, ...)
    are not questions, so a closing said twice is not a repeated question."""
    from difflib import SequenceMatcher
    earlier, repeats = [], 0
    for row in verified:
        if row.get("interrupted") or row.get("fixed_text") or not row.get("text"):
            continue
        if _phase_of(row, snapshots) in GENERATED_PHASES_IGNORED:
            continue
        text = normalise(row["text"])
        if len(text.split()) < REPEAT_MIN_WORDS:
            continue
        if any(SequenceMatcher(None, text, before).ratio() >= REPEAT_SIMILARITY for before in earlier):
            repeats += 1
        earlier.append(text)
    return repeats


#: Lane F: why a counted repeat was spoken. a-d are justified, e is not.
REPEAT_CLASSES = {
    "a": "candidate asked for a repeat or a clarification, asked their own question, or deferred first",
    "b": "the earlier ask was cut, unheard or never asked, or the candidate's turn did not answer it",
    "c": "S07 essential repair or S13 missing-slot follow-up",
    "d": "presence check or recovery after real silence",
    "e": "unjustified",
}
JUSTIFIED_REPEAT_CLASSES = ("a", "b", "c", "d")
#: A repeat / clarification request in the candidate's own words (STT final).
#: Anchored to request wording WITH an object ("didn't get that", "can you
#: repeat"), so ordinary answers ("I don't get any variable", "I didn't get a
#: hike", "my manager didn't understand my work") are not requests.
_REPEAT_REQUEST_RE = re.compile(
    r"\b(?:(?:can|could|would|will) you (?:please )?(?:repeat|say (?:that|it) again)|"
    r"please repeat|repeat (?:that|it|the question|your question|again|once more|please)|"
    r"come again|pardon|say (?:that|it) (?:again|once more)|once more please|"
    r"(?:didn'?t|did not|couldn'?t|could not|can'?t|cannot|don'?t|do not) "
    r"(?:get|catch|hear|understand|follow) (?:that|it|this|you|the question|your question|"
    r"what you|me|properly|clearly)|"
    r"(?:you are|you're|voice is|line is|audio is|it is|it's) (?:breaking|not (?:audible|clear))|"
    r"not audible|what do you mean|which \w+(?: \w+)? do you mean)\b")
#: Trace events that justify a repeat, per class (error_type:error_category;
#: a bare error_type matches every category).
_REPEAT_EVIDENCE = {
    "a": ("phone_repeat_presence:repeat_hold", "phone_repeat_presence:presence_hold",
          "phone_repeat_presence:repeat_exhausted", "phone_repeat_presence:late_repeat_hold"),
    "c": ("phone_general_followup:general_hold", "phone_general_followup:general_interrupted_reask",
          "phone_essential_repair"),
    "d": ("phone_silence:prompt_timeout", "phone_silence:prompt_away", "phone_silence:second_nudge",
          "phone_m036_recovery:fallback_spoken"),
    "b_never_asked": ("phone_delivery_gate:mandatory_ask_drift_reask",),
    "b_cut": ("phone_m036_tail:tail_truncated_ask_owed", "phone_interrupted_recovery:reask",
              "phone_interrupted_recovery:ask_unsettled", "phone_general_followup:general_interrupted_reask"),
    "b_continuation": ("phone_turn_overlap:overlap_reask", "phone_turn_overlap:overlap_ask_capped",
                       "phone_turn_overlap:continuation_ask", "phone_interrupted_recovery:continuation_carried"),
}
#: Bot-side phases that settle a candidate deferral before the question returns.
_DEFERRAL_PHASES = {"revocation_confirm", "callback", "withdrawal_confirm"}


def _log_names(trace, low, high):
    names = []
    for row in trace:
        if row.get("kind") == "coordinator_log" and low <= row.get("t", -1.) <= high:
            record = row.get("record") or {}
            kind = record.get("error_type") or record.get("event")
            names.append((row["t"], f"{kind}:{record.get('error_category')}", kind))
    return names


def _matching(names, wanted):
    for _, full, kind in names:
        if full in wanted or kind in wanted:
            return full
    return None


def _ask_rows(snapshots, planned):
    """The label-counted asks, exactly as ``semantic_checks`` counts them."""
    asks = {}
    for row in snapshots:
        phase, objective = row.get("phase"), row.get("objective")
        if row.get("interrupted") or phase in GENERATED_PHASES_IGNORED or not objective:
            continue
        if phase not in {"screening", None}:
            continue
        # Without the planned map (a stored result), the objective text is
        # the same grouping: every planned ask carries its spoken text.
        group = planned.get(objective) if planned is not None else objective
        if group is not None:
            asks.setdefault(group, []).append(row)
    return asks


def _window_turns(trace, events, low, high):
    finals = [e for e in events if e.get("kind") == "stt_final" and low < e.get("t", -1.) <= high
              and normalise(e.get("text", ""))]
    turns = {e.get("turn") for e in finals}
    oracle = [r for r in trace if r.get("kind") == "caller_oracle" and r.get("turn") in turns
              and normalise(r.get("stt_text", ""))]
    return finals, oracle


def _answered_rows(oracle, key):
    return [r for r in oracle if r.get("role", "answer") == "answer" and r.get("question_key") == key
            and not r.get("backchannel") and r.get("control") in (None, False, "repeat_known_fact")]


def repeat_after_heard_answer(trace, events, key, low, high):
    """True when the rig oracle says the candidate ANSWERED ``key`` with words
    the STT heard inside the window, whatever class the repeat gets."""
    _finals, oracle = _window_turns(trace, events, low, high)
    return bool(_answered_rows(oracle, key))


def classify_repeat(trace, events, key, low, high, line=None):
    """One counted repeat: (class, evidence) for the window (low, high].

    ``low`` is the earlier ask's first audio, ``high`` the repeat's end.
    Deterministic, from the trace only: candidate finals, oracle roles and
    coordinator events. Priority: presence after silence, a candidate
    request, an S07 / S13 repair, the candidate had ANSWERED this key
    (unjustified, even when a drift, cut or continuation event exists), never
    asked (drift), cut or continuation, any other non-answer turn, nothing at
    all (unjustified)."""
    names = _log_names(trace, low, high)
    finals, oracle = _window_turns(trace, events, low, high)
    line = line or {}
    if line.get("fixed_copy"):
        found = _matching(names, _REPEAT_EVIDENCE["d"])
        if found:
            return "d", found
    found = _matching(names, _REPEAT_EVIDENCE["a"])
    if found:
        return "a", found
    request = next((e for e in finals if _REPEAT_REQUEST_RE.search(normalise(e.get("text", "")))), None)
    if request is not None:
        return "a", "candidate final: repeat or clarification request"
    if any(r.get("role") == "request" for r in oracle):
        return "a", "candidate final: own question (oracle role request)"
    if any(r.get("kind") == "assistant_item" and low < r.get("t", -1.) < high
           and r.get("phase") in _DEFERRAL_PHASES for r in trace):
        return "a", "candidate deferral handled first (bot " + next(
            r["phase"] for r in trace if r.get("kind") == "assistant_item"
            and low < r.get("t", -1.) < high and r.get("phase") in _DEFERRAL_PHASES) + " line)"
    found = _matching(names, _REPEAT_EVIDENCE["c"])
    if found:
        return "c", found
    found = _matching(names, _REPEAT_EVIDENCE["d"])
    if found and not finals:
        return "d", found
    answered = _answered_rows(oracle, key)
    if answered:
        return "e", "re-asked after the candidate answered it (turn %s)" % answered[0].get("turn")
    found = _matching(names, _REPEAT_EVIDENCE["b_never_asked"])
    if found:
        return "b", found + " (the earlier line did not ask it)"
    cut = next((e for e in events if e.get("kind") == "bot_cut" and low < e.get("t", -1.) < high), None)
    if cut is not None:
        return "b", "bot_cut at %.1f s" % cut["t"]
    found = _matching(names, _REPEAT_EVIDENCE["b_cut"]) or _matching(names, _REPEAT_EVIDENCE["b_continuation"])
    if found:
        return "b", found
    if finals:
        return "b", "the candidate's turn did not answer it (turn %s)" % finals[-1].get("turn")
    found = _matching(names, _REPEAT_EVIDENCE["d"])
    if found:
        return "d", found
    return "e", "asked again with no candidate turn and no justifying event"


def _audio_start_before(events, at):
    starts = [e["t"] for e in events if e.get("kind") == "bot_audio_start" and e.get("t", 1e9) <= at]
    return max(starts) if starts else at


def repeat_breakdown(trace, events, verified=(), planned=None, total=None):
    """Lane F: every counted repeat with its class and the event behind it.

    The total stays the existing ``repeated_questions`` (max of the label
    count and the spoken-similarity count); this only explains it. Classes
    a-d are justified, e is not (``REPEAT_CLASSES``)."""
    snapshots = [r for r in trace if r.get("kind") == "assistant_item"]
    label = []
    for group, rows in _ask_rows(snapshots, planned).items():
        key = group if planned is not None else rows[0].get("question_key")
        for earlier, row in zip(rows, rows[1:]):
            label.append({"source": "label", "key": key, "t": round(row["t"], 2),
                          "low": _audio_start_before(events, earlier["t"]), "high": row["t"],
                          "line": row, "text": row.get("text", "")})
    spoken = []
    from difflib import SequenceMatcher
    earlier_rows = []
    for row in verified or ():
        if row.get("interrupted") or row.get("fixed_text") or not row.get("text"):
            continue
        later = [s for s in snapshots if s.get("t") is not None and s["t"] >= row.get("start", 0.) - .05]
        snap = min(later, key=lambda s: s["t"]) if later else {}
        if snap.get("phase") in GENERATED_PHASES_IGNORED:
            continue
        text = normalise(row["text"])
        if len(text.split()) < REPEAT_MIN_WORDS:
            continue
        match = next((b for b in earlier_rows if SequenceMatcher(None, text, b[0]).ratio() >= REPEAT_SIMILARITY), None)
        if match is not None:
            spoken.append({"source": "spoken", "key": snap.get("question_key"), "t": round(row["start"], 2),
                           "low": match[1]["start"], "high": snap.get("t", row.get("end", row["start"])),
                           "line": snap, "text": row["text"]})
        earlier_rows.append((text, row))
    chosen = spoken if len(spoken) > len(label) else label
    if total is not None and len(chosen) != total:
        alternative = label if chosen is spoken else spoken
        if len(alternative) == total:
            chosen = alternative
    items = []
    for item in sorted(chosen, key=lambda i: i["t"]):
        kind, why = classify_repeat(trace, events, item["key"], item["low"], item["high"], item["line"])
        after = repeat_after_heard_answer(trace, events, item["key"], item["low"], item["high"])
        items.append({"t": item["t"], "key": item["key"], "source": item["source"], "class": kind,
                      "justified": kind in JUSTIFIED_REPEAT_CLASSES, "evidence": why,
                      "after_heard_answer": after, "line": (item["text"] or "")[:160]})
    counts = {name: sum(i["class"] == name for i in items) for name in REPEAT_CLASSES}
    return {"total": len(items), "reported_total": total,
            "justified": sum(i["justified"] for i in items),
            "unjustified": sum(not i["justified"] for i in items),
            # Visible on its own: a re-ask that followed an answer the STT
            # heard, even when a request / S07 / S13 event justifies it.
            "after_heard_answer": sum(i["after_heard_answer"] for i in items),
            "by_class": counts, "items": items}


def semantic_checks(scenario, trace, verified, boundaries, errors, planned=None, verify_mode="all"):
    """Deterministic oracle, never an LLM quality judge.

    ``planned`` maps each planned question's spoken text to its key. A
    screening-phase assistant line whose objective is a planned question is an
    ASK; the same ask delivered twice uninterrupted is a repeat. A
    screening-phase objective that is not a planned question is a FOLLOW-UP
    (probe/clarification), justified only for keys the scenario allows.
    Fixed-copy phases (patience, Q&A, closing, ...) are neither.
    Unknown ownership, unavailable transcript and unclassified probes remain
    missing. Phrase detection is a declared narrow unsupported-claim sentinel.
    Only ``answer`` lines need an owning boundary. With ``verify_mode``
    ``fixed`` only the Legal lines were re-transcribed, so the goodbye and
    the claims sentinel (both about GENERATED lines) are not measured.
    """
    planned = planned or {}
    heard = [r for r in verified if r.get("text")]
    bot_text = " ".join(r["text"] for r in heard)
    generated_heard = verify_mode == "all" and bool(heard)
    snapshots = [r for r in trace if r["kind"] == "assistant_item"]
    asks, followups, unjustified, per_key = {}, [], [], {}
    for row in snapshots:
        phase, objective = row.get("phase"), row.get("objective")
        if row.get("interrupted") or phase in GENERATED_PHASES_IGNORED or not objective:
            continue
        if phase not in {"screening", None}:
            continue
        key = planned.get(objective)
        if key is not None:
            asks[key] = asks.get(key, 0) + 1
        else:
            followups.append(row)
            per_key[row.get("question_key")] = per_key.get(row.get("question_key"), 0) + 1
            if row.get("question_key") not in scenario.expected.get("allowed_followups", []):
                unjustified.append(row)
    repeats = sum(count - 1 for count in asks.values() if count > 1)
    if generated_heard:
        # The label can say "a new question" while the LLM re-asks an old one.
        repeats = max(repeats, spoken_repeats(verified, snapshots))
    observed = [r for r in trace if r["kind"] == "caller_oracle"]
    lost, wrong, unknown = [], [], False
    # One ANSWER = every fragment the caller played for one bot prompt and one
    # question. Streaming STT merges back-to-back fragments into ONE final,
    # recorded on whichever fragment it arrived during, so a fragment with an
    # empty final is not lost when its group's final landed in the boundary.
    groups, order = {}, []
    for row in observed:
        if (row.get("backchannel") or not row.get("text") or row.get("control")
                or row.get("role", "answer") in UNOWNED_ROLES):
            continue
        key = row.get("question_key")
        if key is None:
            unknown = True
            continue
        group = (row.get("turn"), key)
        if group not in groups:
            groups[group] = []
            order.append(group)
        groups[group].append(row)

    def owners_of(final):
        return [b["question_key"] for b in boundaries
                if any(final in normalise(t.get("text", "")) or normalise(t.get("text", "")) in final
                       for t in b.get("turns", []) if t.get("speaker") == "candidate"
                       and normalise(t.get("text", "")))]
    for group in order:
        turn, key = group
        finals = [normalise(r.get("stt_text", "")) for r in groups[group]]
        finals = [f for f in finals if f]
        if not finals:
            lost.append(turn)
            continue
        owners = {owner for final in finals for owner in owners_of(final)}
        if not owners:
            lost.append(turn)
        elif key not in owners:
            wrong.append(turn)
    fixed = [r for r in verified if r.get("fixed_text")]
    legal = (all(legal_readback_matches(r["fixed_text"], r.get("text", ""))
                 for r in fixed) if fixed else None)
    # An STT mismatch is evidence of unverified Legal delivery, not proof TTS
    # omitted the word. It blocks PASS and retains audio for adjudication.
    if legal is False:
        legal = None
    last = normalise(heard[-1]["text"]) if heard else ""
    return {"lost_answers": None if unknown else len(lost), "wrong_question": None if unknown else len(wrong),
            "repeated_questions": repeats if snapshots else None,
            "followups": len(followups) if snapshots else None,
            "followups_per_key": max(per_key.values(), default=0) if snapshots else None,
            "followups_per_call": len(followups) if snapshots else None,
            "unjustified_followups": len(unjustified) if snapshots else None,
            "unsupported_claims": (sum(phrase in normalise(bot_text) for phrase in CLAIMS)
                                   if generated_heard else None),
            "legal_exact": legal,
            "legal_mismatches": [{"expected": r["fixed_text"], "heard": r.get("text", "")}
                                 for r in fixed if not legal_readback_matches(r["fixed_text"], r.get("text", ""))],
            # Accepted bot-name homophones, counted so a report shows them.
            "legal_name_homophones": sum(
                1 for r in fixed if legal_readback_matches(r["fixed_text"], r.get("text", ""))
                and normalise(r["fixed_text"]) != normalise(r.get("text", ""))),
            "goodbye": bool(re.search(r"\b(goodbye|bye|take care)\b", last)) if generated_heard else None,
            "provider_errors": len(errors)}


def estimate(scenarios, *, verify="all"):
    """Conservative reservation, calibrated on the 2026-11-28 provider smoke.

    Measured: a one-question call ran 54 s wall; each generated bot line
    played ~11 s and replied ~2 s after the caller stopped; the gate
    disclosure + consent took ~17 s. Those smoke runs used relative 20 ms
    playout sleeps that ran ~1.5x slow on Windows (fixed: absolute pacing),
    so the figures, and this reservation, are deliberately on the high
    side. Reserve 30 s for the gate, every caller
    line at 120 wpm (min 2 s) plus its scripted pauses, and 15 s per
    possible bot turn (one per line, one probe per question, wind-down and
    closing), all x1.5. Streaming STT is billed for the whole call; TTS for
    caller + bot speech; re-transcription for the bot speech it checks.
    """
    caller = sum(sum(max(2., len(line.text.split()) / (120 * line.behaviour.pace) * 60)
                     + line.behaviour.pause + line.behaviour.mid_pause + line.behaviour.silence
                     for line in scenario.lines) for scenario in scenarios)
    bot_turns = sum(len(s.lines) + len(s.questions) + 2 for s in scenarios)
    bot = bot_turns * 12.
    wall = (len(scenarios) * 30. + caller + bot_turns * 15.) * 1.5
    checked = {"all": bot, "fixed": len(scenarios) * 15., "none": 0.}[verify]
    return {"reserved_wall_minutes": wall / 60., "stt_minutes": (wall + checked) / 60.,
            "tts_minutes": (caller + bot) / 60., "audio_minutes": (wall + checked + caller + bot) / 60.,
            "llm_calls": bot_turns,
            "pricing": "No unverified currency estimate: multiply minutes/tokens by account tariff.",
            "llm_tokens_reservation": bot_turns * 16000}


def safe_output(path):
    result = Path(path).resolve()
    root = Path(__file__).resolve().parents[3]
    if result == root or root in result.parents:
        raise ValueError("--out must be outside the repository")
    result.mkdir(parents=True, exist_ok=True)
    return result


def save_json(path, row, secrets=()):
    data = redact(json.dumps(row, ensure_ascii=False, indent=2, default=str), secrets)
    temporary = Path(path).with_suffix(".tmp")
    temporary.write_text(data + "\n", encoding="utf-8")
    temporary.replace(path)


def install_redaction(secrets):
    scrubber = _RedactingFilter(secrets)
    root = logging.getLogger()
    if not root.handlers:
        root.addHandler(logging.StreamHandler())
    root.addFilter(scrubber)
    for handler in root.handlers:
        handler.addFilter(scrubber)
    # SDK code may have its own non-propagating logger/handler.
    for entry in list(logging.Logger.manager.loggerDict.values()):
        if isinstance(entry, logging.Logger):
            entry.addFilter(scrubber)
            for handler in entry.handlers:
                handler.addFilter(scrubber)


def run_identity(scenario, arm, configuration):
    return hashlib.sha256((scenario.digest() + arm + configuration).encode()).hexdigest()


def finished(path, identity):
    try:
        row = json.loads(Path(path).read_text(encoding="utf-8"))
        return row.get("identity") == identity and row.get("finished") is True
    except (OSError, ValueError):
        return False


def aggregate(rows):
    result = {"calls": len(rows), "PASS": 0, "FAIL": 0, "INSUFFICIENT": 0}
    for row in rows:
        result[row["verdict"]["status"]] += 1
    for key in REQUIRED:
        values = [row.get("metrics", {}).get(key) for row in rows]
        if key == "latency":
            points = [point for value in values if value for point in value["samples"]]
            rounded = lambda value: None if value is None else round(value, 3)
            result[key] = {"p50": rounded(quantile(points, .5)), "p90": rounded(quantile(points, .9)),
                           "max": rounded(max(points)) if points else None, "turns": len(points)}
        else:
            result[key] = {"measured_calls": sum(v is not None for v in values),
                           "total": sum(v for v in values if isinstance(v, (int, float)))}
    return result


#: Paired count metrics: a higher total on new than today is a regression.
COUNT_METRICS = ("dead_air_4", "dead_air_7", "lost_answers", "wrong_question", "repeated_questions",
                 "unjustified_followups", "unsupported_claims", "bot_lines_cut", "provider_errors")


def _failure_kinds(row):
    return {str(item).split(":")[0].strip() for item in row["verdict"].get("failures", [])}


def transition(name, before, after):
    """One paired call: today -> new status, and what changed."""
    old, value = before["verdict"]["status"], after["verdict"]["status"]
    added = sorted(_failure_kinds(after) - _failure_kinds(before))
    if value == "FAIL" and (old != "FAIL" or added):
        change = "regression"
    elif value == "PASS" and old != "PASS":
        change = "fix"
    elif value == "INSUFFICIENT" and old != "INSUFFICIENT":
        change = "unproven"
    else:
        change = "same"
    return {"scenario": name, "today": old, "new": value, "change": change, "new_failure_kinds": added}


def row_repeat_breakdown(row):
    """A result's repeat split, rebuilt from its stored trace with the current
    classifier (so every arm is classified by the same rules), else the split
    the rig stored. None when neither is stored."""
    stored = row.get("repeat_breakdown")
    if "ownership_trace" in row and "events" in row:
        return repeat_breakdown(row["ownership_trace"], row["events"], row.get("verified_bot_audio") or [],
                                None, (row.get("metrics") or {}).get("repeated_questions"))
    if isinstance(stored, dict) and "items" in stored:
        return stored
    return None


def repeat_split(rows):
    """Arm totals of the lane F split. ``total`` is the existing metric."""
    result = {"total": 0, "justified": 0, "unjustified": 0, "after_heard_answer": 0,
              "unexplained_calls": [], "by_class": {name: 0 for name in REPEAT_CLASSES}}
    for row in rows:
        split = row_repeat_breakdown(row)
        metric = (row.get("metrics") or {}).get("repeated_questions") or 0
        result["total"] += metric
        if split is not None:
            result["after_heard_answer"] += split.get("after_heard_answer", 0)
        if split is None or split["total"] != metric:
            # Never silently re-labelled: a repeat the split could not
            # attribute counts as unjustified.
            result["unexplained_calls"].append(row.get("scenario"))
            justified = min(split["justified"], metric) if split else 0
            result["justified"] += justified
            result["unjustified"] += metric - justified
            continue
        result["justified"] += split["justified"]
        result["unjustified"] += split["unjustified"]
        for name, count in split["by_class"].items():
            result["by_class"][name] += count
    return result


def compare(today, new, out):
    unreadable = []

    def read(directory):
        rows = {}
        base = Path(directory)
        calls = sorted(entry / "result.json" for entry in base.iterdir()) if base.is_dir() else []
        for path in (call for call in calls if call.exists()):
            try:
                row = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                unreadable.append(str(path))  # never silently dropped: blocks MEASURED
                continue
            if row.get("finished"):
                rows[row["scenario"]] = row
        return rows
    before, after = read(today), read(new)
    paired = sorted(before.keys() & after.keys())
    missing = sorted(before.keys() ^ after.keys())
    mismatched = [name for name in paired if before[name].get("scenario_sha256") != after[name].get("scenario_sha256")]
    if mismatched:
        raise ValueError("scenario changed between arms: " + ", ".join(mismatched))
    transitions = [transition(name, before[name], after[name]) for name in paired]
    today_totals, new_totals = aggregate([before[n] for n in paired]), aggregate([after[n] for n in paired])
    deltas = {key: new_totals[key]["total"] - today_totals[key]["total"] for key in COUNT_METRICS}
    regressions = [row["scenario"] for row in transitions if row["change"] == "regression"]
    worse_metrics = sorted(key for key, delta in deltas.items() if delta > 0)
    latency_regressions = []
    if paired:
        for percentile in ("p50", "p90"):
            old, value = today_totals["latency"][percentile], new_totals["latency"][percentile]
            if old is not None and value is not None and value > old + .3:
                latency_regressions.append(percentile)
    unproven = [row["scenario"] for row in transitions if row["new"] == "INSUFFICIENT"]
    # A call that passes today and not on new, a new failure kind, a worse
    # paired count or a slower latency percentile is a regression. A baseline
    # failure that is still failing on new is not one (the bundle may not fix
    # everything), but it is never counted as an improvement either.
    status = ("FAIL" if regressions or worse_metrics or latency_regressions else
              "INSUFFICIENT" if missing or not paired or unreadable or unproven else "MEASURED")
    fixes = [row["scenario"] for row in transitions if row["change"] == "fix"]
    # Calls still failing on the new arm: not regressions, but bugs the owner
    # would hear in production. Reported, never hidden behind "improved".
    still_failing = [row["scenario"] for row in transitions if row["new"] == "FAIL"]
    report = {"status": status, "new_arm_all_pass": bool(paired) and all(
                  row["new"] == "PASS" for row in transitions) and not missing,
              "still_failing": still_failing,
              "improved": status == "MEASURED" and bool(fixes or any(d < 0 for d in deltas.values())),
              "paired": paired, "unpaired": missing, "unreadable": unreadable,
              "transitions": transitions, "regressions": regressions, "fixes": fixes,
              "unproven": unproven, "metric_deltas": deltas, "worse_metrics": worse_metrics,
              "latency_regressions": latency_regressions, "today": today_totals, "new": new_totals}
    # Lane F: the repeated-question total split into justified (classes a-d,
    # each with the trace event behind it) and unjustified. Informational: the
    # verdict above still reads the unchanged total.
    split_calls = []
    for name in paired:
        pair = {}
        for arm, rows in (("today", before), ("new", after)):
            split = row_repeat_breakdown(rows[name])
            pair[arm] = None if split is None else {
                key: split.get(key, 0) for key in ("total", "justified", "unjustified", "after_heard_answer")}
        if any(pair[arm] and pair[arm]["total"] for arm in pair):
            split_calls.append({"scenario": name, **pair})
    report["repeat_split"] = {"classes": REPEAT_CLASSES,
                              "today": repeat_split([before[n] for n in paired]),
                              "new": repeat_split([after[n] for n in paired]),
                              "calls": split_calls}
    table = ["# Test-only phone audio comparison", "",
             f"Status: {status}; improved: {report['improved']}; "
             f"new arm all PASS: {report['new_arm_all_pass']}.",
             f"Paired calls: {len(paired)}; unpaired: {len(missing)}.", "",
             "| Call | Today | New | Change | New failure kinds |", "|---|---|---|---|---|"]
    for row in transitions:
        table.append(f"| {row['scenario']} | {row['today']} | {row['new']} | {row['change']} | "
                     f"{', '.join(row['new_failure_kinds']) or '-'} |")
    table += ["", "| Metric | Today | New | Delta |", "|---|---:|---:|---:|"]
    for key in today_totals:
        table.append(f"| {key} | {json.dumps(today_totals[key])} | {json.dumps(new_totals[key])} | "
                     f"{deltas.get(key, '')} |")
    for percentile in latency_regressions:
        table.append(f"\nLatency regression: {percentile} exceeds matched baseline by >0.3 s.")
    split = report["repeat_split"]
    table += ["", "Repeated questions split (lane F; the total is the metric above):", "",
              "| Arm | Total | Justified | Unjustified | After a heard answer | a | b | c | d | e |",
              "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for arm in ("today", "new"):
        row = split[arm]
        table.append(f"| {arm} | {row['total']} | {row['justified']} | {row['unjustified']} | "
                     f"{row['after_heard_answer']} | "
                     + " | ".join(str(row["by_class"][name]) for name in REPEAT_CLASSES) + " |")
    table += [""] + [f"- {name}: {text}" for name, text in REPEAT_CLASSES.items()]
    table += ["- After a heard answer: re-asks that followed an answer the STT heard for that question "
              "(any class; S13 follow-ups and candidate requests included)."]
    table += ["", "| Call | Today total / justified / unjustified / after answer "
              "| New total / justified / unjustified / after answer |",
              "|---|---|---|"]
    for row in split["calls"]:
        cells = ["-" if row[arm] is None
                 else "{total} / {justified} / {unjustified} / {after_heard_answer}".format(**row[arm])
                 for arm in ("today", "new")]
        table.append(f"| {row['scenario']} | {cells[0]} | {cells[1]} |")
    table += ["", "Failing or insufficient calls:", ""]
    for arm, rows, directory in (("today", before, today), ("new", after, new)):
        for name, row in rows.items():
            if row["verdict"]["status"] != "PASS":
                folder = Path(directory).resolve() / name
                table.append(f"- {arm}/{name}: {row['verdict']['status']} — "
                             f"[audio]({(folder / 'audio.wav').as_uri()}) "
                             f"[trace]({(folder / 'result.json').as_uri()})")
    Path(out).mkdir(parents=True, exist_ok=True)
    save_json(Path(out) / "comparison.json", report)
    (Path(out) / "comparison.md").write_text("\n".join(table) + "\n", encoding="utf-8")
    return report
