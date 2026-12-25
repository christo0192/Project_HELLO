"""Structured rehearsal: whole structured Lexy interviews in text, on the real session code.

Run from ``app/voice-livekit``::

    python -m rehearsal.structured_run export-bots <bots.draft.json>
    python -m rehearsal.structured_run run --out <dir> [--bots ai,sales,support] [--personas all]
                                          [--prepared <bots.json>] [--seed 1]

One interview is a real ``R1StructuredInterview`` (``r1_structured_session``) driven by its own
``run()`` on the full-interview tier's plumbing: the virtual clock (``rehearsal.vloop``), the SDK
side (``rehearsal.sim``: speech played for its words at the voice's pace, the candidate's turns as
STT finals, the endpoint and the committed turn), the writer that keeps every transcript row.  The
conductor, the speech guard, the judge flow, the pacing planner, the media pause, the disconnect
handling and the ledger are the production code.  Lexy's model calls (judge, answer selection,
follow-up and rewording wording, reactions) go to the structured runner and the reply provider; offline
that is ``rehearsal.structured_fake.FakeLexyModel``.  The candidate is a persona
(``rehearsal.structured_personas``) that hears Lexy's lines and answers by their words.

Each run writes ``runs/<id>.json`` (the transcript with phases and clocks, every Lexy line with its
marker, the ledger posts, every model call with its latency, every guard decision on model text and
what was spoken instead, the events, the outcome, the worker-side audit of every Lexy line) and
``transcripts/<id>.txt``, plus ``score-input/<id>.json`` for the after-call scoring (the API's own
``runR1StructuredAssessment``, run by a Node script outside this package).

Offline nothing here reads a key or calls a network service.  ``--live --env-file <file>`` makes
real calls (``rehearsal.structured_live``): Lexy on the production client, the candidate on a
DeepSeek model; the key is read from that file into memory only, the balance is checked against
``--min-balance`` (at least 1.00 USD) first, and the runs stop at ``--budget-usd``.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

from r1_structured_conductor import CLOSING_RESERVE_SECONDS, SAFETY_STOP_SECONDS, agenda_minutes
from rehearsal import vloop
from rehearsal.llm import Ledger, RecordingProvider
from rehearsal.sim import Runtime, SdkDriver, build_context, build_session, build_writer, capture_logs
from rehearsal.structured_bots import Bot, all_bots, apply_prepared, export, worker_context
from rehearsal.structured_fake import FakeLexyModel
from rehearsal.structured_personas import CORE_PERSONAS, PERSONAS, CandidateState, Persona, TopicView, View, classify

HARNESS = "structured-rehearsal-1"
MAX_SESSION_SEC = 5000.0  # past the structured residency (4680 s): the session ends first
FLOOR_POLL_SEC = 0.1
REACTION_SEC = (0.8, 1.6)
FIRST_NAME = "Asha"
CANDIDATE_NAME = "Asha Rao"
ENV = {
    "R1_LEXY_SMALL_TALK": "on",  # production: on for everyone since 2026-12-22
    "R1_LEXY_READ_ALOUD": "on",
}
MEET_ENV = {"R1_MEET_MEDIA_REQUIRED": "on"}


@dataclass(frozen=True)
class RunSpec:
    bot: str
    persona: str
    seed: int = 1

    @property
    def run_id(self) -> str:
        return f"{self.bot}-{self.persona}-s{self.seed}"


# ----------------------------------------------------------------------------------- the driver
async def run_interview(
    spec: RunSpec,
    bot: Bot,
    persona: Persona,
    *,
    prepared: dict[str, Any] | None = None,
    model_factory: Callable[[Bot, str], Any] | None = None,
    candidate_model: Any = None,
    model_label: str | None = None,
) -> dict[str, Any]:
    """One whole interview; never raises (a broken run is a result)."""
    record: dict[str, Any] = {
        "header": {
            "harness": HARNESS, "run_id": spec.run_id, "bot": bot.key, "bot_name": bot.name,
            "persona": persona.key, "persona_title": persona.title, "expect": persona.expect,
            "max_minutes": int(bot.spoken["max_minutes"]), "meet": persona.meet, "seed": spec.seed,
            # R1.13: the round-2 gate is the safety stop plus the closing (the bot's maximum is retired).
            "limit_seconds": int(SAFETY_STOP_SECONDS + CLOSING_RESERVE_SECONDS),
            "model": model_label or "offline stand-in (rehearsal.structured_fake)",
            "real_model": model_label is not None,
        },
        "rows": [], "lexy_lines": [], "candidate_turns": [], "ledger_posts": [], "model_calls": [],
        "guard": [], "judge_waits": [], "events": [], "phase_trace": [], "log_counts": {},
        "outcome": None, "error": None,
    }
    wall = time.perf_counter()
    previous = {name: os.environ.get(name) for name in {**ENV, **MEET_ENV}}
    os.environ.update(ENV)
    if persona.meet:
        os.environ.update(MEET_ENV)
    else:
        os.environ.pop("R1_MEET_MEDIA_REQUIRED", None)
    try:
        await _drive(spec, bot, persona, record, prepared=prepared, model_factory=model_factory,
                     candidate_model=candidate_model)
    except Exception as exc:  # noqa: BLE001 - a broken run is a result
        record["error"] = f"{type(exc).__name__}: {str(exc)[:300]}"
    finally:
        for name, value in previous.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
    record["wall_seconds"] = round(time.perf_counter() - wall, 2)
    return record


async def _drive(
    spec: RunSpec,
    bot: Bot,
    persona: Persona,
    record: dict[str, Any],
    *,
    prepared: dict[str, Any] | None,
    model_factory: Callable[[Bot, str], Any] | None,
    candidate_model: Any = None,
) -> None:
    from r1_structured_session import R1StructuredInterview

    loop = asyncio.get_running_loop()
    runtime = Runtime(spec.run_id, offline=True)
    session = build_session(runtime)
    identity = "candidate"
    meet = None
    if persona.meet:
        from r1_meet import MEET_PROFILES, MeetChannel

        identity = "meet-3f2a9c1e"
        meet = MeetChannel(identity, MEET_PROFILES["r1_dex_sales"])
    ctx = build_context(runtime, identity=identity)
    bridge = ctx.room.remote_participants[identity]
    stamp = [1_764_800_000_000]
    if persona.meet:
        bridge.attributes = {"r1_meet_mic": f"on:{stamp[0]}", "r1_meet_cam": f"on:{stamp[0]}"}
    writer = build_writer(runtime)
    posts: list[dict[str, Any]] = record["ledger_posts"]

    async def post_ledger(ledger: dict[str, Any], *, seq: int, final: bool, room: str | None = None) -> Any:
        posts.append({"seq": seq, "final": final, "t": round(loop.time(), 2), "ledger": json.loads(json.dumps(ledger))})
        return SimpleNamespace(ok=True, status=201)

    writer.structured_ledger = post_ledger  # type: ignore[attr-defined]
    lines = (prepared or {}).get("answer_lines")
    estimates = ((prepared or {}).get("estimate") or {}).get("by_topic")
    context = worker_context(
        bot, first_name=FIRST_NAME, answer_lines=lines, estimates=estimates,
        candidate_identity=None if persona.meet else "candidate",
    )
    themes_by_title = {topic["title"]: bot.themes.get(topic["id"], "") for _b, topic, _s in bot.topics()}
    model = (model_factory or (lambda _bot, seed: FakeLexyModel(seed, themes_by_title)))(bot, spec.run_id)
    record["answer_lines"] = context["structured"]["wrapup"]["answer_lines"]
    record["header"]["estimate_minutes"] = ((prepared or {}).get("estimate") or {}).get("minutes")
    # Offline the stand-in sleeps on the virtual clock; a live provider would be wrapped in
    # ``vloop.production_stream`` so its real seconds pass on the clock.
    recorder = RecordingProvider(model.provider, Ledger(), role="interviewer", clock=loop.time)
    record["header"]["candidate"] = "live model" if candidate_model is not None else "scripted persona"
    recorders = {"interviewer": recorder, "learner": recorder}

    with capture_logs(loop.time) as logs:
        interview = R1StructuredInterview(
            ctx, context, session, writer, clock=loop.time, structured_runner=model.runner, meet=meet,
        )
        runtime.interview = interview
        _instrument(interview, record, loop)
        driver = SdkDriver(runtime, session, ctx, recorders)
        state = persona.fresh()
        conductor = interview._conductor
        if conductor is not None:
            record["header"]["agenda_minutes"] = agenda_minutes(conductor.script)
        if conductor is not None and persona.quit_after is not None:
            rated = sum(1 for t in conductor.script.all_topics() if t.block in ("qualify", "core"))
            state.quit_after = max(1, min(persona.quit_after, rated - 1))
        run_task = asyncio.ensure_future(interview.run())
        controls = SimpleNamespace(ctx=ctx, bridge=bridge, stamp=stamp, identity=identity)
        loop_task = asyncio.ensure_future(_candidate_loop(runtime, driver, interview, bot, state, record, run_task,
                                                          controls, candidate_model))
        try:
            done, _ = await asyncio.wait({run_task, loop_task}, timeout=MAX_SESSION_SEC,
                                         return_when=asyncio.FIRST_COMPLETED)
            if loop_task in done and not run_task.done():
                failure = loop_task.exception()
                if failure is not None:
                    record["error"] = f"candidate loop: {type(failure).__name__}: {str(failure)[:300]}"
                    run_task.cancel()
                else:
                    with contextlib.suppress(asyncio.TimeoutError):
                        await asyncio.wait_for(asyncio.shield(run_task), MAX_SESSION_SEC)
            if not run_task.done():
                record["error"] = record["error"] or "session_cap"
                run_task.cancel()
            await asyncio.gather(run_task, return_exceptions=True)
            if not run_task.cancelled() and run_task.exception() is None:
                record["outcome"] = run_task.result()
            elif not run_task.cancelled():
                exc = run_task.exception()
                record["error"] = f"session: {type(exc).__name__}: {str(exc)[:300]}"
        finally:
            if not loop_task.done():
                loop_task.cancel()
            await asyncio.gather(loop_task, return_exceptions=True)
            _collect(runtime, interview, writer, model, record, logs, bot)


def _instrument(interview: Any, record: dict[str, Any], loop: asyncio.AbstractEventLoop) -> None:
    """Wrap three session methods to record what was spoken, the guard's decisions and the judge waits."""
    start_text = interview._start_text
    st_guarded = interview._st_guarded
    st_call = interview._st_call

    def clocks() -> dict[str, Any]:
        conductor = interview._conductor
        return {
            "t": round(loop.time(), 2),
            "i_sec": round(conductor.interview_seconds(), 1) if conductor is not None else None,
            "s_sec": round(float(interview.machine.session_clock), 1),
            "phase": interview.machine.transcript_phase(),
        }

    def spy_start_text(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
        record["lexy_lines"].append({**clocks(), "marker": marker, "text": text, "interruptible": interruptible})
        return start_text(text, interruptible=interruptible, marker=marker, voice=voice)

    def spy_guarded(raw: Any, move: str) -> str:
        spoken = st_guarded(raw, move)
        from r1_structured_guard import speech_guard

        cleaned = " ".join(str(raw or "").split())
        verdict = speech_guard(cleaned, "question") if cleaned else None
        record["guard"].append({
            **clocks(), "move": move, "raw": cleaned, "ok": bool(verdict and verdict.ok),
            "reasons": list(verdict.reasons) if verdict is not None else ["empty_or_late"],
            "kept": spoken,
        })
        return spoken

    async def spy_call(request: Any, index: Any) -> Any:
        started = loop.time()
        result = await st_call(request, index)
        record["judge_waits"].append({
            **clocks(), "kind": request.kind, "turn_index": index,
            "wait_after_commit": round(loop.time() - started, 3), "answered": result is not None,
        })
        return result

    interview._start_text = spy_start_text
    interview._st_guarded = spy_guarded
    interview._st_call = spy_call


# ------------------------------------------------------------------------------- the candidate
async def _wait_floor(rt: Runtime, reaction: float, run_task: asyncio.Future) -> None:
    quiet_since: float | None = None
    while not run_task.done():
        if rt.floor_free:
            if quiet_since is None:
                quiet_since = rt.now()
            if rt.now() - quiet_since >= reaction:
                return
        else:
            quiet_since = None
        await asyncio.sleep(FLOOR_POLL_SEC)


async def _wait_new_speech(rt: Runtime, since: float, run_task: asyncio.Future) -> None:
    while not run_task.done():
        if any(s.speaker == "bot" and s.t_start >= since for s in rt.spans) and rt.floor_free:
            return
        await asyncio.sleep(0.25)


def _topic_view(interview: Any, bot: Bot) -> TopicView:
    conductor = interview._conductor
    state = conductor.current_topic if conductor is not None else None
    if state is None:
        return TopicView(None, None, None, None, None)
    topic = state.topic
    return TopicView(topic.id, topic.block, topic.kind, topic.title, bot.themes.get(topic.id))


async def _candidate_loop(
    rt: Runtime, driver: SdkDriver, interview: Any, bot: Bot, state: CandidateState, record: dict[str, Any],
    run_task: asyncio.Future, controls: SimpleNamespace, candidate_model: Any = None,
) -> None:
    import random

    rng = random.Random(f"structured-candidate:{record['header']['run_id']}")
    since = rt.now()
    while not run_task.done():
        await _wait_floor(rt, rng.uniform(*REACTION_SEC), run_task)
        if run_task.done():
            return
        heard = [s.text for s in rt.spans if s.speaker == "bot" and s.t_start >= since and s.t_end is not None]
        if not heard:
            mark = rt.now()
            await _wait_new_speech(rt, mark, run_task)
            continue
        view = View(
            heard=heard, prompt=classify(heard[-1]), topic=_topic_view(interview, bot),
            phase=interview.machine.phase.value, readtext=rt.page.get("readtext") or None, meet=state.p.meet,
        )
        events = state.due_events(view)
        for _index, event, seconds in events:
            await _raise_event(rt, interview, controls, event, seconds, record)
        if events:
            # Lexy paused and will re-ask after the event: listen to what she says from here.
            since = rt.now()
            continue
        turn = state.respond(view)
        scripted = turn.text
        if candidate_model is not None and turn.kind == "say":
            history = [("Lexy" if s.speaker == "bot" else "Candidate", s.text) for s in rt.spans if s.t_end is not None]
            turn.text = await candidate_model.word(
                state.p, role_name=bot.spoken["role_name"], heard=heard, history=history,
                reference=turn.text, act=turn.act)
        conductor = interview._conductor
        entry = {
            "n": len(record["candidate_turns"]) + 1, "act": turn.act, "prompt": view.prompt,
            "topic_id": view.topic.topic_id, "theme": view.topic.theme, "phase": view.phase,
            "heard_last": heard[-1][:160], "text": turn.text if turn.kind == "say" else None,
            "scripted": scripted if candidate_model is not None else None,
            "t": round(rt.now(), 2),
            "i_sec": round(conductor.interview_seconds(), 1) if conductor is not None else None,
        }
        if turn.kind != "say":
            entry["silent"] = True
            record["candidate_turns"].append(entry)
            since = rt.now()
            await _wait_new_speech(rt, since, run_task)
            continue
        result = await driver.speak(turn.text, wps=turn.wps, act=turn.act, role="candidate")
        span = result.get("span")
        entry["suppressed"] = result.get("why") if result.get("suppressed") else None
        entry["seconds"] = None if span is None or span.t_end is None else round(span.t_end - span.t_start, 1)
        record["candidate_turns"].append(entry)
        since = span.t_end if span is not None and span.t_end is not None else rt.now()


async def _raise_event(rt: Runtime, interview: Any, controls: SimpleNamespace, event: str, seconds: float,
                       record: dict[str, Any]) -> None:
    ctx, bridge = controls.ctx, controls.bridge
    entry = {"kind": event, "t_start": round(rt.now(), 2), "phase": interview.machine.transcript_phase(),
             "seconds": seconds}
    if event == "camera_off":
        controls.stamp[0] += 1000
        bridge.attributes["r1_meet_cam"] = f"off:{controls.stamp[0]}"
        ctx.room.emit("participant_attributes_changed", {}, bridge)
        await asyncio.sleep(seconds)
        controls.stamp[0] += 1000
        bridge.attributes["r1_meet_cam"] = f"on:{controls.stamp[0]}"
        ctx.room.emit("participant_attributes_changed", {}, bridge)
    elif event == "disconnect":
        participant = ctx.room.remote_participants[controls.identity]
        ctx.room.emit("participant_disconnected", participant)
        await asyncio.sleep(seconds)
        ctx.room.emit("participant_connected", participant)
    entry["t_end"] = round(rt.now(), 2)
    entry["machine_phase_after"] = interview.machine.phase.value
    record["events"].append(entry)


# ---------------------------------------------------------------------------------- collection
def _collect(rt: Runtime, interview: Any, writer: Any, model: Any, record: dict[str, Any], logs: list, bot: Bot) -> None:
    from r1_structured_guard import audit_spoken_turn

    machine = interview.machine
    conductor = interview._conductor
    spans = list(rt.spans)
    rows = []
    pools: dict[tuple[str, str], list[Any]] = {}
    for span in spans:
        pools.setdefault((span.speaker, _norm(span.text)), []).append(span)
    for saved in sorted(writer.saved, key=lambda item: item["index"]):
        row = {
            "turn_index": saved["index"], "speaker": saved["speaker"], "text": saved["text"],
            "phase": saved["phase"], "interrupted": bool(saved.get("interrupted")),
        }
        pool = pools.get((saved["speaker"], _norm(saved["text"])))
        span = pool.pop(0) if pool else None
        if span is not None:
            row.update({"t_start": round(span.t_start, 2), "t_end": None if span.t_end is None else round(span.t_end, 2),
                        "s_sec": round(span.s_sec, 1), "source": span.source})
        rows.append(row)
    record["rows"] = rows
    # Every stretch of speech on the clock (who, when, what): the overlap checks read these.
    record["spans"] = [
        {"speaker": span.speaker, "source": span.source, "t_start": round(span.t_start, 2),
         "t_end": None if span.t_end is None else round(span.t_end, 2), "text": span.text[:200],
         "interrupted": span.interrupted, "phase": span.phase}
        for span in spans
    ]
    record["phase_trace"] = [
        {"phase": item["attributes"]["phase"], "t": item["t"], "s_sec": item["s_sec"]}
        for item in rt.attributes if "phase" in item["attributes"]
    ]
    record["model_calls"] = [call.as_dict() for call in getattr(model, "calls", [])]
    counts: dict[str, int] = {}
    kept = []
    for line in logs:
        kind = str(line.get("error_type") or "")
        if not kind.startswith("r1_"):
            continue
        counts[kind] = counts.get(kind, 0) + 1
        if kind.startswith("r1_structured") or kind in ("r1_runtime_failure", "r1_exit_funnel_failed", "r1_read_aloud",
                                                         "r1_opening"):
            kept.append({"t": line.get("_t"), "type": kind, "category": line.get("error_category"),
                         "schema": line.get("schema")})
    record["log_counts"] = counts
    record["log_events"] = kept
    final = next((post["ledger"] for post in reversed(record["ledger_posts"]) if post["final"]), None)
    record["final_ledger"] = final or (conductor.ledger(final=True) if conductor is not None else None)
    record["end_reason"] = getattr(conductor, "end_reason", None)
    record["interview_seconds"] = round(conductor.interview_seconds(), 1) if conductor is not None else None
    record["session_seconds"] = round(float(machine.session_clock), 1)
    record["wall_session_seconds"] = round(conductor.session_elapsed(), 1) if conductor is not None else None
    facts = [line["text"] for line in (record.get("answer_lines") or []) if line.get("source") == "facts"]
    facts = facts or [line.strip() for line in str(bot.spoken.get("candidate_facts") or "").splitlines() if line.strip()]
    record["audit_worker"] = [
        {"turn_index": row["turn_index"], "flags": list(flags), "text": row["text"]}
        for row in rows
        if row["speaker"] == "bot"
        for flags in [audit_spoken_turn(_without_facts(row["text"], facts))]
        if flags
    ]


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", str(text or "").lower())).strip()


def _without_facts(text: str, facts: list[str]) -> str:
    """The text without whole sentences read from the TA's facts box (ruling N3)."""
    folded_facts = {_norm(line) for line in facts}
    parts = re.split(r"(?<=[.!?])\s+", str(text or "").strip())
    return " ".join(part for part in parts if _norm(part) not in folded_facts)


# ---------------------------------------------------------------------------------- rendering
def _clock(seconds: Any) -> str:
    if not isinstance(seconds, (int, float)):
        return "  -  "
    value = max(0, int(seconds))
    return f"{value // 60:02d}:{value % 60:02d}"


def transcript_text(record: dict[str, Any]) -> str:
    head = record["header"]
    lines = [
        f"# {head['run_id']}  bot={head['bot_name']} (about {head.get('agenda_minutes', '?')} min)  "
        f"persona={head['persona_title']}",
        f"# model: {head['model']}  meet={head['meet']}",
        f"# outcome={record.get('outcome')}  end_reason={record.get('end_reason')}  "
        f"I={_clock(record.get('interview_seconds'))}  S={_clock(record.get('session_seconds'))}  error={record.get('error')}",
        "# T<n> = transcript turn index; I = interview clock; phase as stored",
        "",
    ]
    markers = {}
    for item in record["lexy_lines"]:
        markers.setdefault(_norm(item["text"]), []).append(item)
    events = list(record.get("events") or [])
    for row in record["rows"]:
        while events and isinstance(row.get("t_start"), (int, float)) and events[0]["t_start"] <= row["t_start"]:
            event = events.pop(0)
            lines.append(f"            -- event {event['kind']} for {event['seconds']:.0f}s (phase {event['phase']}) --")
        who = "LEXY" if row["speaker"] == "bot" else "CAND"
        mark = ""
        if row["speaker"] == "bot":
            pool = markers.get(_norm(row["text"]))
            if pool:
                item = pool.pop(0)
                mark = f" [{item['marker']}]"
                i_sec = item.get("i_sec")
            else:
                mark = " [model reply]" if row.get("source") == "reply" else ""
                i_sec = None
        else:
            i_sec = None
        cut = " (cut)" if row.get("interrupted") else ""
        lines.append(f"T{row['turn_index']:<3} [I {_clock(i_sec)} | S {_clock(row.get('s_sec'))}] {row['phase']:<8} {who}{mark}{cut}: {row['text']}")
    for event in events:
        lines.append(f"            -- event {event['kind']} for {event['seconds']:.0f}s (phase {event['phase']}) --")
    return "\n".join(lines) + "\n"


def score_input(record: dict[str, Any], bot: Bot, prepared: dict[str, Any] | None) -> dict[str, Any]:
    """What the after-call scoring reads for this session (the Node entry stands up the tables)."""
    return {
        "run_id": record["header"]["run_id"],
        "bot_key": bot.key,
        "version": {
            "id": bot.version_id, "bot_id": f"bot-{bot.key}", "version": 1, "script": bot.script,
            "scorecard": bot.scorecard, "spoken": bot.spoken, "content_sha": (prepared or {}).get("content_sha"),
            "scorecard_sha": (prepared or {}).get("scorecard_sha"), "bot_name": bot.name,
        },
        "rows": [
            {"turn_index": r["turn_index"], "speaker": r["speaker"], "text": r["text"], "phase": r["phase"],
             "interrupted": r["interrupted"]}
            for r in record["rows"]
        ],
        "ledger": record.get("final_ledger"),
        "ledger_final": any(p["final"] for p in record["ledger_posts"]),
        "candidate_name": CANDIDATE_NAME,
        "session_status": "completed" if record.get("outcome") == "complete" else "failed",
    }


# ------------------------------------------------------------------------------------------ CLI
def _load_prepared(path: str | None) -> dict[str, Any]:
    if not path:
        return {}
    return json.loads(Path(path).read_text(encoding="utf-8"))


def plan(bots: list[str], personas: list[str], seed: int) -> list[RunSpec]:
    return [RunSpec(bot, persona, seed) for bot in bots for persona in personas]


@dataclass
class LiveSettings:
    env_file: str
    min_balance: float = 1.0
    budget_usd: float = 2.0


async def run_many(
    specs: list[RunSpec], out: Path, prepared_all: dict[str, Any], live: LiveSettings | None = None,
) -> list[dict[str, Any]]:
    bots = all_bots()
    for key, bot in bots.items():
        apply_prepared(bot, prepared_all.get(key))
    summaries = []
    ledger = None
    model_factory = candidate = label = None
    if live is not None:
        from rehearsal.llm import Ledger as _Ledger
        from rehearsal.structured_live import LiveCandidate, LiveLexyModel, check_balance, read_env_file

        env = read_env_file(live.env_file)
        ledger = _Ledger(budget_usd=live.budget_usd)
        balance = await check_balance(env, ledger, live.min_balance)
        (out / "live.json").write_text(json.dumps({"balance_before": balance}, indent=1) + "\n", encoding="utf-8")
        model_factory = lambda _bot, _seed: LiveLexyModel(env, ledger)  # noqa: E731
        candidate = LiveCandidate(env, ledger)
        label = f"live: Lexy {env.get('R1_LLM_MODEL') or 'deepseek-flash'} via r1_llm.build_r1_llm; candidate deepseek-flash"
    for spec in specs:
        if ledger is not None and ledger.over_budget:
            print(json.dumps({"stopped": "budget", "spent_estimate_usd": round(ledger.cost_usd, 4)}), flush=True)
            break
        bot = bots[spec.bot]
        persona = PERSONAS[spec.persona]
        prepared = prepared_all.get(spec.bot)
        record = await run_interview(spec, bot, persona, prepared=prepared, model_factory=model_factory,
                                     candidate_model=candidate, model_label=label)
        if ledger is not None:
            record["header"]["ledger"] = ledger.summary()
        (out / "runs").mkdir(parents=True, exist_ok=True)
        (out / "transcripts").mkdir(parents=True, exist_ok=True)
        (out / "score-input").mkdir(parents=True, exist_ok=True)
        (out / "runs" / f"{spec.run_id}.json").write_text(json.dumps(record, indent=1, ensure_ascii=False) + "\n",
                                                          encoding="utf-8")
        (out / "transcripts" / f"{spec.run_id}.txt").write_text(transcript_text(record), encoding="utf-8")
        (out / "score-input" / f"{spec.run_id}.json").write_text(
            json.dumps(score_input(record, bot, prepared), ensure_ascii=False) + "\n", encoding="utf-8")
        summary = {
            "run_id": spec.run_id, "outcome": record["outcome"], "end_reason": record.get("end_reason"),
            "interview_seconds": record.get("interview_seconds"), "error": record["error"],
            "rows": len(record["rows"]), "wall": record["wall_seconds"],
        }
        summaries.append(summary)
        print(json.dumps(summary), flush=True)
    return summaries


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m rehearsal.structured_run")
    sub = parser.add_subparsers(dest="command", required=True)
    exp = sub.add_parser("export-bots")
    exp.add_argument("path")
    run = sub.add_parser("run")
    run.add_argument("--out", required=True)
    run.add_argument("--bots", default="ai,sales,support")
    run.add_argument("--personas", default="all")
    run.add_argument("--prepared")
    run.add_argument("--seed", type=int, default=1)
    run.add_argument("--live", action="store_true", help="real model calls (needs --env-file)")
    run.add_argument("--env-file", help="KEY=VALUE file holding DEEPSEEK_API_KEY (never printed)")
    run.add_argument("--min-balance", type=float, default=1.0)
    run.add_argument("--budget-usd", type=float, default=2.0)
    run.add_argument("--score-bundle", help="the scorer bundle: after the interviews, score them with it")
    run.add_argument("--rescore-input", help="no interviews: score the stored score-input files of this folder")
    args = parser.parse_args(argv)
    if args.command == "export-bots":
        Path(args.path).write_text(json.dumps(export(all_bots()), indent=1) + "\n", encoding="utf-8")
        return 0
    live = None
    if args.live:
        if not args.env_file:
            print("--live needs --env-file", file=sys.stderr)
            return 2
        if args.min_balance < 1.0:
            print("--min-balance below the owner's 1.00 USD floor is refused", file=sys.stderr)
            return 2
        live = LiveSettings(args.env_file, args.min_balance, args.budget_usd)
    personas = (list(CORE_PERSONAS) + ["camera_off", "disconnect", "confused", "never_heard"]
                if args.personas == "all" else args.personas.split(","))
    specs = plan(args.bots.split(","), personas, args.seed)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    if args.rescore_input:
        if not args.score_bundle:
            print("--rescore-input needs --score-bundle", file=sys.stderr)
            return 2
        summaries = _stage_rescore(Path(args.rescore_input), out, live)
    else:
        summaries = vloop.run_virtual(run_many(specs, out, _load_prepared(args.prepared), live))
    (out / "summary.json").write_text(json.dumps(summaries, indent=1) + "\n", encoding="utf-8")
    if args.score_bundle:
        from rehearsal.structured_live import read_env_file, score_with_bundle

        env = read_env_file(args.env_file) if live is not None else None
        code = score_with_bundle(args.score_bundle, out, env)
        print(json.dumps({"scoring_exit": code}), flush=True)
        _balance_after(out, live)
        return 0 if code == 0 else 6
    _balance_after(out, live)
    return 0


def _stage_rescore(source: Path, out: Path, live: "LiveSettings | None") -> list[dict[str, Any]]:
    """Copy stored score inputs into ``out/score-input`` (no interviews).  On the test box the folder
    must be under /data/inputs/r1 (the same rule the box applies to --prepared and --score-bundle)."""
    import shutil

    resolved = source.resolve()
    if str(resolved).startswith("/data") and not str(resolved).startswith("/data/inputs/r1/"):
        raise SystemExit("--rescore-input must be under /data/inputs/r1/")
    files = sorted(resolved.glob("*.json"))
    target = out / "score-input"
    target.mkdir(parents=True, exist_ok=True)
    for path in files:
        shutil.copyfile(path, target / path.name)
    if live is not None:
        import asyncio as _asyncio

        from rehearsal.llm import Ledger as _Ledger
        from rehearsal.structured_live import check_balance, read_env_file

        balance = _asyncio.run(check_balance(read_env_file(live.env_file), _Ledger(), live.min_balance))
        (out / "live.json").write_text(json.dumps({"balance_before": balance}, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"rescore_inputs": len(files)}), flush=True)
    return [{"run_id": path.stem, "rescore": True} for path in files]


def _balance_after(out: Path, live: "LiveSettings | None") -> None:
    """Live runs: the balance after the interviews and the scoring, beside the one before."""
    if live is None:
        return
    import asyncio as _asyncio

    from rehearsal.structured_live import read_balance, read_env_file

    after = _asyncio.run(read_balance(read_env_file(live.env_file)))
    path = out / "live.json"
    data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    data["balance_after"] = after
    before = (data.get("balance_before") or {}).get("total")
    if isinstance(before, (int, float)) and isinstance(after, (int, float)):
        data["spent_usd"] = round(before - after, 4)
    path.write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"spent_usd": data.get("spent_usd")}), flush=True)


if __name__ == "__main__":
    sys.exit(main())
