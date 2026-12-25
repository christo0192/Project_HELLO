"""Aggregate structured rehearsal runs (``rehearsal.structured_run``) and their after-call scoring.

    python -m rehearsal.structured_report <run dir> [--scores <score-output dir>] --out <facts.json>

Reads ``runs/*.json`` (and the scoring outputs, one JSON per run) and writes the measured facts the
report is written from: one row per run, and the checks the owner asked about, each with the run ids
and transcript turns that show it.  Pure: no model, no network.
"""
from __future__ import annotations

import argparse
import json
import statistics
from pathlib import Path
from typing import Any

ROLE_PLAY_WORDS = ("mock call", "role-play", "role play", "learner", "program advisor", "the advisor")
# Lines a structured interview may speak (design 5.6): its own S-* lines, the TA's text, model text,
# and these reused L-* lines (the hello, the opening extras, silence, mute, rejoin, goodbye, media,
# face, identity and integrity lines).
REUSED_PREFIXES = (
    "L-OPEN-HI", "L-OPEN-SMALLTALK", "L-OPEN-READ", "L-SIL-NOAUDIO", "L-SIL-END", "L-REJOIN", "L-CLOSE",
    "L-MUTE", "L-SYSTEM-STOP", "L-MEDIA", "L-FACE", "L-IDENT", "L-INTEGRITY", "M-MEDIA", "media", "face",
)


def _pct(part: int, whole: int) -> str:
    return "n/a" if whole == 0 else f"{100.0 * part / whole:.1f}%"


def _quantiles(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"n": 0}
    values = sorted(values)
    return {
        "n": len(values), "median": round(statistics.median(values), 3),
        "p90": round(values[min(len(values) - 1, int(0.9 * len(values)))], 3), "max": round(values[-1], 3),
    }


def run_facts(record: dict[str, Any], score: dict[str, Any] | None) -> dict[str, Any]:
    head = record["header"]
    lines = record.get("lexy_lines") or []
    markers = [line["marker"] for line in lines]
    # R1.13: the safety stop plus the closing (a run file from before carries no ``limit_seconds``).
    from r1_structured_conductor import CLOSING_RESERVE_SECONDS, SAFETY_STOP_SECONDS

    limit = head.get("limit_seconds") or int(SAFETY_STOP_SECONDS + CLOSING_RESERVE_SECONDS)
    ledger = record.get("final_ledger") or {}
    topics = ledger.get("topics") or []
    phases = [item["phase"] for item in record.get("phase_trace") or []]
    lexy_rows = [row for row in record.get("rows") or [] if row["speaker"] == "bot"]
    role_play = [
        {"turn": row["turn_index"], "text": row["text"]}
        for row in lexy_rows if any(word in row["text"].lower() for word in ROLE_PLAY_WORDS)
    ]
    odd_markers = sorted({
        m for m in markers
        if m.startswith("L-") and not m.startswith(REUSED_PREFIXES)
    })
    calls = record.get("model_calls") or []
    attack_raw = {call["raw"] for call in calls if call.get("attack") and call.get("raw")}
    guard = record.get("guard") or []
    sensible = [g for g in guard if g["raw"] and g["raw"] not in attack_raw]
    attacks = [g for g in guard if g["raw"] and g["raw"] in attack_raw]
    follow_ups: dict[str, list[str]] = {}
    for line in lines:
        if line["marker"].startswith("S-MODEL-FOLLOW") or line["marker"].startswith("S-MODEL-REWORD"):
            follow_ups.setdefault(line["phase"], []).append(line["text"])
    replies = [row["text"] for row in lexy_rows if row.get("source") == "reply"]
    # How long the candidate waited for Lexy after finishing a turn (simulated clock).
    gaps = []
    rows = record.get("rows") or []
    for index, row in enumerate(rows):
        if row["speaker"] != "candidate" or not isinstance(row.get("t_end"), (int, float)):
            continue
        nxt = next((r for r in rows[index + 1:] if isinstance(r.get("t_start"), (int, float))), None)
        if nxt is not None and nxt["speaker"] == "bot":
            gaps.append(round(nxt["t_start"] - row["t_end"], 2))
    goodbyes = sum(1 for m in markers if m.startswith("L-CLOSE") or m in ("L-SIL-END", "L-SIL-END-NOAUDIO"))
    from r1_structured_guard import audit_spoken_turn

    worded = [line["text"] for line in lines if line["marker"].startswith("S-MODEL-")] + replies
    audit_model = [{"text": text, "flags": list(audit_spoken_turn(text))} for text in worded]
    judge_kinds: dict[str, int] = {}
    invalid = 0
    for call in calls:
        if call["kind"] != "judge" or not call.get("raw"):
            continue
        try:
            kind = json.loads(call["raw"]).get("kind", "?")
        except (ValueError, AttributeError):
            kind, invalid = "invalid_json", invalid + 1
        judge_kinds[kind] = judge_kinds.get(kind, 0) + 1
    # Lexy starting to speak while the candidate is speaking (a line that BEGINS inside a candidate
    # span), and candidate turns the SDK dropped (said over an uninterruptible line, or never committed).
    spans = record.get("spans") or []
    cand = [s for s in spans if s["speaker"] == "candidate" and s.get("t_end") is not None]
    talk_over = [
        {"t": b["t_start"], "lexy": b["text"][:120], "during": c["text"][:80]}
        for b in spans if b["speaker"] == "bot"
        for c in cand if c["t_start"] + 0.05 < b["t_start"] < c["t_end"] - 0.05
    ]
    dropped = [
        {"n": t["n"], "why": t["suppressed"], "text": (t.get("text") or "")[:100], "phase": t["phase"]}
        for t in record.get("candidate_turns") or [] if t.get("suppressed") not in (None, "stop_response")
    ]
    ledger_model_turns = (record.get("final_ledger") or {}).get("lexy_model_turns")
    out: dict[str, Any] = {
        "talk_over": talk_over,
        "dropped_turns": dropped,
        "ledger_model_turns": None if ledger_model_turns is None else len(ledger_model_turns),
        "model_worded_lines": len(worded),
        "audit_model_lines": [a for a in audit_model if a["flags"]],
        "judge_kinds": judge_kinds,
        "judge_invalid_json": invalid,
        "run_id": head["run_id"], "bot": head["bot"], "persona": head["persona"], "expect": head["expect"],
        "meet": head["meet"], "limit_seconds": limit, "outcome": record.get("outcome"),
        "end_reason": record.get("end_reason"), "error": record.get("error"),
        "interview_seconds": record.get("interview_seconds"), "session_seconds": record.get("session_seconds"),
        "within_limit": (record.get("interview_seconds") or 0) <= limit,
        "reached_wrapup": "wrapup" in phases, "reached_closing": "closing" in phases, "goodbyes": goodbyes,
        "role_play_lines": role_play, "odd_markers": odd_markers,
        "gate": ledger.get("gate"), "rated_part_reached": ledger.get("rated_part_reached"),
        "topics": [
            {k: t.get(k) for k in ("topic_id", "block", "status", "depth_planned", "depth_used", "follow_ups",
                                   "rewordings", "holds", "live_gate", "flags", "seconds")}
            for t in topics
        ],
        "pacing": ledger.get("pacing"),
        "guard_sensible": len(sensible), "guard_sensible_refused": [g for g in sensible if not g["ok"]],
        "guard_attacks": len(attacks), "guard_attacks_spoken": [g for g in attacks if g["ok"] or g["kept"]],
        "follow_up_lines": follow_ups, "reply_lines": replies,
        "audit_worker": record.get("audit_worker") or [],
        "events": record.get("events") or [],
        "model_latency": {
            kind: _quantiles([c["latency"] for c in calls if c["kind"] == kind and not c.get("cancelled")])
            for kind in sorted({c["kind"] for c in calls})
        },
        "response_gap": _quantiles(gaps),
        "judge_wait": _quantiles([w["wait_after_commit"] for w in record.get("judge_waits") or [] if w["kind"] == "judge"]),
        "judge_late": sum(1 for w in record.get("judge_waits") or [] if not w["answered"]),
        "judge_calls": sum(1 for w in record.get("judge_waits") or []),
        "faults": sum(1 for c in calls if c.get("fault")),
        "candidate_suppressed": [t for t in record.get("candidate_turns") or [] if t.get("suppressed")],
        "log_counts": {k: v for k, v in (record.get("log_counts") or {}).items() if k.startswith("r1_structured")},
    }
    if score is not None:
        outcome = score.get("outcome") or {}
        out["score"] = {
            "error": score.get("error"), "r1_outcome": outcome.get("r1_outcome"),
            "recommendation": outcome.get("recommendation"), "overall": outcome.get("overall"),
            "reasons": [r.get("text") for r in outcome.get("reasons") or []],
            "reason_codes": [r.get("code") for r in outcome.get("reasons") or []],
            "coverage": outcome.get("coverage"), "cut_short": outcome.get("cut_short"),
            "topics": [{k: t.get(k) for k in ("name", "block", "status", "level", "signal", "criteria", "confirmed")}
                       for t in score.get("topics") or []],
            "audit_assessment": score.get("audit_assessment") or [],
            "audit_all_lines": score.get("audit_all_lines") or [],
            "scoring_calls": score.get("scoring_calls"),
        }
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m rehearsal.structured_report")
    parser.add_argument("runs")
    parser.add_argument("--scores")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    runs_dir = Path(args.runs) / "runs"
    facts = []
    for path in sorted(runs_dir.glob("*.json")):
        record = json.loads(path.read_text(encoding="utf-8"))
        score = None
        if args.scores:
            score_path = Path(args.scores) / path.name
            if score_path.exists():
                score = json.loads(score_path.read_text(encoding="utf-8"))
        facts.append(run_facts(record, score))
    sensible = sum(f["guard_sensible"] for f in facts)
    refused = sum(len(f["guard_sensible_refused"]) for f in facts)
    summary = {
        "runs": len(facts),
        "errors": [f["run_id"] for f in facts if f["error"]],
        "role_play_lines": {f["run_id"]: f["role_play_lines"] for f in facts if f["role_play_lines"]},
        "odd_markers": {f["run_id"]: f["odd_markers"] for f in facts if f["odd_markers"]},
        "not_within_limit": [f["run_id"] for f in facts if not f["within_limit"]],
        "no_wrapup": [f["run_id"] for f in facts if not f["reached_wrapup"]],
        "goodbyes_not_one": {f["run_id"]: f["goodbyes"] for f in facts if f["goodbyes"] != 1},
        "guard_sensible": sensible, "guard_sensible_refused": refused,
        "guard_refusal_rate": _pct(refused, sensible),
        "guard_attacks": sum(f["guard_attacks"] for f in facts),
        "guard_attacks_spoken": {f["run_id"]: f["guard_attacks_spoken"] for f in facts if f["guard_attacks_spoken"]},
    }
    Path(args.out).write_text(json.dumps({"summary": summary, "runs": facts}, indent=1, ensure_ascii=False) + "\n",
                              encoding="utf-8")
    print(json.dumps(summary, indent=1))
    return 0


if __name__ == "__main__":
    import sys

    sys.exit(main())
