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
