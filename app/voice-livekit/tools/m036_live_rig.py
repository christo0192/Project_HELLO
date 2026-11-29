#!/usr/bin/env python3
"""M036 S17 test-only audio rehearsal. Real providers are ALWAYS explicit.

Run --help or see docs/runbooks/phone-m036-s17.md. No worker/dial/database route.
"""
from __future__ import annotations

import argparse
import asyncio
from contextlib import AsyncExitStack
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch

VOICE_ROOT = Path(__file__).resolve().parents[1]
if str(VOICE_ROOT) not in sys.path:
    sys.path.insert(0, str(VOICE_ROOT))

from tools import m036_live_evidence as evidence
from tools import m036_live_scenarios as scenarios
from tools.m036_live_providers import (RealProviders, arm_environment, configuration,
                                       production_profile, provider_only_network,
                                       read_environment, read_profile_overrides, secrets_from)
from tools.r1_stt_ab import redact


def source_fingerprint():
    digest = hashlib.sha256()
    paths = [VOICE_ROOT / name for name in ("agent.py", "phone.py", "endpointing_phase.py")]
    paths += sorted((VOICE_ROOT / "tools").glob("m036_*.py"))
    for path in paths:
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()


def qualify(verdict, raw):
    """Per-run parity WARNINGS (energy VAD, EOU fallback, S03/S10 shim, ...)
    turn PASS into INSUFFICIENT. The declared, static harness limitations do
    not: they are reported next to the verdict (``qualified`` is False when
    any applies), so a clean, fully measured run on a production-parity host
    can still PASS."""
    if verdict["status"] == "PASS" and raw.get("warnings"):
        verdict["status"] = "INSUFFICIENT"
        verdict["missing"].append("production parity (see warnings)")
    verdict["limitations"] = list(raw.get("limitations") or [])
    verdict["qualified"] = not verdict["limitations"]
    return verdict


def usage_minutes(raw):
    """Billed provider audio of one finished run: streamed STT + TTS + re-transcription.

    Vendor fakes report ``billed`` False and cost nothing; a run that raised
    reports no ``billed`` key and is charged its whole allowance as STT."""
    usage = raw.get("usage") or {}
    if usage.get("billed") is False:
        return 0.
    return sum(float(usage.get(key) or 0.) for key in ("stt_seconds", "tts_seconds", "verify_seconds")) / 60.


async def run_batch(selected, arm, out, config_hash, *, concurrency, max_minutes,
                    resume=False, factory=None, secrets=(), verify="all", max_audio_minutes=None,
                    partial_budget=False):
    """Injectable runner. Reservation occurs before constructing any provider.

    Scenarios already finished under the same identity (``--resume``) are not
    reserved again. ``max_audio_minutes`` caps billed provider audio (streamed
    STT + TTS + re-transcription): a new call starts only while the audio
    already used plus every in-flight reservation plus its own still fits.
    ``partial_budget`` lets a selection whose whole reservation exceeds the
    audio cap start anyway: calls run in order while they fit, and the rest
    are written NOT RUN (audio budget) for a later ``--resume``. The cap itself
    is never relaxed, and the wall-clock preflight still applies.
    """
    identities = {s.name: evidence.run_identity(s, arm, config_hash) for s in selected}
    pending = [s for s in selected if not (resume and evidence.finished(
        Path(out) / s.name / "result.json", identities[s.name]))]
    budget = evidence.estimate(pending, verify=verify)
    if budget["reserved_wall_minutes"] > max_minutes:
        raise ValueError(f"preflight requires {budget['reserved_wall_minutes']:.2f} reserved minutes; increase --max-minutes")
    if (max_audio_minutes is not None and not partial_budget
            and budget["audio_minutes"] > max_audio_minutes):
        raise ValueError(f"preflight requires {budget['audio_minutes']:.2f} provider audio minutes; "
                         "increase --max-audio-minutes or select fewer scenarios")
    evidence.save_json(Path(out) / "preflight.json", budget, secrets)
    semaphore = asyncio.Semaphore(concurrency)
    deadline = time.monotonic() + max_minutes * 60
    audio = {"used": 0., "reserved": 0.}

    async def one(scenario):
        identity = identities[scenario.name]
        folder = Path(out) / scenario.name
        result_path = folder / "result.json"
        if resume and evidence.finished(result_path, identity):
            return json.loads(result_path.read_text(encoding="utf-8"))
        if result_path.exists() and not (resume and _not_started(result_path, identity)):
            raise ValueError("existing result has different identity or --resume absent; use a fresh --out")
        async with semaphore:
            folder.mkdir(parents=True, exist_ok=True)
            reservation = evidence.estimate([scenario], verify=verify)["audio_minutes"]
            if max_audio_minutes is not None and (
                    audio["used"] + audio["reserved"] + reservation > max_audio_minutes):
                # Never started, so nothing is billed and --resume can run it later.
                verdict = {"status": "INSUFFICIENT", "failures": [], "missing": ["not run: audio budget"]}
                row = {"test_only": True, "finished": False, "identity": identity,
                       "scenario": scenario.name, "arm": arm, "verdict": verdict,
                       "audio_budget": {"used_minutes": round(audio["used"], 3),
                                        "reservation_minutes": round(reservation, 3),
                                        "max_audio_minutes": max_audio_minutes}}
                evidence.save_json(result_path, row, secrets)
                print(f"{scenario.name}: NOT RUN (audio budget)", flush=True)
                return row
            audio["reserved"] += reservation
            evidence.save_json(folder / "scenario.json", {**scenarios.asdict(scenario), "test_only": True}, secrets)
            provider = factory(scenario)
            allowance = min(evidence.estimate([scenario], verify=verify)["reserved_wall_minutes"] * 60,
                            max(0., deadline - time.monotonic()))
            try:
                if allowance <= 0:
                    raise TimeoutError("run budget exhausted")
                raw = await asyncio.wait_for(provider.run(scenario, folder, max_seconds=allowance), allowance)
            except Exception as exc:
                raw = {"events": [{"kind": "provider_error", "t": 0., "error_type": type(exc).__name__}],
                       "ended_at": allowance, "checks": {}, "errors": [type(exc).__name__],
                       # An aborted run is billed for what it may have streamed.
                       "usage": {"stt_seconds": allowance, "unmeasured": True},
                       "warnings": [], "limitations": ["Incomplete provider run; no missing evidence is assumed successful."]}
            finally:
                await provider.aclose()
                audio["reserved"] -= reservation
            audio["used"] += usage_minutes(raw)
            metrics, turns = evidence.measure(raw["events"], ended_at=raw["ended_at"], checks=raw["checks"])
            verdict = qualify(evidence.evaluate(metrics, scenario.expected), raw)
            row = {"test_only": True, "finished": True, "identity": identity,
                   "scenario": scenario.name, "scenario_sha256": scenario.digest(), "arm": arm,
                   "configuration_sha256": config_hash, "metrics": metrics, "turns": turns,
                   "verdict": verdict, **raw}
            evidence.save_json(result_path, row, secrets)
            print(f"{scenario.name}: {verdict['status']}", flush=True)
            return row

    rows = await asyncio.gather(*(one(scenario) for scenario in selected))
    report = {"test_only": True, "arm": arm, "configuration_sha256": config_hash,
              "budget": budget, "audio_minutes_used": round(audio["used"], 3),
              "not_run": [row["scenario"] for row in rows if not row.get("finished")],
              "aggregate": evidence.aggregate(rows),
              "calls": [{"scenario": row["scenario"], "verdict": row["verdict"]} for row in rows]}
    evidence.save_json(Path(out) / "report.json", report, secrets)
    return report


def _not_started(path, identity):
    """A same-identity row the audio budget skipped (``finished`` False)."""
    try:
        row = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return row.get("identity") == identity and row.get("finished") is False


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("command", nargs="?", choices=("run", "compare"), default="run")
    result.add_argument("--arm", choices=("today", "new"), default="today")
    result.add_argument("--scenarios", default="invented", help="invented, comma-separated names, scenario JSON/dir, or 115-call corpus dir")
    result.add_argument("--sample", type=int)
    result.add_argument("--env-file")
    result.add_argument("--out", required=True)
    result.add_argument("--concurrency", type=int, default=2, help="1..3; default 2 leaves account socket headroom")
    result.add_argument("--max-minutes", type=float, default=60., help="wall-clock cap for the whole run")
    result.add_argument("--max-audio-minutes", type=float, default=30.,
                        help="cap on billed provider audio: streamed STT + TTS + re-transcription")
    result.add_argument("--partial-budget", action="store_true",
                        help="start a selection whose reservation exceeds --max-audio-minutes; calls run in "
                             "order while they fit, the rest are written NOT RUN for a later --resume")
    result.add_argument("--eou-bound", choices=("min", "max"), default="min",
                        help="only where turn-detector-v1-mini cannot load: min = VAD endpointing (commits at the "
                             "min delay; latency lower bound), max = every turn scored incomplete (waits the max "
                             "delay; latency upper bound). Production lies between.")
    result.add_argument("--resume", action="store_true")
    result.add_argument("--self-check", action="store_true")
    result.add_argument("--preflight-only", action="store_true", help="offline estimate, no SDK/key needed")
    result.add_argument("--scrubbed-corpus", action="store_true", help="assert historical wording was reviewed for residual PII")
    result.add_argument("--verify", choices=("all", "fixed", "none"), default="all",
                        help="re-transcribe played bot audio: all lines, fixed Legal lines only, or none")
    result.add_argument("--cache-dir", help="caller clip cache shared across arms (default <out>/caller-cache)")
    result.add_argument("--profile-env", help="non-secret PHONE_* overrides, e.g. every bundle child=on")
    result.add_argument("--caller", choices=("scripted", "responsive"), default="scripted",
                        help="scripted (default, unchanged) or the M036 responsive caller (answers what was heard; "
                             "generated lines are synthesized with the caller voice on the fly)")
    result.add_argument("--caller-max-generated", type=int, default=12)
    result.add_argument("--today", help="baseline output directory for compare")
    result.add_argument("--new", help="new output directory for compare")
    return result


async def execute(args):
    if not 1 <= args.concurrency <= 3 or not 0 < args.max_minutes <= 1440:
        raise ValueError("concurrency must be 1..3 and max-minutes in (0,1440]")
    if not 0 < args.max_audio_minutes <= 1440:
        raise ValueError("max-audio-minutes must be in (0,1440]")
    out = evidence.safe_output(args.out)
    if args.command == "compare":
        if not args.today or not args.new:
            raise ValueError("compare requires --today and --new")
        report = evidence.compare(args.today, args.new, out)
        print(f"{report['status']} improved={'yes' if report['improved'] else 'no'}")
        # Exit 0 only when nothing regressed AND something got better.
        return 0 if report["status"] == "MEASURED" and report["improved"] else 3
    if not args.self_check:
        selected = scenarios.balanced_sample(scenarios.load(args.scenarios), args.sample)
        budget = evidence.estimate(selected, verify=args.verify)
        if args.caller == "responsive":
            # Responsive caller only: up to 0.5 caller-TTS minutes per scenario
            # for generated lines (no cross-arm cache hits assumed).
            extra = round(0.5 * len(selected), 2)
            budget = {**budget, "audio_minutes": round(budget["audio_minutes"] + extra, 2),
                      "responsive_caller": {"caller_tts_minutes_reserved": extra,
                                            "max_generated": args.caller_max_generated}}
        print(json.dumps({"scenarios": len(selected), **budget}, indent=2))
        evidence.save_json(out / "preflight.json", budget)
        over = (budget["reserved_wall_minutes"] > args.max_minutes
                or (budget["audio_minutes"] > args.max_audio_minutes and not args.partial_budget))
        if args.preflight_only:
            if over:
                print(f"reservation exceeds --max-minutes {args.max_minutes} or "
                      f"--max-audio-minutes {args.max_audio_minutes}", file=sys.stderr)
            return 0
        # With --resume, run_batch re-checks on the unfinished scenarios only
        # (still before any provider is constructed).
        if over and not args.resume:
            raise ValueError("reservation exceeds --max-minutes or --max-audio-minutes; no provider initialized")
        if any(s.source == "historical_reconstruction" for s in selected) and not args.scrubbed_corpus:
            raise ValueError("historical provider run requires --scrubbed-corpus after residual-PII review")
    if not args.env_file:
        raise ValueError("provider runs require --env-file")
    values = read_environment(args.env_file)
    secrets = secrets_from(values)
    evidence.install_redaction(secrets)
    overrides = read_profile_overrides(args.profile_env) if args.profile_env else {}
    runtime_profile, ignored = arm_environment(values, args.arm, production_profile(), overrides)
    public, fingerprint = configuration(values, args.arm)
    profile_digest = hashlib.sha256(json.dumps(
        {k: v for k, v in runtime_profile.items() if v not in secrets}, sort_keys=True).encode()).hexdigest()
    # The EOU bracket changes turn timing, so its results never mix with the default's.
    bound = "" if args.eou_bound == "min" else "eou-bound:" + args.eou_bound
    if getattr(args, "caller", "scripted") == "responsive":
        bound += "caller:responsive:" + str(args.caller_max_generated)
    fingerprint = hashlib.sha256((fingerprint + profile_digest + source_fingerprint() + bound).encode()).hexdigest()
    if ignored:
        # Key NAMES only: the deployed profile pins these, the env file cannot move them.
        print("env-file keys ignored (production profile or arm owns them): " + ", ".join(ignored),
              file=sys.stderr)
    # Remove ambient app credentials/flags, then apply the arm's exact profile.
    runtime = {k: v for k, v in os.environ.items()
               if not (k.startswith(("PHONE_", "SARVAM_", "LIVEKIT_", "SUPABASE_", "DATABASE_", "GEMINI_",
                                     "DEEPSEEK_", "OPENAI_", "GOOGLE_", "API_", "WORKER_", "SCORING_"))
                       or any(part in k for part in ("API_KEY", "SECRET", "TOKEN")))}
    runtime.update(runtime_profile)
    try:
      async with AsyncExitStack() as stack:
        with patch.dict(os.environ, runtime, clear=True), provider_only_network():
            # Sarvam plugins take their aiohttp session from the SDK job context;
            # outside a worker it must be opened explicitly (and inherited by
            # every per-scenario task created below).
            from livekit.agents.utils import http_context
            await stack.enter_async_context(http_context.open())
            if args.self_check:
                provider = RealProviders(values, args.arm, out, environment=runtime_profile,
                                         eou_bound=args.eou_bound)
                provider.initialize()
                try:
                    report = await asyncio.wait_for(provider.self_check(), 45)
                    evidence.save_json(out / "self-check.json", report, secrets)
                    print(json.dumps(report))
                    return 0 if all(report[k] for k in ("tts", "stt", "llm")) else 3
                finally:
                    await provider.aclose()

            def factory(scenario):
                provider = RealProviders(values, args.arm, out, environment=runtime_profile,
                                         verify=args.verify, eou_bound=args.eou_bound, cache_dir=evidence.safe_output(args.cache_dir) if args.cache_dir else None,
                                         caller=args.caller, caller_limits={"max_generated": args.caller_max_generated})
                provider.initialize()
                return provider

            report = await run_batch(selected, args.arm, out, fingerprint,
                concurrency=args.concurrency, max_minutes=args.max_minutes, resume=args.resume,
                factory=factory, secrets=secrets, verify=args.verify,
                max_audio_minutes=args.max_audio_minutes, partial_budget=args.partial_budget)
            return 0 if report["aggregate"]["PASS"] == len(selected) else 3
    except Exception as exc:
        print(redact(f"rig failed: {type(exc).__name__}: {exc}", secrets), file=sys.stderr)
        return 2


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        return asyncio.run(execute(args))
    except (ValueError, OSError) as exc:
        # Env parsing errors never interpolate values. Unexpected SDK errors
        # are handled only inside the installed redaction boundary above.
        print(f"rig: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
