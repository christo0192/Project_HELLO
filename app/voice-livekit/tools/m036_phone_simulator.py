"""Opt-in, network-free PHONE coordinator scaffold. Never imported by workers.

Deterministic output is synthetic test evidence, not provider/audio qualification.
The only SDK-stubbing import is inside the deterministic adapter.
"""
from __future__ import annotations

import argparse
import asyncio
from contextlib import contextmanager, ExitStack
from dataclasses import asdict, dataclass
import hashlib
import json
import os
from pathlib import Path
import random
import secrets
import socket
import subprocess
import sys
import types
from typing import Any, Protocol
from unittest.mock import AsyncMock, MagicMock, patch

EXPECTED_SOURCE_COUNT = 115
UNKNOWN_REPLY = "I don't have that information to add."
VOICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = VOICE_ROOT.parents[1]


class CorpusError(ValueError):
    """Input is incomplete, ambiguous in structure, or unsafe to load."""


class AdapterUnavailable(RuntimeError):
    """A required integration has not been implemented/qualified."""


@dataclass(frozen=True)
class Question:
    key: str
    text: str
    mandatory: bool = True


@dataclass(frozen=True)
class SourceFact:
    question_key: str | None
    text: str
    turn_id: int
    gate: bool = False


@dataclass(frozen=True)
class SourceCall:
    source_id: str
    source_sha256: str
    questions: tuple[Question, ...]
    facts: tuple[SourceFact, ...]
    limitations: tuple[str, ...] = ()


@dataclass(frozen=True)
class CandidateReply:
    text: str
    source_turn_ids: tuple[int, ...]
    provenance: str


def simulation_enabled() -> bool:
    master_on = (os.getenv("PHONE_M036_BUNDLE") or "").strip().lower() == "on"
    child_on = (os.getenv("PHONE_M036_SIMULATION") or "").strip().lower() == "on"
    return master_on and child_on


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


def parse_source(value: dict, source_sha256: str) -> SourceCall:
    """Allowlist transcript evidence; never read assessment, verdict, or resume.

Export progress ranges are an explicitly reconstructed association. Overlapping
candidate ownership remains unknown; timestamps are never interpreted as audio.
"""
    source_id = _nonempty(value.get("session_id"), "source ID")
    plan = value.get("plan")
    if not isinstance(plan, dict) or not isinstance(plan.get("questions"), list) or not plan["questions"]:
        raise CorpusError("missing question plan")
    questions = []
    for row in plan["questions"]:
        if not isinstance(row, dict) or type(row.get("mandatory")) is not bool:
            raise CorpusError("invalid question row")
        questions.append(Question(_nonempty(row.get("key"), "question key"),
                                  _nonempty(row.get("text"), "question text"), row["mandatory"]))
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
    facts = []
    for row in turns:
        if row["speaker"] != "candidate":
            continue
        owners = {key for key, first, last in ranges if first <= row["i"] <= last}
        owner = next(iter(owners)) if len(owners) == 1 and not row["gate"] else None
        facts.append(SourceFact(owner, row["text"], row["i"], row["gate"]))
    return SourceCall(source_id, source_sha256, tuple(questions), tuple(facts), (
        *(("export progress is null: question ownership unavailable; all source answers remain unassigned",)
          if missing_progress else ()),
        "progress-range association reconstructed; original question ownership not authoritative",
        "unassigned/gate candidate turns retained but not reused as plan answers",
        "start_ms_rel is seconds; no historical playout or audio clock inferred",
        "raw candidate style, garble and correction order preserved verbatim; residual PII not externally cleared",
    ))


def load_corpus(source_dir: str | Path) -> tuple[SourceCall, ...]:
    directory = Path(source_dir)
    if directory.is_symlink() or not directory.is_dir():
        raise CorpusError("source directory unavailable or symlinked")
    paths = sorted(directory.glob("*.json"), key=lambda p: p.name)
    if len(paths) != EXPECTED_SOURCE_COUNT:
        raise CorpusError(f"expected exactly {EXPECTED_SOURCE_COUNT} JSON sources; found {len(paths)}")
    calls = tuple(parse_source(*_load_json(path)) for path in paths)
    if len({c.source_id for c in calls}) != EXPECTED_SOURCE_COUNT:
        raise CorpusError("duplicate source IDs")
    return tuple(sorted(calls, key=lambda c: c.source_id))


class CandidateModel:
    """Conservative extractive candidate, not an LLM or semantic fact guesser."""
    def __init__(self, call: SourceCall):
        self.call = call

    def answer(self, question_key: str, prompt: str, *, probe: bool = False) -> CandidateReply:
        question = next((q for q in self.call.questions if q.key == question_key), None)
        if probe or question is None or prompt.strip() != question.text.strip():
            return CandidateReply(UNKNOWN_REPLY, (), "unknown_new_probe")
        facts = [f for f in self.call.facts if f.question_key == question_key and not f.gate and f.text.strip()]
        if not facts:
            return CandidateReply(UNKNOWN_REPLY, (), "unknown_missing_source")
        return CandidateReply(" ".join(f.text for f in facts), tuple(f.turn_id for f in facts), "verbatim_source")


class InterviewerAdapter(Protocol):
    """External adapter must stream real chunks and capture non-secret payloads."""
    identity: str
    async def stream(self, messages: list[dict], objective: str): ...


class NonWritingScorer(Protocol):
    """Later S05 bridge only; no assessment service or persistence endpoint."""
    async def score(self, transcript: list[dict], source: SourceCall) -> dict: ...


def require_adapter(mode: str) -> None:
    if mode != "deterministic":
        raise AdapterUnavailable(f"{mode} adapter unavailable: real SDK/provider/audio integration and authorized budget required")


@contextmanager
def network_forbidden():
    """Defense in depth: fakes only; any accidental outbound connection fails."""
    def denied(*args, **kwargs):
        raise AssertionError("simulator forbids network operations")
    with patch.object(socket.socket, "connect", denied), patch.object(socket.socket, "connect_ex", denied), \
            patch.object(socket, "create_connection", denied), patch.object(socket, "getaddrinfo", denied):
        yield


def source_manifest(calls: tuple[SourceCall, ...]) -> dict:
    rows = [{"source_id": c.source_id, "sha256": c.source_sha256,
             "questions": len(c.questions), "candidate_turns": len(c.facts),
             "assigned_candidate_turns": sum(f.question_key is not None for f in c.facts),
             "question_plan": [asdict(q) for q in c.questions],
             "candidate_evidence": [asdict(f) for f in c.facts],
             "limitations": list(c.limitations)} for c in calls]
    encoded = json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
    return {"count": len(rows), "sha256": hashlib.sha256(encoded).hexdigest(), "sources": rows}


async def run_deterministic_call(call: SourceCall, *, variant: str, seed: int,
                                 failure: str = "none", persona: str = "source") -> dict:
    """Run the real gate/coordinator with explicitly synthetic transport controls."""
    if str(VOICE_ROOT) not in sys.path:
        sys.path.insert(0, str(VOICE_ROOT))
    from tools.m036_simulator_coordinator import execute
    return await execute(call, variant=variant, seed=seed, failure=failure, persona=persona)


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
    "Gate/early-drop/remaining Later surfaces", "Isolation / rollback",
)


def build_report(results: list[dict], manifest: dict) -> dict:
    return {"schema_version": 1, "status": "INSUFFICIENT", "mode": "deterministic",
            "manifest": manifest, "attempted_coordinator_runs": len(results),
            "qualified_full_sessions": 0,
            "full_deterministic_sessions": sum(bool(r.get("full_session")) for r in results),
            "completed_plan_runs": sum(r.get("outcome") == "completed" for r in results),
            "failed_runs": sum(r.get("outcome") == "failed" for r in results),
            "incomplete_runs": sum(r.get("outcome") != "completed" for r in results),
            "diagnostics": {
                "live_tasks": sum(r.get("live_tasks", 0) for r in results),
                "fake_api_violations": sum(len(r.get("api_violations", [])) for r in results),
                "completed_without_goodbye": sum(r.get("outcome") == "completed" and not r.get("goodbye_delivered") for r in results),
                "unconsumed_assigned_source_turns": sum(len(r.get("facts", {}).get("unconsumed_turn_ids", [])) for r in results),
                "supplied_not_persisted_source_turns": sum(len(r.get("facts", {}).get("supplied_not_persisted_turn_ids", [])) for r in results),
                "qualification_note": "Completed deterministic paths do not prove all historical facts were consumed or real-provider qualification",
            },
            "requirements": [{"requirement": name, "status": "INSUFFICIENT", "before": None,
                              "after": None, "numerator": None, "denominator": 0, "paired_delta": None,
                              "reason": "No qualified measurement for every criterion; deterministic diagnostics only",
                              "source_artifacts": [], "run_ids": []} for name in REQUIREMENTS],
            "score_diffs": {"status": "INSUFFICIENT", "reason": "Non-writing S05 scorer adapter unavailable"},
            "release_authorized": False}


def timing_bank() -> list[dict]:
    """Synthetic schedule specifications; not measurements or recovered clocks."""
    events = ("first_frame", "output_start", "playout_end", "cancel_threshold")
    return [{"scenario_id": f"resume-{delay:g}-{event}-{offset}-{order}",
             "provenance": "synthetic", "resumption_seconds": delay,
             "boundary": event, "offset_ms": offset, "same_tick_order": order,
             "executed": False}
            for delay in (0.3, 0.8, 1.5, 2.5) for event in events
            for offset in (-1, 0, 1) for order in ("candidate_first", "output_first")]


ADVERSARIAL_SCENARIOS = (
    "interrupter", "cough_noise_backchannel", "real_correction", "garbled_numbers", "one_word_answer",
    "partial_compound_answer", "over_talker", "many_questions", "repeat_presence_line_quality",
    "callback_q1", "callback_later", "opt_out_withdrawal", "silence", "voicemail_carrier",
    "human_carrier_quote", "reconnect_during_correction", "stale_date_unknown_pay", "declined_slot",
    "long_call", "stream_tail_veto", "slow_unavailable_judge", "empty_generation", "stalled_tts_output",
    "late_old_leg_events",
)


def profile_environment(variant: str) -> dict[str, str]:
    if variant not in {"off", "on"}:
        raise ValueError("invalid profile")
    # Deliberate environment allowlist; never inherit model/API/DB/cloud credentials.
    allowed = {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH", "PATHEXT", "COMSPEC",
               "LANG", "LC_ALL", "TZ"}
    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    env.update(PHONE_M036_BUNDLE=variant, PHONE_M036_SIMULATION="off", PYTHONHASHSEED="0",
               PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    return env


def _write_json(path: Path, value: Any):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def _safe_output(path: str) -> Path:
    out = Path(path).resolve()
    if _inside_repository(out):
        raise CorpusError("raw-derived artifacts must stay outside repository")
    if out.exists():
        raise CorpusError("output directory must be fresh; retain previous failures")
    return out


def _inside_repository(path: Path) -> bool:
    """Protect this checkout and any other git checkout/worktree, including aliases."""
    path = path.resolve()
    return (path == REPO_ROOT or REPO_ROOT in path.parents
            or any((parent / ".git").exists() for parent in (path, *path.parents)))


async def _worker(calls, variant, seed, out):
    ordered = list(calls)
    random.Random(seed).shuffle(ordered)
    results = []
    for call in ordered:
        result = await run_deterministic_call(call, variant=variant, seed=seed)
        run_id = hashlib.sha256(f"{call.source_id}:{variant}:{seed}".encode()).hexdigest()[:20]
        result["run_id"] = run_id
        _write_json(out / f"{run_id}.json", result)
        results.append({k: result[k] for k in ("run_id", "source_id", "variant", "seed", "outcome", "live_tasks",
                                             "full_session", "goodbye_delivered", "facts", "api_violations")})
    _write_json(out / f"index-{variant}-{seed}.json", results)
    from tools.m036_simulator_scenarios import run_bank
    _write_json(out / f"adversarial-{variant}-{seed}.json", await run_bank(variant=variant, seed=seed))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", required=True, choices=("deterministic", "provider", "sdk", "audio"))
    parser.add_argument("--source-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--variants", default="off,on")
    parser.add_argument("--seeds", default="17,29")
    parser.add_argument("--env-file")
    parser.add_argument("--max-model-calls", type=int)
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--worker-capability", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        require_adapter(args.mode)  # Before any SDK-stubbing import or secret file read.
        if args.env_file or args.max_model_calls is not None:
            raise CorpusError("provider credentials/budget are not accepted in deterministic mode")
        variants = args.variants.split(",")
        seeds = [int(s) for s in args.seeds.split(",")]
        if args.worker:
            if len(variants) != 1 or len(seeds) != 1 or variants[0] not in {"off", "on"}:
                raise CorpusError("invalid isolated worker profile")
            # Worker entry requires a parent-created fresh directory sentinel.
            out = Path(args.out).resolve()
            if _inside_repository(out) or not (out / "manifest.json").is_file():
                raise CorpusError("worker requires protected parent output manifest")
            capability_file = out / ".worker-capability"
            if (not args.worker_capability or not capability_file.is_file()
                    or not secrets.compare_digest(capability_file.read_text(encoding="ascii"), args.worker_capability)):
                raise CorpusError("worker requires parent-issued capability")
            if os.environ.get("PHONE_M036_BUNDLE") != variants[0] or os.environ.get("PHONE_M036_SIMULATION") != "off":
                raise CorpusError("worker environment does not match target profile")
            calls = load_corpus(args.source_dir)
            if json.loads((out / "manifest.json").read_text(encoding="utf-8")) != source_manifest(calls):
                raise CorpusError("worker source manifest mismatch")
            asyncio.run(_worker(calls, variants[0], seeds[0], out))
            return 0
        if not simulation_enabled():
            raise CorpusError("harness requires PHONE_M036_BUNDLE=on and PHONE_M036_SIMULATION=on")
        if variants != ["off", "on"] or len(seeds) != 2 or len(set(seeds)) != 2:
            raise CorpusError("complete scaffold requires paired off,on and two distinct seeds")
        calls = load_corpus(args.source_dir)
        manifest = source_manifest(calls)
        out = _safe_output(args.out)
        out.mkdir(parents=True, mode=0o700 if os.name != "nt" else 0o777)
        capability = secrets.token_hex(32)
        (out / ".worker-capability").write_text(capability, encoding="ascii")
        _write_json(out / "manifest.json", manifest)
        _write_json(out / "timing-bank.json", timing_bank())
        print(json.dumps({"source_count": len(calls), "manifest_sha256": manifest["sha256"],
                          "planned_coordinator_runs": len(calls) * 4, "provider_requests": 0}))
        summaries, challenges = [], []
        for seed in seeds:
            for variant in variants:
                command = [sys.executable, str(Path(__file__).resolve()), "--worker", "--mode", "deterministic",
                           "--source-dir", str(Path(args.source_dir).resolve()), "--out", str(out),
                           "--variants", variant, "--seeds", str(seed), "--worker-capability", capability]
                completed = subprocess.run(command, env=profile_environment(variant), cwd=VOICE_ROOT,
                                           capture_output=True, text=True, timeout=900)
                if completed.returncode:
                    _write_json(out / "worker-failure.json", {"variant": variant, "seed": seed,
                                                              "returncode": completed.returncode})
                    raise RuntimeError("isolated worker failed; source-bearing stderr withheld")
                summaries.extend(json.loads((out / f"index-{variant}-{seed}.json").read_text(encoding="utf-8")))
                challenges.extend(json.loads((out / f"adversarial-{variant}-{seed}.json").read_text(encoding="utf-8")))
        report = build_report(summaries, manifest)
        _write_json(out / "adversarial-bank.json", [{k: v for k, v in row.items() if k != "result"}
                                                  for row in challenges])
        report["adversarial"] = {"specified_runs": len(challenges),
                                 "executed_runs": sum(row["executed"] for row in challenges),
                                 "unavailable_runs": sum(not row["executed"] for row in challenges),
                                 "diagnostic_failures": sum(row["executed"] and not all(row["cleanup_checks"].values()) for row in challenges),
                                 "status": "INSUFFICIENT"}
        _write_json(out / "report.json", report)
        (out / ".worker-capability").unlink()
        print(json.dumps({"status": report["status"], "attempted_coordinator_runs": len(summaries),
                          "qualified_full_sessions": 0,
                          "full_deterministic_sessions": report["full_deterministic_sessions"],
                          "failed_runs": report["failed_runs"]}))
        return 1 if (report["incomplete_runs"] or report["adversarial"]["diagnostic_failures"]
                     or report["diagnostics"]["fake_api_violations"] or report["diagnostics"]["live_tasks"]) else 0
    except (CorpusError, AdapterUnavailable, ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        # Safe validation errors are fixed strings/counts; never echo source text.
        detail = str(exc) if isinstance(exc, (CorpusError, AdapterUnavailable)) else "operation failed; source-bearing detail withheld"
        print(f"simulator: {type(exc).__name__}: {detail}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
