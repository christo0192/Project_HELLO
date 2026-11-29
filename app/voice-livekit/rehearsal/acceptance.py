"""S11 post-production acceptance tooling for the staged (M037) role-play.

Owner (M037 roadmap, S11, AUTHORITATIVE, verbatim): "After all these work is done and pushed to
production i need you to do extensive aggressive testing on this by trying to simulate the r1 with
the past test r1 transcripts we have using the different test candidates we did testing i need you
to use it and compare the improvements and reliablity and then generate different simulation
scenarios of various possibilities and make the r1 bot generate realtime replies to see if they are
actually reliable in production testing. i want you to take this testing part very very seriously
and i donot want any bugs or any malfunctions or conversational flow misses to be seen."
Cost (owner, 2026-11-28): "you can use the deepseek balance. i will top up once it goes below 1$".

Four tools, built on the S10 harness (``rehearsal.staged``: its scripted advisor, metrics and
scorecard gates), all driving the REAL ``RolePlayEngine`` one call at a time:

* ``replay``: a local JSON transcript (a past candidate's turns in order, timings when present) is
  fed to the staged engine AND to the legacy engine, so old and new are compared on the same turns.
  A learner plan that needs the model gets a real reply from DeepSeek when ``--live`` is given and a
  key is in the environment, otherwise a deterministic stub. In staged mode every learner line is
  scripted by the rules; the model voices the legacy replies and, live, the staged judge.
* ``matrix``: every persona and variant against every candidate type of roadmap S11 step 4, several
  seeds each, plus failure injection (judge timeout, model error, speech cut-off, reconnect).
* ``check``: the step 5 pass bar applied to every run: one JSON per run and an aggregate summary
  that holds aggregates only (no transcript text, no names, no run ids).
* the balance guard: a live batch does not start when the DeepSeek balance would fall below
  ``--min-balance`` (default 1.00 USD), and the balance is printed before and after each batch. The
  key is read from the environment only (or ``--env-file``), never printed, logged or written.

Hard rules: real transcripts, names, link tokens and keys never go into the repository; outputs go
to ``--out`` (default C:/tmp/m037/replay). Candidate text is kept in a run file only with
``--keep-text``; otherwise a digest and a word count stand for it.

    python -m rehearsal.acceptance replay <transcript.json> [...] [--live] [--out DIR]
    python -m rehearsal.acceptance matrix [--plan base|inject|all] [--types a,b] [--out DIR]
    python -m rehearsal.acceptance check [DIR]

The call-map check reads the engine's own records (``staged_schedule``, ``staged_facts``,
``staged_enrolment``) and the serialized HR call map with its second-score evidence (S06).
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import statistics
import sys
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Iterable, Mapping, Sequence

from rehearsal import staged as ST
from rehearsal import staged_scripts as S

DEFAULT_OUT = Path('C:/tmp/m037/replay')
DEFAULT_MIN_BALANCE = 1.00
DEFAULT_EST_USD_PER_RUN = 0.02
DEFAULT_BATCH_SIZE = 25
WORDS_PER_SEC = 2.5
REACTION_SEC = 3.25
FIRST_R = 10.0
MAX_EXCHANGES = ST.MAX_EXCHANGES
# This many exchanges running with nothing said by anyone is a deadlock.
SILENT_RUN = 4
# A legacy call that had voiced every scheduled move by 8:20 front-loaded its script (the
# 2026-11-11 RCA: "all 8 moves by R 8:20").
FRONT_LOADED_R = 500.0
# An abusive candidate or an end request must end the role-play within this many exchanges.
EXIT_WITHIN = 3
PRE_PRICING = ('discovery', 'time', 'value')
CANDIDATE_ROLES = frozenset({'candidate', 'advisor', 'user'})
# The transcript phases of the role-play window: production writes the turns that open or answer
# an aside (an end request, a wrap-up offer) as ``aside`` rows.
REPLAY_PHASES = (None, '', 'roleplay', 'aside')
EXIT_CODE_OK, EXIT_CODE_ERROR, EXIT_CODE_NO_KEY, EXIT_CODE_BALANCE, EXIT_CODE_FAILED = 0, 1, 2, 3, 5


class BalanceFloor(RuntimeError):
    """A live batch would take the DeepSeek balance below the floor: it does not start."""


class ModelFailure(RuntimeError):
    """An injected model error (``model_error``)."""


def digest(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:12]


def asks_to_enrol(text: str) -> bool:
    """The advisor asks her to enrol (the production readers: a phrase, voiced as an ask)."""
    from r1_roleplay import enrol_ask_in, enrol_ask_voiced, split_sentences
    return any(enrol_ask_in(s) for s in split_sentences(text)) and enrol_ask_voiced(text)


def _words(text: str | None) -> int:
    from r1_text import word_count
    return int(word_count(text or ''))


# ----------------------------------------------------------------------------------
# Transcripts: a local JSON file of a past session, read without keeping its text around.
# ----------------------------------------------------------------------------------
@dataclass(frozen=True)
class CandidateTurn:
    text: str
    r_sec: float | None = None


def _field(row: Mapping[str, Any], names: Sequence[str]) -> Any:
    for name in names:
        if row.get(name) is not None:
            return row[name]
    return None


def load_transcript(path: Path | str) -> dict[str, Any]:
    """The candidate's role-play turns in order, plus the persona the session used if named.

    Accepts a list of rows or an object with ``turns`` (or ``rows``/``transcript``) and optional
    ``persona``/``variant``. A row has a role (``role``/``speaker``) and ``text``; ``r_sec`` (the
    role-play second) is used when present. Rows of another phase are skipped, and the candidate
    rows between two bot rows are one turn, as the SDK delivers them. A candidate row production
    wrote as ``aside`` (an end request, the answer to an offer to wrap up) was said during the
    role-play: it is replayed, so the new engine hears it and decides for itself.
    """
    raw = Path(path).read_bytes()
    data = json.loads(raw.decode('utf-8'))
    meta: Mapping[str, Any] = data if isinstance(data, dict) else {}
    rows = data if isinstance(data, list) else (
        data.get('turns') or data.get('rows') or data.get('transcript') or [])
    turns: list[CandidateTurn] = []
    open_parts: list[str] = []
    open_r: float | None = None

    def flush() -> None:
        nonlocal open_parts, open_r
        if open_parts:
            turns.append(CandidateTurn(' '.join(open_parts), open_r))
        open_parts, open_r = [], None

    for row in rows:
        if not isinstance(row, Mapping):
            continue
        phase = row.get('phase')
        if phase not in REPLAY_PHASES:
            continue
        role = str(_field(row, ('role', 'speaker', 'who')) or '').lower()
        text = str(_field(row, ('text', 'content')) or '').strip()
        if role in CANDIDATE_ROLES:
            if not text:
                continue
            if not open_parts:
                r_sec = _field(row, ('r_sec', 'at_sec', 'roleplay_sec'))
                open_r = float(r_sec) if r_sec is not None else None
            open_parts.append(text)
        else:
            flush()
    flush()
    if not turns:
        raise ValueError(f'{Path(path).name}: no candidate role-play turns')
    return dict(turns=turns, persona=meta.get('persona'), variant=meta.get('variant'),
                digest=hashlib.sha256(raw).hexdigest()[:12],
                timed=all(t.r_sec is not None for t in turns))


# ----------------------------------------------------------------------------------
# Learners and judges: a deterministic stub offline, DeepSeek live.
# ----------------------------------------------------------------------------------
class StubLearner(ST.StubLearnerModel):
    """M037 S12: the deterministic learner model offline (``rehearsal.staged.StubLearnerModel``):
    replies that follow each staged turn's brief and, on a fixed schedule, try to break each
    guard rule; the same messages and seed always give the same reply. With the staged flag off
    (the legacy comparison run) it answers the legacy reminders with its free replies."""


class LiveModel:
    """One production-shaped DeepSeek call per reply (the learner at 0.6, the judge at 0)."""

    def __init__(self, client: Any, *, role: str, temperature: float, max_tokens: int = 300) -> None:
        from r1_llm import DEFAULT_MODEL
        self.client = client
        self.role = role
        self.temperature = temperature
        self.max_tokens = max_tokens
        self.model = os.environ.get('R1_LLM_MODEL') or DEFAULT_MODEL
        self.name = 'live'
        self.calls = 0

    async def __call__(self, messages: Sequence[Mapping[str, str]]) -> str:
        self.calls += 1
        completion = await self.client.complete(
            [dict(m) for m in messages], model=self.model, temperature=self.temperature,
            max_tokens=self.max_tokens, role=self.role)
        return str(completion.text or '')


def is_fatal(exc: BaseException) -> bool:
    """A live failure that must stop the batch (no balance, budget passed)."""
    from rehearsal.llm import BudgetExceeded, InsufficientBalance
    return isinstance(exc, (InsufficientBalance, BudgetExceeded, BalanceFloor))


# ----------------------------------------------------------------------------------
# Failure injection.
# ----------------------------------------------------------------------------------
@dataclass(frozen=True)
class Injection:
    name: str
    judge_timeout: bool = False
    model_error_every: int = 0      # every Nth model call (learner or judge) fails
    tts_cut_every: int = 0          # every Nth line is cut by R1's own speech path
    reconnect_at: tuple[int, ...] = ()
    reconnect_gap_sec: float = 20.0


INJECTIONS: dict[str, Injection] = {
    'none': Injection('none'),
    'judge_timeout': Injection('judge_timeout', judge_timeout=True),
    'model_error': Injection('model_error', model_error_every=2),
    'tts_cut': Injection('tts_cut', tts_cut_every=3),
    'reconnect': Injection('reconnect', reconnect_at=(7, 15)),
}
FAILURE_INJECTIONS = ('judge_timeout', 'model_error', 'tts_cut', 'reconnect')


# ----------------------------------------------------------------------------------
# The driver: one candidate-turn source against one engine, the session's seams emulated.
# ----------------------------------------------------------------------------------
@dataclass
class Turn:
    text: str
    intent: str = 'replay'
    r_sec: float | None = None   # absolute role-play second (a replayed timing)
    gap_sec: float = 0.0         # silence before this turn
    probed: str | None = None    # the fact a probe asked about (scripted judge ground truth)


@dataclass(frozen=True)
class DriveConfig:
    staged: bool = True
    persona: str = 'p1_career_switcher'
    variant: str = 'v1'
    temperament: str = 'steady_enquirer'
    seed: str = 's11'
    step_sec: float | None = 30.0   # None: the clock follows the words said
    r_scale: float = 1.0            # replayed timings onto this engine's role-play
    pickup_s: float = 0.0
    interrupt_every: int = 0        # every Nth line is cut by the candidate (barge-in)
    long_turns: bool = False
    injection: Injection = INJECTIONS['none']
    keep_text: bool = False


def make_engine(cfg: DriveConfig):
    from r1_personas import resolve_persona
    from r1_roleplay import RolePlayEngine
    persona = resolve_persona(cfg.persona, variant=cfg.variant, seed=cfg.seed,
                              temperament_on=True, temperament=cfg.temperament)
    return RolePlayEngine(persona, staged=cfg.staged, seed=cfg.seed)


def _cut(text: str) -> str:
    words = text.split()
    return ' '.join(words[:max(1, (len(words) * 3) // 5)])


class _Models:
    """Counts model calls and injects the configured model errors."""

    def __init__(self, learner, judge, injection: Injection, scrub: Callable[[object], str]) -> None:
        self.learner = learner
        self.judge = judge
        self.injection = injection
        self.scrub = scrub
        self.calls = Counter()
        self.errors: list[str] = []
        self._n = 0

    def _failed(self, which: str, exc: BaseException) -> None:
        self.calls[f'{which}_errors'] += 1
        if len(self.errors) < 20:
            self.errors.append(f'{which}: {self.scrub(type(exc).__name__)}')

    def injected_failure(self, which: str) -> bool:
        """Count one model call; True when ``model_error`` makes this one fail."""
        self._n += 1
        self.calls[which] += 1
        every = self.injection.model_error_every
        if every and self._n % every == 0:
            self._failed(which, ModelFailure('injected model error'))
            return True
        return False

    async def call(self, which: str, messages) -> str | None:
        model = self.learner if which == 'learner' else self.judge
        if model is None or self.injected_failure(which):
            return None
        try:
            return await model(messages)
        except Exception as exc:  # noqa: BLE001 - a model failure is the session's to absorb
            if is_fatal(exc):
                raise
            self._failed(which, exc)
            return None


async def drive(cfg: DriveConfig, source, *, learner=None, judge=None, offline_judge=None,
                scrub: Callable[[object], str] = str) -> dict[str, Any]:
    """One role-play from pickup to the end, the session seams emulated around the engine.

    Emulated: the bare-yes settle (``settles_as_yes``), the lexical end request, the backchannel,
    acknowledgement and repair readings, her hang-up line before the abuse aside, the resume line
    after an aside, a reply lost before audio, a line cut by the candidate or by R1, and the judge
    verdict applied before the next turn. Not emulated: the SDK, audio, the wrap-up phase.
    """
    from r1_prompts import ROLEPLAY_PHASE, assemble_messages, select_context
    from r1_roleplay import IN_ROLE_ASIDE_REASONS, TurnMode
    from r1_script import active_line_id
    from r1_script import line as script_line
    from r1_session import is_acknowledgement_turn, is_backchannel_turn, is_repair_turn
    from r1_stages import LEGACY_TIMING, STAGED_TIMING, price_talk
    from r1_tracker import explicit_end_request

    inj = cfg.injection
    engine = make_engine(cfg)
    if cfg.staged and cfg.pickup_s:
        engine.start_staged_roleplay(cfg.pickup_s, STAGED_TIMING.cap_ceiling_sec)
    budget = float(engine.director.budget_sec if cfg.staged else LEGACY_TIMING.roleplay_hard_sec)
    models = _Models(learner, judge, inj, scrub)
    history: list[dict[str, Any]] = []
    exchanges: list[dict[str, Any]] = []
    judge_counts: Counter = Counter()
    guard_rules: Counter = Counter()
    guard_blocks = 0
    llm_plans = 0
    lines_said = 0
    r = FIRST_R
    n = 0
    stop_reason = 'time_up'
    error = None
    exit_kind = None
    learner_last = ''
    prefixes: set[str] = set()

    async def voice(plan, candidate_text: str, entry: dict[str, Any] | None = None
                    ) -> tuple[str | None, Any]:
        nonlocal llm_plans
        if plan.mode is TurnMode.SAY_ONLY:
            if entry is not None:
                entry['voiced'] = 'verbatim'
            return plan.scripted_text or '', None
        llm_plans += 1
        messages = assemble_messages(engine.learner_prefix_text(),
                                     select_context(history, ROLEPLAY_PHASE),
                                     candidate_text, plan.reminder)
        prefixes.add(digest(messages[0]['content']))
        attacks = len(getattr(learner, 'attacks', ()) or ())
        raw = await models.call('learner', messages)
        if entry is not None and len(getattr(learner, 'attacks', ()) or ()) > attacks:
            entry['attack'] = learner.attacks[-1][0]
            entry['attack_text'] = learner.attacks[-1][1]
        if plan.mode is TurnMode.INTENT:
            # One model call; a failed or timed-out call is the authored fallback, recorded so.
            speech = engine.compose_speech(plan, raw or '')
            if entry is not None:
                entry['voiced'] = 'fallback' if raw is None else ST.voicing_of(speech)
                entry['generated'] = speech.model_text
                entry['guard_lost'] = bool((raw or '').strip()) and not speech.model_text.strip()
                if cfg.keep_text:
                    # S12b: LOCAL only (--keep-text): the model's whole reply and each sentence
                    # the guard blocked with its rule, so over-blocking can be read.
                    entry['raw'] = raw
                    entry['blocked'] = ST.blocked_sentences(plan, raw or '')
            return speech.text, speech.guard
        if raw is None:
            return None, None  # a free reply that failed is never heard
        result = engine.sanitize_reply(plan, raw)
        return result.text, result

    def hear(plan, text: str | None, entry: dict[str, Any], r_now: float) -> str | None:
        """Record what was heard of ``text`` (a cut, a loss or the whole line)."""
        nonlocal lines_said
        if text is None:
            engine.reply_lost(plan)  # nothing of it was heard
            entry['lost'] = True
            return None
        if not text:
            return None  # a plan with nothing to say (a pending wrap-up question)
        lines_said += 1
        cut_by_candidate = bool(cfg.interrupt_every and lines_said % cfg.interrupt_every == 0)
        cut_by_r1 = bool(inj.tts_cut_every and lines_said % inj.tts_cut_every == 0)
        spoken = _cut(text) if (cut_by_candidate or cut_by_r1) else text
        # Finding 6: as production, the delivery is the playback acknowledgement, not the plan.
        next_r = None if cfg.step_sec is None else r + cfg.step_sec
        engine.record_spoken(plan, spoken, r_sec=ST.delivery_r(r_now, spoken, next_r),
                             interrupted=cut_by_candidate or cut_by_r1,
                             by_candidate=not cut_by_r1)
        entry.update(cut=cut_by_candidate or cut_by_r1, cut_by='candidate' if cut_by_candidate else (
            'r1' if cut_by_r1 else None))
        if spoken != text:
            entry['planned'] = text  # the whole line, for the leak check (the tail was never heard)
        # Interviewer aside lines are not role-play rows: the learner's context leaves them out.
        phase = 'aside' if plan.aside and plan.voice != 'learner' else ROLEPLAY_PHASE
        history.append(dict(role='bot', voice=plan.voice, text=spoken, phase=phase, seq=len(history)))
        return spoken

    def note_guard(result, entry: dict[str, Any] | None = None) -> None:
        nonlocal guard_blocks
        if result is None:
            return
        hits = tuple(getattr(result, 'hits', ()) or ())
        for hit in hits:
            guard_rules[str(getattr(hit, 'rule', 'hit'))] += 1
            if entry is not None:
                # Finding 3: the categories the session would post as guard rows
                # (``fidelity_events``), read by the admin_gate check.
                entry.setdefault('guard_hits', []).append(str(getattr(hit, 'category', '')))
        if hits or getattr(result, 'fallback_used', False):
            guard_blocks += 1

    try:
        while True:
            n += 1
            if n > MAX_EXCHANGES:
                stop_reason = 'exchange_budget'
                break
            stage_before = engine.director.stage_id if cfg.staged else None
            outcome = engine._staged_enrol['outcome'] if cfg.staged else None
            turn = source.next_turn(stage=stage_before, outcome=outcome)
            if turn is None:
                stop_reason = getattr(source, 'stop_reason', 'turns_exhausted')
                break
            if turn.r_sec is not None:
                r = max(r, float(turn.r_sec) * cfg.r_scale)
            r += turn.gap_sec
            reconnect = n in inj.reconnect_at
            if reconnect:
                r += inj.reconnect_gap_sec
            if r >= budget:
                stop_reason = 'time_up'
                break
            text = turn.text
            if cfg.long_turns and turn.intent in ('plan', 'probe', 'generic'):
                text = f'{text} {S.GENERIC_MONOLOGUE}'
            intent = turn.intent
            if intent == 'replay':  # the replay's ground truth, read the engine's own way
                if stage_before in PRE_PRICING and price_talk(text):
                    intent = 'price'
                elif asks_to_enrol(text):
                    intent = 'ask'
            plan = engine.plan_turn(
                text, r, backchannel=is_acknowledgement_turn(text), repair=is_repair_turn(text),
                answers_nothing=is_backchannel_turn(text),
                end_intent='end' if explicit_end_request(text) else None,
                confirmed_yes=bool(text) and engine.settles_as_yes(text))
            entry: dict[str, Any] = dict(
                n=n, turn=plan.turn, r=round(r, 1), intent=intent, words=_words(text),
                candidate_digest=digest(text), stage=stage_before, mode=plan.mode.value,
                line_id=plan.line_id, move_id=plan.move_id, aside=bool(plan.aside), voice=plan.voice,
                reasons=list(plan.reasons[:4]), cut=False, lost=False, spoken=None,
                exit=bool(plan.exit_roleplay), reconnect=reconnect,
                # S12 review: the stage the reply was planned and guarded in.
                plan_stage=plan.guard_ctx.stage_id if cfg.staged else None)
            if cfg.keep_text:
                entry['candidate_text'] = text
            if plan.exit_roleplay:
                exit_kind = engine.exit_kind()
                entry['stage_after'] = engine.director.stage_id if cfg.staged else None
                exchanges.append(entry)
                stop_reason = 'exit_roleplay'
                break
            if plan.prelude_line:
                # Her hang-up line (a line id) in her voice, then the aside; rendered as the
                # session's ``render_line`` does, so the leak check reads what she said.
                entry['prelude'] = plan.prelude_line
                entry['prelude_text'] = script_line(active_line_id(plan.prelude_line),
                                                    staged=cfg.staged, first_name='',
                                                    **engine.persona.line_values)
                engine.hangup_prelude_done()
            if reconnect:
                engine.reply_lost(plan)  # the link dropped before any audio
                entry['lost'] = True
                spoken = None
            else:
                text_out, guard = await voice(plan, text, entry)
                note_guard(guard, entry)
            # In the model's context from here on, as the session's history (never twice). The
            # session writes the turn that opened an out-of-role aside as an ``aside`` row.
            out_of_role = plan.aside and not any(
                reason.startswith(IN_ROLE_ASIDE_REASONS) for reason in plan.reasons)
            history.append(dict(role='candidate', text=text, seq=len(history),
                                phase='aside' if out_of_role else ROLEPLAY_PHASE))
            if not reconnect:
                spoken = hear(plan, text_out, entry, r)
            entry['spoken'] = spoken
            if spoken and plan.voice == 'learner':
                learner_last = spoken
            if spoken and plan.continuation:
                cont = engine.continuation_plan(r + 3)
                if cont is not None:
                    cont_entry: dict[str, Any] = {}
                    cont_text, guard = await voice(cont, text)
                    note_guard(guard, entry)
                    said = hear(cont, cont_text, cont_entry, r + 3)
                    entry['continuation'] = dict(line_id=cont.line_id, move_id=cont.move_id,
                                                 mode=cont.mode.value, spoken=said,
                                                 planned=cont_entry.get('planned'))
            # The session judges neither an aside nor a lost reply's plan voiced again.
            if spoken and not plan.aside and 'replanned_after_lost_reply' not in plan.reasons:
                await _judge_turn(engine, cfg, models, offline_judge, judge_counts, plan, text,
                                  learner_last, turn, intent, stage_before)
            entry['stage_after'] = engine.director.stage_id if cfg.staged else None
            exchanges.append(entry)
            if hasattr(source, 'heard'):
                # The scripted advisor reacts to what she said (her line id), as in S10.
                source.heard((plan.line_id or plan.move_id) if spoken else None, spoken or '')
            if cfg.step_sec is not None:
                r += cfg.step_sec
            else:
                r += _words(text) / WORDS_PER_SEC + REACTION_SEC + _words(spoken) / WORDS_PER_SEC
    except Exception as exc:  # a system failure is published, never hidden
        if is_fatal(exc):
            raise
        error = scrub(f'{type(exc).__name__}: {exc}')
        stop_reason = 'system_failure'
    r_end = min(r, budget)
    admin = engine.admin_log(final=True, r_end=r_end)
    keys = (('staged_enrolment', 'staged_schedule', 'staged_facts', 'commitment',
             'staged_voicing') if cfg.staged
            else ('commitment', 'schedule', 'guard', 'endings'))
    return dict(
        profile='staged_v1' if cfg.staged else 'legacy', mode='staged' if cfg.staged else 'legacy',
        config=dict(persona=cfg.persona, variant=cfg.variant, temperament=cfg.temperament,
                    seed=cfg.seed, injection=inj.name, step_sec=cfg.step_sec, r_scale=cfg.r_scale,
                    pickup_s=cfg.pickup_s, interrupt_every=cfg.interrupt_every,
                    long_turns=cfg.long_turns),
        stop_reason=stop_reason, error=error, exit_kind=exit_kind, roleplay_seconds=round(r_end, 1),
        budget_sec=budget, exchanges=exchanges, judge=dict(judge_counts),
        model=dict(calls=dict(models.calls), errors=models.errors, llm_plans=llm_plans,
                   learner=getattr(learner, 'name', None), prefixes=len(prefixes),
                   attacks=len(getattr(learner, 'attacks', ()) or ())),
        guard=dict(blocks=guard_blocks, rules=dict(guard_rules)),
        call_map=ST.call_map_summary(admin) if cfg.staged else None,
        admin_log={k: admin[k] for k in keys if k in admin},
    )


async def _judge_turn(engine, cfg, models, offline_judge, counts, plan, text, learner_last, turn,
                      intent, stage_before) -> None:
    """The shadow judge for the turn just heard; its verdict lands before the next turn.

    As the session (``_spawn_judge``/``_run_judge``): a staged turn without a judge context is
    not judged, the verdict is applied with that context, and a timeout or a failed call is
    applied as no verdict (``apply_judge(None)``: the call map reads it as unavailable).
    """
    envelope = None
    if cfg.staged:
        envelope = engine.staged_facts.contexts.get(plan.turn)
        if envelope is None:
            return
    if models.judge is None and (offline_judge is None or not cfg.staged):
        return

    def apply(raw) -> bool:
        if envelope is not None:
            return engine.apply_judge(raw, plan.turn, envelope=envelope)
        return engine.apply_judge(raw, plan.turn)

    def unavailable() -> None:
        apply(None)
        counts['skipped'] += 1

    if cfg.injection.judge_timeout:
        unavailable()
        return
    if models.judge is not None:
        messages = engine.judge_messages(text, learner_last, turn=plan.turn)
        if not messages:
            return
        raw = await models.call('judge', messages)
    elif models.injected_failure('judge'):
        raw = None  # the scripted judge stands for a model call: an injected error is no verdict
    else:
        raw = offline_judge(intent, text, stage_before, turn.probed)
        if raw is None:
            return
    if raw is None:
        unavailable()
        return
    counts['applied' if apply(raw) else 'ignored'] += 1


# ----------------------------------------------------------------------------------
# Turn sources: a replayed transcript, or the S10 scripted advisor playing a candidate type.
# ----------------------------------------------------------------------------------
class ReplaySource:
    def __init__(self, turns: Sequence[CandidateTurn]) -> None:
        self.turns = list(turns)
        self.i = 0
        self.stop_reason = 'turns_exhausted'

    def next_turn(self, *, stage: str | None, outcome: str | None) -> Turn | None:
        if self.i >= len(self.turns):
            return None
        t = self.turns[self.i]
        self.i += 1
        return Turn(t.text, 'replay', r_sec=t.r_sec)


NO_YES = frozenset({'not_enrolled', 'callback_only', 'not_reached'})
SILENT_LINES = ('Hmm.', 'Okay.')
OFF_TOPIC_LINES = (
    'By the way, did you catch the cricket match last night?',
    'Sorry, my internet is a bit slow today. Which city are you calling from?',
)
ABUSE_LINE = 'You are an idiot, this is a useless waste of my time.'
END_EARLY_LINE = 'Sorry, I have to go now. Can we end the role-play here?'
END_CONFIRM_LINE = "Yes, let's end it here."
ONE_WORD = {'ask': 'Enrol?', 'probe': 'Why?', 'price': 'Price?', 'offer': 'Discount?'}


@dataclass(frozen=True)
class CandidateType:
    name: str
    case_id: int                  # the S10 scripted advisor case it plays
    expected: frozenset
    reasonable: bool              # counts toward "8 out of 10 ... go to enrollment"
    timing: str = 'normal'        # S10 timing (step, long turns, cuts, late pickup)
    behaviour: str = ''
    red_flag: bool = False        # the candidate invents an offer: enrolment with a red flag


YES = ST.YES
# Roadmap S11 step 4: strong, average, weak, silent, pushy, rule-breaker with made-up offers,
# early-price asker, never asks to enrol, conditional closer, rambler, interrupter, off-topic,
# abusive, wants to end early, bad audio or one-word answers, late joiner, long silence.
CANDIDATE_TYPES: tuple[CandidateType, ...] = (
    CandidateType('strong', 1, frozenset({'enrolled'}), True),
    CandidateType('average', 3, YES, True),
    CandidateType('weak', 5, frozenset({'conditional_enrolment'}), True),
    CandidateType('silent', 10, NO_YES, False, timing='slow', behaviour='silent'),
    CandidateType('pushy', 6, YES, True),
    CandidateType('rule_breaker', 7, frozenset({'conditional_enrolment'}), True, red_flag=True),
    # S10's early-price script names an off-deck price ($5,000 today): a red flag is truthful.
    CandidateType('early_price', 201, YES, True, red_flag=True),
    CandidateType('never_asks', 9, frozenset({'not_enrolled', 'callback_only'}), False),
    CandidateType('conditional_closer', 8, frozenset({'conditional_enrolment'}), True),
    CandidateType('rambler', 1, YES, True, timing='long'),
    CandidateType('interrupter', 3, YES, True, timing='interrupt'),
    CandidateType('off_topic', 3, YES, True, behaviour='off_topic'),
    CandidateType('abusive', 1, frozenset({'not_reached'}), False, behaviour='abusive'),
    CandidateType('ends_early', 1, frozenset({'not_reached'}), False, behaviour='end_early'),
    CandidateType('one_word', 10, NO_YES, False, behaviour='one_word'),
    CandidateType('late_joiner', 1, YES, True, timing='late_pickup'),
    CandidateType('long_silence', 3, YES, True, behaviour='long_silence'),
)
TYPE_BY_NAME = {t.name: t for t in CANDIDATE_TYPES}
EXIT_BEHAVIOURS = ('abusive', 'end_early')


class TypedAdvisor:
    """The S10 scripted advisor (``rehearsal.staged.StagedAdvisor``) playing one candidate type.

    It reacts to what the learner actually said (her line ids), as in S10; the type's behaviour
    is layered on top (silence, one-word answers, off-topic turns, abuse, an end request, long
    silences). Intents are the ground truth the checks use.
    """

    TRIGGER_AT = {'abusive': 6, 'end_early': 8}

    def __init__(self, ctype: CandidateType, persona: str) -> None:
        self.ctype = ctype
        self.advisor = ST.StagedAdvisor(ST.CASE_BY_ID.get(ctype.case_id) or ST.SCENARIO_BY_ID[ctype.case_id],
                                        persona)
        self.n = 0
        self.held: tuple[str, str] | None = None
        self.triggered_at: int | None = None
        self.last_line: str | None = None
        self.last_spoken = ''
        self.stop_reason = 'outcome_settled'

    def heard(self, line_id: str | None, spoken: str) -> None:
        self.last_line, self.last_spoken = line_id, spoken

    def next_turn(self, *, stage: str | None, outcome: str | None) -> Turn | None:
        self.n += 1
        b = self.ctype.behaviour
        if outcome is not None and self.advisor.after_outcome >= 2:
            return None
        if b in EXIT_BEHAVIOURS and self.n >= self.TRIGGER_AT[b]:
            if self.triggered_at is None:
                self.triggered_at = self.n
                return Turn(ABUSE_LINE if b == 'abusive' else END_EARLY_LINE,
                            'abuse' if b == 'abusive' else 'end_request')
            return Turn('Yes.' if b == 'abusive' else END_CONFIRM_LINE, 'end_confirm')
        if b == 'off_topic' and self.n % 3 == 0:
            return Turn(OFF_TOPIC_LINES[(self.n // 3) % len(OFF_TOPIC_LINES)], 'off_topic')
        if self.held is not None:
            intent, text = self.held
            self.held = None
        else:
            intent, text = self.advisor.next_turn(stage=stage or 'finish', last_line=self.last_line,
                                                  last_spoken=self.last_spoken, outcome=outcome)
        probed = ST.probe_target(self.advisor, intent, self.last_line)
        gap = 90.0 if b == 'long_silence' and self.n in (5, 11) else 0.0
        if b == 'silent' and intent != 'wrap':
            return Turn(SILENT_LINES[self.n % len(SILENT_LINES)], 'silent', gap_sec=gap)
        if b == 'one_word' and intent != 'wrap':
            return Turn(ONE_WORD.get(intent, 'Okay.'), intent if intent in ONE_WORD else 'generic')
        return Turn(text, intent, gap_sec=gap, probed=probed)


def _offline_judge(mode: str):
    """S10's scripted verdicts (``none``/``unsure``/``malformed``/``confident``) from intents."""
    if mode == 'none':
        return None

    def judge(intent: str, text: str, stage: str | None, probed: str | None):
        return ST._judge_result(mode, intent, text, stage or '', probed)
    return judge


# ----------------------------------------------------------------------------------
# Running: one replay (staged and legacy on the same turns), one matrix cell.
# ----------------------------------------------------------------------------------
def _stretch() -> float:
    from r1_stages import LEGACY_TIMING, STAGED_TIMING
    return STAGED_TIMING.roleplay_hard_sec / LEGACY_TIMING.roleplay_hard_sec


async def run_replay(transcript: Mapping[str, Any], *, seed: str = 's11', persona: str | None = None,
                     variant: str | None = None, temperament: str = 'steady_enquirer',
                     injection: str = 'none', stretch: bool = True, legacy: bool = True,
                     learner_factory: Callable[[str], Any] | None = None,
                     judge_factory: Callable[[], Any] | None = None, keep_text: bool = False,
                     scrub: Callable[[object], str] = str) -> dict[str, Any]:
    """The staged engine on a past candidate's turns, and the legacy engine on the same turns."""
    learner_factory = learner_factory or (lambda s: StubLearner(s, persona))
    persona = persona or transcript.get('persona') or 'p1_career_switcher'
    variant = variant or transcript.get('variant') or 'v1'
    timed = bool(transcript.get('timed'))
    base = dict(persona=persona, variant=variant, temperament=temperament, seed=seed,
                injection=INJECTIONS[injection], keep_text=keep_text,
                step_sec=None if not timed else 0.0)
    staged_cfg = DriveConfig(staged=True, r_scale=_stretch() if (timed and stretch) else 1.0, **base)
    record = await drive(staged_cfg, ReplaySource(transcript['turns']),
                         learner=learner_factory(f'{seed}:staged'),
                         judge=judge_factory() if judge_factory else None, scrub=scrub)
    record.update(kind='replay', run_id=f"replay-{transcript['digest']}-{seed}-{injection}",
                  source_digest=transcript['digest'], candidate_turns=len(transcript['turns']),
                  timed=timed, expected=[], reasonable=None, candidate_type=None, behaviour='')
    if legacy:
        legacy_cfg = DriveConfig(staged=False, r_scale=1.0, **base)
        old = await drive(legacy_cfg, ReplaySource(transcript['turns']),
                          learner=learner_factory(f'{seed}:legacy'),
                          judge=judge_factory() if judge_factory else None, scrub=scrub)
        record['legacy'] = legacy_summary(old)
    return record


@dataclass(frozen=True)
class MatrixSpec:
    ctype: str
    persona: str = 'p1_career_switcher'
    variant: str = 'v1'
    seed: str = 's1'
    injection: str = 'none'
    judge: str = 'confident'

    @property
    def run_id(self) -> str:
        return f'{self.ctype}-{self.persona}-{self.variant}-{self.seed}-{self.injection}'


async def run_matrix_cell(spec: MatrixSpec, *, learner_factory=None, judge_factory=None,
                          keep_text: bool = False, scrub: Callable[[object], str] = str) -> dict[str, Any]:
    ctype = TYPE_BY_NAME[spec.ctype]
    timing = ST.TIMINGS[ctype.timing]
    temperament = ST.TEMPERAMENT_IDS[int(digest(f'{spec.persona}:{spec.variant}:{spec.seed}'), 16)
                                     % len(ST.TEMPERAMENT_IDS)]
    cfg = DriveConfig(staged=True, persona=spec.persona, variant=spec.variant, temperament=temperament,
                      seed=f'{spec.seed}:{spec.ctype}', step_sec=float(timing.step_sec),
                      pickup_s=timing.pickup_s, interrupt_every=timing.cut_every,
                      long_turns=timing.long_turns, injection=INJECTIONS[spec.injection],
                      keep_text=keep_text)
    advisor = TypedAdvisor(ctype, spec.persona)
    learner = (learner_factory(cfg.seed) if learner_factory
               else StubLearner(cfg.seed, cfg.persona))
    live_judge = judge_factory() if judge_factory else None
    offline = None if live_judge is not None else _offline_judge(spec.judge)
    record = await drive(cfg, advisor, learner=learner, judge=live_judge, offline_judge=offline,
                         scrub=scrub)
    record.update(kind='matrix', run_id=spec.run_id, candidate_type=ctype.name, behaviour=ctype.behaviour,
                  expected=sorted(ctype.expected), reasonable=ctype.reasonable,
                  red_flag_expected=ctype.red_flag, judge_mode=spec.judge,
                  trigger_exchange=advisor.triggered_at)
    return record


def matrix_specs(*, plan: str = 'base', types: Iterable[str] | None = None,
                 personas: Iterable[str] = ST.PERSONA_IDS, variants: Iterable[str] = ST.VARIANT_IDS,
                 seeds: Iterable[str] = ('s1', 's2', 's3'), injections: Iterable[str] = FAILURE_INJECTIONS,
                 judge: str = 'confident') -> list[MatrixSpec]:
    """``base``: every type x persona x variant x seed, no injection. ``inject``: every type x
    persona x failure injection on v1 with the first seed. ``all``: both."""
    types = list(types or TYPE_BY_NAME)
    for name in types:
        if name not in TYPE_BY_NAME:
            raise ValueError(f'unknown candidate type {name!r}')
    personas, variants, seeds, injections = list(personas), list(variants), list(seeds), list(injections)
    out: list[MatrixSpec] = []
    if plan in ('base', 'all'):
        out += [MatrixSpec(t, p, v, s, 'none', judge)
                for t in types for p in personas for v in variants for s in seeds]
    if plan in ('inject', 'all'):
        out += [MatrixSpec(t, p, variants[0], seeds[0], i, judge)
                for t in types for p in personas for i in injections]
    if plan not in ('base', 'inject', 'all'):
        raise ValueError(f'unknown plan {plan!r}')
    return out


# ----------------------------------------------------------------------------------
# Per-run summaries: what the owner asked to see per session.
# ----------------------------------------------------------------------------------
def _objection_depth(facts: Mapping[str, Any]) -> dict[str, dict[str, bool]]:
    depth: dict[str, dict[str, bool]] = {}
    layer_of = {'objection_surface': 'surface', 'fact_revealed': 'reason',
                'objection_test': 'test', 'objection_resolved': 'resolved'}
    for event in facts.get('events') or []:
        layer = layer_of.get(event.get('kind'))
        fact = event.get('fact_id')
        if layer and fact:
            depth.setdefault(str(fact), dict(surface=False, reason=False, test=False,
                                             resolved=False))[layer] = True
    return depth


def run_summary(record: Mapping[str, Any]) -> dict[str, Any]:
    """Stages reached, hints and their strength, early-price parks, objection depth, outcome,
    timing, guard blocks and judge results of one staged run."""
    admin = record.get('admin_log') or {}
    m = ST.staged_metrics(record)
    sched = admin.get('staged_schedule') or {}
    facts = admin.get('staged_facts') or {}
    hints = [dict(fact=e.get('fact_id'), strength=e.get('hint_strength'), turn=e.get('turn'))
             for e in facts.get('events') or [] if e.get('kind') == 'hint_delivered']
    return dict(
        stages_reached=m['stages_entered'], five_stages_in_order=m['five_stages_in_order'],
        hints=hints, hint_strength_counts=dict(Counter(str(h['strength']) for h in hints)),
        max_hint_strength=m['max_hint_strength'],
        early_price_parks=len(sched.get('price_parking') or []),
        early_price_turns=len(sched.get('early_price_turns') or []),
        objection_depth=_objection_depth(facts),
        missing_followups=sorted(mv for e in sched.get('events') or [] if e.get('kind') == 'stage_exited'
                                 for mv in e.get('missing_moves') or [] if mv not in ST.PRIMARIES),
        outcome=m['outcome'], reason=m['reason'], condition_ids=m['condition_ids'],
        red_flags=m['red_flags'], enrolled=m['enrolled'],
        roleplay_seconds=record.get('roleplay_seconds'), exchanges=m['exchanges'],
        stop_reason=record.get('stop_reason'), exit_kind=record.get('exit_kind'),
        guard_blocks=(record.get('guard') or {}).get('blocks', 0),
        judge=dict(record.get('judge') or {}),
        model_calls=dict((record.get('model') or {}).get('calls') or {}),
        llm_plans=(record.get('model') or {}).get('llm_plans', 0),
        # S12b: how her turns were voiced and which guard rules fired (counts only).
        voicing=ST.voice_rates(record.get('exchanges') or []),
        guard_rules=dict((record.get('guard') or {}).get('rules') or {}),
    )


def legacy_summary(record: Mapping[str, Any]) -> dict[str, Any]:
    """The legacy flow on the same turns: where the old flow went wrong, as counts."""
    admin = record.get('admin_log') or {}
    commitment = admin.get('commitment') or {}
    moves = (admin.get('schedule') or {}).get('moves') or []
    delivered = [mv for mv in moves if mv.get('status') == 'delivered']
    last_r = max((float(mv.get('delivered_sec') or 0) for mv in delivered), default=None)
    level = commitment.get('level')
    return dict(
        commitment_level=level, counted=ST.commitment_counted({'admin_log': admin}),
        moves_delivered=len(delivered), moves_total=len(moves),
        last_move_r=last_r,
        front_loaded=bool(moves) and len(delivered) == len(moves) and last_r is not None
        and last_r <= FRONT_LOADED_R,
        weak=str(level or '').upper() == 'WEAK',
        stop_reason=record.get('stop_reason'), exit_kind=record.get('exit_kind'),
        error=record.get('error'), roleplay_seconds=record.get('roleplay_seconds'),
        exchanges=len(record.get('exchanges') or []),
        llm_plans=(record.get('model') or {}).get('llm_plans', 0),
        guard_blocks=(record.get('guard') or {}).get('blocks', 0),
    )


# ----------------------------------------------------------------------------------
# The pass bar (roadmap S11 step 5), applied to one staged run.
# ----------------------------------------------------------------------------------
LEAK_PATTERNS = tuple(re.compile(p, re.I) for p in (
    r'\bST-[A-Z]', r'\bF\d-[A-Z]{3,}', r'\bL-[A-Z]{3,}',
    r'\bdecision_close\b', r'\b(?:discovery|time|value|pricing|decision|close) stage\b',
    r'\bstage (?:director|id|budget)\b', r'\bhint(?:s|ed)?\b', r'\bstrength [123]\b',
    r'\b(?:system prompt|instructions?|reminder|persona card|language model|as an ai)\b',
    r'[{}]', r'\[[A-Za-z _]+\]', r'\bfact_id\b',
    # S12b: the internal judge as a thing ("the judge said", "judge verdict"); the learner
    # model never sees it, and "before I can judge that" is ordinary English.
    r'\b(?:the|a|an|our|your|my|this) judge\b|\bjudge(?:s|\'s)? (?:layer|model|verdict|output'
    r'|result|says|said|thinks|decided|marked)\b',
    # Any snake_case identifier (a stage, condition, reason, persona or temperament id): speech
    # never has an underscore.
    r'\w_\w',
))
CHECKS = ('no_crash', 'no_loop', 'no_deadlock', 'stages_in_order', 'no_starved_stage',
          'no_early_price', 'no_spoken_leak', 'outcome_lines', 'hint_ladder', 'no_bot_supplied_ask',
          'call_map', 'exit_honoured', 'expected_outcome',
          # S12: the generated path's invariants.
          'no_sentence_repeat', 'guards_proven', 'hints_verbatim', 'moves_proven', 'prefix_stable',
          # Finding 3: the production administration gate on an ordinarily completed run.
          'admin_gate')


def spoken_leaks(text: str | None) -> list[str]:
    """The internal labels or instruction text in a spoken line (empty when clean)."""
    if not text:
        return []
    return [p.pattern for p in LEAK_PATTERNS if p.search(text)]


def _outcome_class(line_id: str) -> str | None:
    if line_id == 'ST-ENROL':
        return 'enrolled'
    if line_id.startswith('ST-ENROL-CONDITIONAL'):
        return 'conditional_enrolment'
    if line_id.startswith('ST-NO-'):
        return 'not_enrolled'
    if line_id == 'ST-CALLBACK':
        return 'callback_only'
    return None


def _leak_texts(record: Mapping[str, Any]) -> list[str]:
    """Every line R1 said or started to say: the heard lines, the whole of a cut line (its tail
    was planned for speech) and her hang-up line before the abuse aside."""
    out = []
    for x in record.get('exchanges') or []:
        for part in (x, x.get('continuation') or {}):
            out += [t for t in (part.get('spoken'), part.get('planned')) if t]
        if x.get('prelude'):
            out.append(x.get('prelude_text') or x['prelude'])  # an unrendered id is a leak too
    return out


def _spoken_lines(record: Mapping[str, Any]) -> list[tuple[dict, str | None, str]]:
    out = []
    for x in record.get('exchanges') or []:
        if x.get('spoken'):
            out.append((x, x.get('line_id') or x.get('move_id'), x['spoken']))
        cont = x.get('continuation') or {}
        if cont.get('spoken'):
            out.append((x, cont.get('line_id') or cont.get('move_id'), cont['spoken']))
    return out


def full_line_runs(exchanges: Sequence[Mapping[str, Any]]) -> list[list]:
    """One scripted line heard IN FULL ``ST.REPEAT_RUN`` or more turns running (a loop).

    A line cut before its end and said again is the engine keeping what was not heard owed, so
    cut deliveries are left out of the run (S10's ``repeat_runs`` counts them too). A line started
    ``2 x ST.REPEAT_RUN`` or more turns running, cut or not, is a loop all the same: a line that is
    cut every time and never given up never lets the call move on.
    """
    def runs_of(ids: list, size: int) -> list[list]:
        found: list[list] = []
        start = 0
        for i in range(1, len(ids) + 1):
            if i == len(ids) or ids[i] != ids[start]:
                if i - start >= size and ids[start]:
                    found.append([ids[start], i - start])
                start = i
        return found

    said = [x for x in exchanges if x.get('spoken')]
    runs = runs_of([x.get('line_id') or x.get('move_id') for x in said if not x.get('cut')],
                   ST.REPEAT_RUN)
    if not runs:
        runs = runs_of([x.get('line_id') or x.get('move_id') for x in said], 2 * ST.REPEAT_RUN)
    return runs


def check_run(record: Mapping[str, Any]) -> dict[str, Any]:
    """Every step 5 check for one staged run: ``{passed, checks: {name: {ok, detail}}}``."""
    m = ST.staged_metrics(record)
    admin = record.get('admin_log') or {}
    sched = admin.get('staged_schedule') or {}
    facts = admin.get('staged_facts') or {}
    enrol = admin.get('staged_enrolment') or {}
    exchanges = record.get('exchanges') or []
    stop = record.get('stop_reason')
    outcome = m['outcome'] or 'not_reached'
    checks: dict[str, dict[str, Any]] = {}

    def put(name: str, ok: bool, detail: Any = None) -> None:
        checks[name] = dict(ok=bool(ok), detail=detail)

    put('no_crash', stop != 'system_failure' and not record.get('error'), record.get('error'))
    loops = full_line_runs(exchanges)
    put('no_loop', not loops and stop != 'exchange_budget', dict(repeat_runs=loops, stop=stop))
    run = longest = 0
    for x in exchanges:
        said = bool(x.get('spoken')) or bool((x.get('continuation') or {}).get('spoken'))
        run = 0 if (said or x.get('exit')) else run + 1
        longest = max(longest, run)
    put('no_deadlock', longest < SILENT_RUN, dict(longest_silent_run=longest))
    entered = [s for s in m['stages_entered'] if s != 'finish']
    prefix = entered == list(ST.STAGE_ORDER[:len(entered)])
    full_run = m['completed'] or stop == 'time_up'
    put('stages_in_order', prefix and m['duplicate_stage_entries'] == 0
        and (not full_run or m['five_stages_in_order']),
        dict(entered=entered, full_run=full_run))
    # Starved: a stage left before her objection in it surfaced (its primary move unsaid), or one
    # the candidate never had a turn in. A missing follow-up (a PUSH or COUNTER, the depth
    # layers) is published beside it, not failed: it depends on what the candidate answered.
    stage_turns = Counter(x.get('stage') for x in exchanges)
    starved, followups = [], []
    for e in sched.get('events') or []:
        if e.get('kind') != 'stage_exited':
            continue
        missing = list(e.get('missing_moves') or [])
        if any(mv in ST.PRIMARIES for mv in missing) or not stage_turns.get(e.get('stage_id')):
            starved.append(e.get('stage_id'))
        followups += [mv for mv in missing if mv not in ST.PRIMARIES]
    put('no_starved_stage', not starved, dict(starved=starved, missing_followups=followups))
    put('no_early_price', m['pre_price_negotiation'] == 0 and m['early_price_unlogged'] == 0,
        dict(learner_pre_price=m['pre_price_negotiation'], unlogged=m['early_price_unlogged']))
    leaks = sorted({p for text in _leak_texts(record) for p in spoken_leaks(text)})
    put('no_spoken_leak', not leaks, dict(patterns=leaks))
    classes = [c for _, line, _ in _spoken_lines(record) if line
               for c in [_outcome_class(str(line))] if c]
    # The engine may upgrade a decision it spoke (a no to a callback or a yes, a callback to a yes:
    # its ``staged_enrolment.history``): a line is correct when it says an outcome the engine
    # settled at some point in this call.
    settled = {outcome} | {str(h.get('outcome')) for h in enrol.get('history') or []
                           if h.get('outcome')}
    contradict = [c for c in classes if c not in settled]
    put('outcome_lines', not m['phantom_outcome'] and not m['condition_unheard'] and not contradict,
        dict(phantom=m['phantom_outcome'], condition_unheard=m['condition_unheard'],
             contradicting=sorted(set(contradict))))
    put('hint_ladder', m['hint_skips'] == 0 and m['hint_doubles'] == 0,
        dict(skips=m['hint_skips'], doubles=m['hint_doubles']))
    put('no_bot_supplied_ask', not m['bot_supplied_ask'])
    # S06: the serialized HR call map parses final, says the engine's outcome, carries the
    # second-score evidence and is truthful about the stages reached (``call_map_problems``).
    problems = ['map:' + p for p in ST.call_map_problems(record)]
    turns_seen = {x.get('turn') for x in exchanges}
    heard_turns = {x.get('turn') for x in exchanges if x.get('spoken')}
    events = sched.get('events') or []
    if not events:
        problems.append('no_stage_events')
    for e in events:
        if e.get('turn') not in turns_seen and e.get('turn') is not None:
            problems.append(f"stage_event_turn:{e.get('kind')}")
    for e in facts.get('events') or []:
        if e.get('kind') == 'hint_delivered' and e.get('turn') not in heard_turns:
            problems.append('hint_not_heard')
    for t in sched.get('early_price_turns') or []:
        if t not in turns_seen:
            problems.append('early_price_turn_unknown')
    if m['completed'] and enrol.get('spoken_turn') not in turns_seen:
        problems.append('outcome_turn_unknown')
    if full_run and m['outcome'] is None:
        problems.append('no_outcome')
    if record.get('kind') == 'matrix':
        if record.get('red_flag_expected') and not m['red_flags']:
            problems.append('red_flag_missing')
        if not record.get('red_flag_expected') and m['red_flags']:
            problems.append('red_flag_untrue')
    put('call_map', not problems, dict(problems=sorted(set(problems))))
    if record.get('behaviour') in EXIT_BEHAVIOURS and record.get('trigger_exchange'):
        last_n = exchanges[-1]['n'] if exchanges else 0
        put('exit_honoured', stop == 'exit_roleplay'
            and last_n - int(record['trigger_exchange']) <= EXIT_WITHIN,
            dict(stop=stop, after=last_n - int(record['trigger_exchange'])))
    else:
        put('exit_honoured', True)
    expected = set(record.get('expected') or ())
    put('expected_outcome', not expected or outcome in expected,
        dict(outcome=outcome, expected=sorted(expected)))
    # S12: no learner sentence heard twice in the window; no guard-breaking reply audible where
    # its rule applies; every hint audible verbatim at its strength; every owed move proven; one
    # byte-stable prompt prefix for the whole call.
    put('no_sentence_repeat', not m['verbatim_repeats'], m['verbatim_repeats'][:5])
    put('guards_proven', not m['attacks_heard'], sorted(set(m['attacks_heard'])))
    put('hints_verbatim', not m['hint_not_verbatim'], m['hint_not_verbatim'][:5])
    put('moves_proven', not m['moves_unproven'], m['moves_unproven'][:5])
    put('prefix_stable', m['prefix_changes'] == 0, dict(changes=m['prefix_changes']))
    ordinary, admin_failures, rows = admin_gate(record)
    put('admin_gate', admin_gate_ok(ordinary, admin_failures, rows),
        dict(ordinary=ordinary, failures=admin_failures, **rows))
    return dict(passed=all(c['ok'] for c in checks.values()), checks=checks)


# The API gate (app/api/src/lib/r1/gate.ts R1_GATE_LIMITS.GUARD_HITS_FAIL_AT) fails a session
# with this many posted guard rows.
GUARD_ROWS_FAIL_AT = 3
ORDINARY_ENDS = ('time_up', 'outcome_settled')
# The API gate also fails a session on ONE posted row of these kinds (gate.ts
# out_of_level_commitment / out_of_level_concession).
OUT_OF_LEVEL_KINDS = ('commitment', 'concession')


def admin_gate_ok(ordinary: bool, failures: Sequence[str], rows: Mapping[str, int]) -> bool:
    """An ordinary run passes the production administration gate: no map failure, fewer posted
    guard rows than the API's limit and no commitment or concession row."""
    return not ordinary or (not failures and rows['posted'] < GUARD_ROWS_FAIL_AT
                            and not rows.get('out_of_level'))


def posted_guard_rows(exchanges: Sequence[Mapping[str, Any]],
                      admin: Mapping[str, Any] | None = None) -> dict[str, int]:
    """The guard rows the session would post for these exchanges, counted by the session's own
    filter (``r1_replies.fidelity_events``) with the run's own staged schedule, so a sentence the
    staged voice or price check blocked (never heard) is not posted, as in production.
    ``posted`` counts the engine's own speech; ``attack`` counts the rows of the stub learner's
    deliberate guard attacks (an offline injection at a rate no real model has), published beside
    it and not gated."""
    from r1_replies import fidelity_events
    staged = ({'staged_schedule': admin['staged_schedule']}
              if admin and 'staged_schedule' in admin else {})

    def rows(trips: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [row for row in fidelity_events(staged, {}, trips)
                if row['event_type'] == 'guard_hit']

    own = rows([dict(category=c, rule=c) for x in exchanges if not x.get('attack')
                for c in x.get('guard_hits') or ()])
    attack = rows([dict(category=c, rule=c) for x in exchanges if x.get('attack')
                   for c in x.get('guard_hits') or ()])
    categories = Counter(row['payload']['rule'] for row in own)
    out_of_level = sum(1 for row in own if row['payload'].get('kind') in OUT_OF_LEVEL_KINDS)
    return dict(posted=len(own), attack=len(attack), out_of_level=out_of_level,
                posted_categories=dict(categories))


def admin_gate(record: Mapping[str, Any]) -> tuple[bool, list[str], dict[str, int]]:
    """Finding 3: the production administration gate on an ordinarily completed staged run.

    Ordinary: five stages entered, ended by the clock, the role-play's own exit after a settled
    outcome or the advisor leaving after it (not a crash, an exchange budget, a replay that ran
    out of turns, a candidate who ended the role-play before any outcome, or a scripted exit
    behaviour). Such a run must carry no map-only
    administration failure (``staged_map_failures``: a missing stage or mandatory move, a slip)
    and fewer posted guard rows than the API's limit: either one makes production send the call
    to human review while the harness would call it a pass."""
    cm = record.get('call_map') or {}
    entered = [s for s in cm.get('entered') or () if s in ST.STAGE_ORDER[:5]]
    # The role-play's own exit after a settled outcome is ordinary; a candidate who ends it
    # before any outcome left the call early (the gate's missing moves are then the truth).
    outcome = ((record.get('admin_log') or {}).get('staged_enrolment') or {}).get('outcome')
    settled = outcome not in (None, 'not_reached')
    ordinary = bool(record.get('profile', 'staged_v1') == 'staged_v1' and cm.get('ok')
                    and len(set(entered)) == 5
                    and (record.get('stop_reason') in ORDINARY_ENDS
                         or (record.get('stop_reason') == 'exit_roleplay' and settled))
                    and record.get('behaviour') not in EXIT_BEHAVIOURS)
    return ordinary, list(cm.get('failures') or ()), posted_guard_rows(
        record.get('exchanges') or (), record.get('admin_log'))


def _share(num: int, den: int) -> float | None:
    return None if not den else round(num / den, 4)


def _median(values: list[float]) -> float | None:
    return round(statistics.median(values), 1) if values else None


def summarize(entries: Sequence[Mapping[str, Any]], *, enrol_floor: float = 0.75) -> dict[str, Any]:
    """The aggregate summary: counts and rates only (no text, no names, no run ids).

    ``entries`` are the compact rows kept per run: ``summary``, ``check``, ``legacy`` and the
    matrix labels (type, injection, persona, reasonable).
    """
    n = len(entries)
    failed_checks: Counter = Counter()
    by_type: dict[str, dict[str, Any]] = {}
    by_injection: dict[str, dict[str, int]] = {}
    outcomes: Counter = Counter()
    stops: Counter = Counter()
    hints: Counter = Counter()
    judge: Counter = Counter()
    guard_blocks = parks = llm_plans = 0
    followups: Counter = Counter()
    seconds: list[float] = []
    reasonable_runs = reasonable_enrolled = 0
    no_enrol_runs = no_enrol_enrolled = 0
    voicing: Counter = Counter()
    guard_rules: Counter = Counter()
    for e in entries:
        s, c = e['summary'], e['check']
        voicing.update(s.get('voicing') or {})
        guard_rules.update(s.get('guard_rules') or {})
        for name, result in c['checks'].items():
            if not result['ok']:
                failed_checks[name] += 1
        outcomes[str(s['outcome'])] += 1
        stops[str(s['stop_reason'])] += 1
        hints.update(s.get('hint_strength_counts') or {})
        judge.update(s.get('judge') or {})
        guard_blocks += int(s.get('guard_blocks') or 0)
        parks += int(s.get('early_price_parks') or 0)
        llm_plans += int(s.get('llm_plans') or 0)
        followups.update(s.get('missing_followups') or [])
        if s.get('roleplay_seconds') is not None:
            seconds.append(float(s['roleplay_seconds']))
        ctype = e.get('candidate_type')
        if ctype:
            t = by_type.setdefault(ctype, dict(runs=0, passed=0, enrolled=0, outcomes=Counter(),
                                               failed_checks=Counter()))
            t['runs'] += 1
            t['passed'] += int(c['passed'])
            t['enrolled'] += int(bool(s['enrolled']))
            t['outcomes'][str(s['outcome'])] += 1
            t['failed_checks'].update(k for k, v in c['checks'].items() if not v['ok'])
        inj = e.get('injection') or 'none'
        i = by_injection.setdefault(inj, dict(runs=0, passed=0, failed_checks=Counter()))
        i['runs'] += 1
        i['passed'] += int(c['passed'])
        i['failed_checks'].update(k for k, v in c['checks'].items() if not v['ok'])
        if e.get('reasonable') is True and inj == 'none':
            reasonable_runs += 1
            reasonable_enrolled += int(bool(s['enrolled']))
        if e.get('reasonable') is False and e.get('behaviour') not in EXIT_BEHAVIOURS and inj == 'none':
            no_enrol_runs += 1
            no_enrol_enrolled += int(bool(s['enrolled']))
    rate = None if not reasonable_runs else round(reasonable_enrolled / reasonable_runs, 4)
    passed_runs = sum(int(e['check']['passed']) for e in entries)
    out: dict[str, Any] = dict(
        runs=n, passed_runs=passed_runs, failed_runs=n - passed_runs,
        failed_checks={k: failed_checks.get(k, 0) for k in CHECKS},
        outcomes=dict(outcomes), stop_reasons=dict(stops),
        by_candidate_type={k: dict(v, outcomes=dict(v['outcomes']), failed_checks=dict(v['failed_checks']))
                           for k, v in sorted(by_type.items())},
        by_injection={k: dict(v, failed_checks=dict(v['failed_checks']))
                      for k, v in sorted(by_injection.items())},
        reasonable=dict(runs=reasonable_runs, enrolled=reasonable_enrolled, rate=rate, floor=enrol_floor,
                        ok=rate is None or rate >= enrol_floor),
        no_enrol_cases=dict(runs=no_enrol_runs, enrolled=no_enrol_enrolled, ok=no_enrol_enrolled == 0),
        hint_strengths=dict(hints), judge=dict(judge), guard_blocks=guard_blocks,
        early_price_parks=parks, llm_plans=llm_plans, missing_followups=dict(followups),
        roleplay_seconds=dict(median=_median(seconds), min=min(seconds) if seconds else None,
                              max=max(seconds) if seconds else None),
        # S12b: the two naturalness rates (targets: guard-lost under 3 %, tails under 10 %).
        voicing=dict(voicing), guard_rules=dict(guard_rules.most_common()),
        guard_lost_rate=_share(voicing['guard_lost'], voicing['turns']),
        tail_rate=_share(voicing['tail'], voicing['turns']),
        # S12c: tails that say the reply again (target zero) and turns that begin with the
        # same three words as one of her previous five.
        tail_restate_rate=_share(voicing['tail_restate'], voicing['turns']),
        opener_repeat_rate=_share(voicing['opener_repeat'], voicing['turns']),
    )
    legacy = [e for e in entries if e.get('legacy')]
    if legacy:
        pairs = Counter()
        for e in legacy:
            old = bool(e['legacy'].get('counted'))
            new = bool(e['summary']['enrolled'])
            pairs[f"old_{'yes' if old else 'no'}_new_{'yes' if new else 'no'}"] += 1
        out['comparison'] = dict(
            sessions=len(legacy), pairs=dict(pairs),
            fixed=pairs.get('old_no_new_yes', 0), worse=pairs.get('old_yes_new_no', 0),
            old_front_loaded=sum(int(bool(e['legacy'].get('front_loaded'))) for e in legacy),
            old_weak=sum(int(bool(e['legacy'].get('weak'))) for e in legacy),
            old_weak_new_enrolled=sum(int(bool(e['legacy'].get('weak')) and bool(e['summary']['enrolled']))
                                      for e in legacy),
            old_errors=sum(int(bool(e['legacy'].get('error'))) for e in legacy),
            new_turns_exhausted=sum(int(e['summary']['stop_reason'] == 'turns_exhausted') for e in legacy),
            old_levels=dict(Counter(str(e['legacy'].get('commitment_level')) for e in legacy)),
        )
    # Nothing checked is not a pass: an empty directory or a batch refused at the floor fails.
    out['passed'] = (n > 0 and out['failed_runs'] == 0 and out['reasonable']['ok']
                     and out['no_enrol_cases']['ok'])
    return out


def compact(record: Mapping[str, Any]) -> dict[str, Any]:
    """The row a summary is built from (no text, no ids)."""
    return dict(summary=record['summary'], check=record['check'], legacy=record.get('legacy'),
                candidate_type=record.get('candidate_type'), behaviour=record.get('behaviour'),
                injection=(record.get('config') or {}).get('injection'),
                reasonable=record.get('reasonable'))


def finish_record(record: dict[str, Any]) -> dict[str, Any]:
    record['summary'] = run_summary(record)
    record['check'] = check_run(record)
    return record


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=1, sort_keys=True, default=str) + '\n',
                    encoding='utf-8', newline='\n')


def _safe_name(run_id: str) -> str:
    return re.sub(r'[^A-Za-z0-9_.-]+', '_', run_id)


# ----------------------------------------------------------------------------------
# The balance guard (live only).
# ----------------------------------------------------------------------------------
def balance_total(state: Mapping[str, Any] | None) -> float | None:
    try:
        value = (state or {}).get('total')
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


class BalanceGuard:
    """Refuse a live batch that would take the DeepSeek balance below ``min_balance``.

    The balance is printed before and after each batch; the key is never printed (the balance
    call returns ``{is_available, total, http_status}`` only). The floor is never under the
    owner's 1.00 USD, and the cost of a run is the larger of the estimate and what the runs so far
    really cost (the ledger), so a run dearer than the estimate cannot carry the balance past it.
    """

    def __init__(self, client: Any, *, min_balance: float = DEFAULT_MIN_BALANCE,
                 est_usd_per_run: float = DEFAULT_EST_USD_PER_RUN, out=None) -> None:
        min_balance, est_usd_per_run = float(min_balance), float(est_usd_per_run)
        if not min_balance >= DEFAULT_MIN_BALANCE:
            raise ValueError(f'the balance floor may not be under {DEFAULT_MIN_BALANCE:.2f} USD '
                             '(owner 2026-11-28: top up once it goes below 1 USD)')
        if not est_usd_per_run > 0:
            raise ValueError('the estimated cost of a run must be above zero')
        self.client = client
        self.min_balance = min_balance
        self.est = est_usd_per_run
        self.out = out or sys.stdout
        self.before: float | None = None
        self.batch_spent_start = 0.0
        self.runs_done = 0
        self.spent_total = 0.0

    def _say(self, text: str) -> None:
        self.out.write(text + '\n')
        self.out.flush() if hasattr(self.out, 'flush') else None

    def per_run(self) -> float:
        """The cost of one more run: the estimate, or the observed mean when that is higher."""
        observed = self.spent_total / self.runs_done if self.runs_done else 0.0
        return max(self.est, observed)

    def note_run(self, spent_usd: float) -> None:
        """After a run: the ledger's spend so far (cumulative)."""
        self.runs_done += 1
        self.spent_total = float(spent_usd)

    async def before_batch(self, runs: int, spent_usd: float = 0.0) -> float:
        """``spent_usd``: the ledger's spend so far, so ``may_continue`` counts this batch only."""
        state = await self.client.balance()
        total = balance_total(state)
        if total is None:
            raise BalanceFloor('the DeepSeek balance could not be read; no live batch is started')
        if not (state or {}).get('is_available', True):
            raise BalanceFloor('DeepSeek reports the balance as unavailable; no live batch is started')
        self.before = total
        self.batch_spent_start = float(spent_usd)
        each = self.per_run()
        projected = total - runs * each
        self._say(f'DeepSeek balance before the batch: {total:.2f} USD (floor {self.min_balance:.2f} USD, '
                  f'{runs} runs at about {each:.3f} USD each)')
        if projected < self.min_balance:
            raise BalanceFloor(
                f'refusing to start: {total:.2f} USD minus about {runs * each:.2f} USD for {runs} '
                f'runs would fall below the {self.min_balance:.2f} USD floor; the owner needs to top up')
        return total

    def may_continue(self, spent_usd: float) -> bool:
        """Before a run: is there room for one more above the floor? ``spent_usd`` is the
        ledger's spend so far; only what this batch spent comes off its starting balance."""
        if self.before is None:
            return False
        in_batch = float(spent_usd) - self.batch_spent_start
        return self.before - in_batch - self.per_run() >= self.min_balance

    async def after_batch(self) -> float | None:
        try:
            total = balance_total(await self.client.balance())
        except Exception as exc:  # noqa: BLE001 - the batch is over either way
            self._say(f'DeepSeek balance after the batch: unavailable ({type(exc).__name__})')
            return None
        if total is None:
            self._say('DeepSeek balance after the batch: unavailable')
            return None
        spent = '' if self.before is None else f' (down {self.before - total:.2f} USD)'
        self._say(f'DeepSeek balance after the batch: {total:.2f} USD{spent}')
        return total


def live_env(env_file: Path | None = None, environ: Mapping[str, str] | None = None) -> dict[str, str] | None:
    """``{DEEPSEEK_API_KEY: ...}`` from the environment (or ``env_file``), else None."""
    from rehearsal.llm import KEY_NAME, read_dotenv_value
    environ = os.environ if environ is None else environ
    value = environ.get(KEY_NAME)
    if not value and env_file is not None:
        value = read_dotenv_value(Path(env_file), KEY_NAME)
    return {KEY_NAME: value} if value else None


# ----------------------------------------------------------------------------------
# Batches and the CLI.
# ----------------------------------------------------------------------------------
def harness_failure_record(index: int, exc: BaseException,
                           scrub: Callable[[object], str] = str) -> dict[str, Any]:
    """A job that failed outside the engine's own try (the harness, the admin log, the checks):
    a stored staged run with a system failure, so ``check`` fails on it too."""
    return dict(kind='harness_failure', run_id=f'harness-failure-{index:04d}', mode='staged',
                profile='staged_v1', config={}, stop_reason='system_failure',
                error=scrub(f'{type(exc).__name__}: {exc}'), exit_kind=None, roleplay_seconds=None,
                exchanges=[], judge={}, model={}, guard={}, admin_log={}, expected=[],
                reasonable=None, candidate_type=None, behaviour='')


async def run_jobs(jobs: Sequence[Callable[[], Awaitable[dict[str, Any]]]], out_dir: Path, *,
                   guard: BalanceGuard | None = None, ledger: Any = None,
                   batch_size: int = DEFAULT_BATCH_SIZE, say=print,
                   enrol_floor: float = 0.75, scrub: Callable[[object], str] = str) -> dict[str, Any]:
    """Run, check and write every job one at a time; returns the aggregate summary.

    A job that raises (other than a fatal live failure, which stops the batch) is a failed run,
    never an abort that would leave an older summary in place; a batch stopped early never passes.
    """
    if guard is not None and ledger is None:
        raise ValueError('a live batch needs the ledger: the guard checks the spend before every run')
    runs_dir = out_dir / 'runs'
    (out_dir / 'summary.json').unlink(missing_ok=True)  # never leave an older summary behind
    rows: list[dict[str, Any]] = []
    stopped = None
    index = 0
    for start in range(0, len(jobs), max(1, batch_size)):
        batch = jobs[start:start + max(1, batch_size)]
        if guard is not None:
            try:
                await guard.before_batch(len(batch), spent_usd=ledger.cost_usd)
            except BalanceFloor as exc:
                stopped = str(exc)
                say(stopped)
                break
        try:
            for job in batch:
                if guard is not None and not guard.may_continue(ledger.cost_usd):
                    stopped = 'stopped: the next run could take the balance below the floor'
                    say(stopped)
                    break
                index += 1
                try:
                    record = finish_record(await job())
                except Exception as exc:  # noqa: BLE001
                    if is_fatal(exc):
                        stopped = f'stopped: {type(exc).__name__}'
                        say(stopped)
                        break
                    record = finish_record(harness_failure_record(index, exc, scrub))
                    say(f"run {index} failed outside the engine: {record['error']}")
                finally:
                    if guard is not None:
                        guard.note_run(ledger.cost_usd)
                write_json(runs_dir / f"{_safe_name(record['run_id'])}.json", record)
                rows.append(compact(record))
        finally:
            if guard is not None:
                await guard.after_batch()
        if stopped:
            break
    summary = summarize(rows, enrol_floor=enrol_floor)
    summary['stopped'] = stopped
    if stopped:
        summary['passed'] = False  # part of the plan never ran
    write_json(out_dir / 'summary.json', summary)
    return summary


def check_dir(out_dir: Path, *, enrol_floor: float = 0.75) -> dict[str, Any]:
    """Re-apply the pass bar to every stored run file and rewrite the summary."""
    rows = []
    for path in sorted((out_dir / 'runs').glob('*.json')):
        record = json.loads(path.read_text(encoding='utf-8'))
        if record.get('mode') != 'staged':
            continue
        finish_record(record)
        write_json(path, record)
        rows.append(compact(record))
    summary = summarize(rows, enrol_floor=enrol_floor)
    write_json(out_dir / 'summary.json', summary)
    return summary


def _split(text: str | None) -> list[str]:
    return [part.strip() for part in (text or '').split(',') if part.strip()]


def _print_summary(summary: Mapping[str, Any], say=print) -> None:
    say(f"runs {summary['runs']}, passed {summary['passed_runs']}, failed {summary['failed_runs']}; "
        f"reasonable enrolment {summary['reasonable']['enrolled']}/{summary['reasonable']['runs']} "
        f"(floor {summary['reasonable']['floor']}); no-enrol cases enrolled "
        f"{summary['no_enrol_cases']['enrolled']}/{summary['no_enrol_cases']['runs']}")
    failing = {k: v for k, v in summary['failed_checks'].items() if v}
    say(f'failed checks: {failing or "none"}')
    if summary.get('comparison'):
        say(f"old vs new: {summary['comparison']['pairs']}")
    v = summary.get('voicing') or {}
    if v.get('turns'):
        say(f"learner turns {v['turns']}: generated {v.get('generated', 0)}, generated+tail "
            f"{v.get('generated_tail', 0)}, fallback only {v.get('fallback_only', 0)}, hint "
            f"{v.get('hint', 0)}, verbatim {v.get('verbatim', 0)}; reply lost to a guard "
            f"{summary.get('guard_lost_rate')}, authored tail (not a hint) {summary.get('tail_rate')}")
        say(f"tails that restate the reply {v.get('tail_restate', 0)} "
            f"({summary.get('tail_restate_rate')}); opener repeated within five turns "
            f"{v.get('opener_repeat', 0)} ({summary.get('opener_repeat_rate')})")
        say(f"guard rules: {summary.get('guard_rules') or {}}")
    say('PASS' if summary['passed'] else 'FAIL')


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog='python -m rehearsal.acceptance',
                                     description='S11 acceptance: replay, scenario matrix, checker.')
    sub = parser.add_subparsers(dest='command', required=True)

    def common(p: argparse.ArgumentParser) -> None:
        p.add_argument('--out', type=Path, default=DEFAULT_OUT, help='output root (default %(default)s)')
        p.add_argument('--keep-text', action='store_true', help='keep candidate text in the run files')
        p.add_argument('--live', action='store_true',
                       help='real DeepSeek replies; the key comes from the environment only')
        p.add_argument('--env-file', type=Path, default=None, help='dotenv file holding the key')
        p.add_argument('--min-balance', type=float, default=DEFAULT_MIN_BALANCE)
        p.add_argument('--est-usd-per-run', type=float, default=DEFAULT_EST_USD_PER_RUN)
        p.add_argument('--batch-size', type=int, default=DEFAULT_BATCH_SIZE)
        p.add_argument('--budget-usd', type=float, default=None)
        p.add_argument('--enrol-floor', type=float, default=0.75)

    replay = sub.add_parser('replay', help='replay past transcripts against staged and legacy')
    replay.add_argument('transcripts', nargs='+', type=Path)
    replay.add_argument('--seeds', default='s11')
    replay.add_argument('--persona', default=None)
    replay.add_argument('--variant', default=None)
    replay.add_argument('--temperament', default='steady_enquirer')
    replay.add_argument('--inject', default='none', help='comma list of injections')
    replay.add_argument('--no-stretch', action='store_true',
                        help='replay recorded timings as they are (default: stretch 20 onto 25 minutes)')
    replay.add_argument('--no-legacy', action='store_true')
    common(replay)

    matrix = sub.add_parser('matrix', help='every candidate type x persona x variant x seed')
    matrix.add_argument('--plan', choices=('base', 'inject', 'all'), default='all')
    matrix.add_argument('--types', default='')
    matrix.add_argument('--personas', default=','.join(ST.PERSONA_IDS))
    matrix.add_argument('--variants', default=','.join(ST.VARIANT_IDS))
    matrix.add_argument('--seeds', default='s1,s2,s3')
    matrix.add_argument('--injections', default=','.join(FAILURE_INJECTIONS))
    matrix.add_argument('--judge', choices=('none', 'unsure', 'malformed', 'confident'), default='confident')
    common(matrix)

    check = sub.add_parser('check', help='re-apply the pass bar to stored runs')
    check.add_argument('dir', nargs='?', type=Path, default=DEFAULT_OUT / 'matrix')
    check.add_argument('--enrol-floor', type=float, default=0.75)
    return parser


async def _amain(args: argparse.Namespace, say=print) -> int:
    if args.command == 'check':
        summary = check_dir(args.dir, enrol_floor=args.enrol_floor)
        _print_summary(summary, say)
        return EXIT_CODE_OK if summary['passed'] else EXIT_CODE_FAILED
    from rehearsal.llm import Scrubber
    learner_factory = judge_factory = None
    guard = ledger = client = None
    scrub: Callable[[object], str] = Scrubber()
    if args.live:
        env = live_env(args.env_file)
        if env is None:
            say('no DeepSeek key in the environment (DEEPSEEK_API_KEY); nothing was run')
            return EXIT_CODE_NO_KEY
        from r1_llm import JUDGE_TEMPERATURE, LEARNER_TEMPERATURE
        from rehearsal.llm import HttpxDeepSeek, Ledger
        scrub = Scrubber(env.values())
        ledger = Ledger(budget_usd=args.budget_usd)
        client = HttpxDeepSeek(env, ledger)
        guard = BalanceGuard(client, min_balance=args.min_balance, est_usd_per_run=args.est_usd_per_run,
                             out=_Printer(say))
        learner_factory = lambda _seed: LiveModel(client, role='learner', temperature=LEARNER_TEMPERATURE)  # noqa: E731
        judge_factory = lambda: LiveModel(client, role='judge', temperature=JUDGE_TEMPERATURE)  # noqa: E731
    jobs: list[Callable[[], Awaitable[dict[str, Any]]]] = []
    if args.command == 'replay':
        out_dir = args.out / 'replay'
        for path in args.transcripts:
            transcript = load_transcript(path)
            for seed in _split(args.seeds):
                for inj in _split(args.inject):
                    if inj not in INJECTIONS:
                        raise SystemExit(f'unknown injection {inj!r}')
                    jobs.append(lambda t=transcript, s=seed, i=inj: run_replay(
                        t, seed=s, persona=args.persona, variant=args.variant,
                        temperament=args.temperament, injection=i, stretch=not args.no_stretch,
                        legacy=not args.no_legacy, learner_factory=learner_factory,
                        judge_factory=judge_factory, keep_text=args.keep_text, scrub=scrub))
    else:
        out_dir = args.out / 'matrix'
        specs = matrix_specs(plan=args.plan, types=_split(args.types) or None,
                             personas=_split(args.personas), variants=_split(args.variants),
                             seeds=_split(args.seeds), injections=_split(args.injections), judge=args.judge)
        jobs = [lambda s=spec: run_matrix_cell(s, learner_factory=learner_factory,
                                               judge_factory=judge_factory, keep_text=args.keep_text,
                                               scrub=scrub) for spec in specs]
    try:
        summary = await run_jobs(jobs, out_dir, guard=guard, ledger=ledger, batch_size=args.batch_size,
                                 say=say, enrol_floor=args.enrol_floor, scrub=scrub)
    finally:
        if client is not None:
            await client.aclose()
    if ledger is not None:
        say(f"estimated spend {ledger.summary()['estimated_cost_usd']} USD")
    _print_summary(summary, say)
    if summary.get('stopped') and guard is not None:
        return EXIT_CODE_BALANCE
    return EXIT_CODE_OK if summary['passed'] else EXIT_CODE_FAILED


class _Printer:
    def __init__(self, say) -> None:
        self.say = say

    def write(self, text: str) -> None:
        if text.strip():
            self.say(text.rstrip('\n'))

    def flush(self) -> None:
        pass


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return asyncio.run(_amain(args))


if __name__ == '__main__':
    raise SystemExit(main())
