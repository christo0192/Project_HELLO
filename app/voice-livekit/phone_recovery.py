"""M036 S02: bounded, speech-aware first-audio recovery for the phone lane.

Behind ``PHONE_WATCHDOG_SPEECH_PAUSE`` and the M036 master ``PHONE_M036_BUNDLE``
(both default OFF; master OFF always wins). When OFF, nothing here changes what
the candidate hears: the coordinator keeps its inherited watchdog path.

When ON, the existing 4.0 s first-audio watchdog still decides WHEN a reply has
stalled. What happens next is owned by one recovery episode:

* The exact stale handle is force-cancelled once and its drain is awaited for
  at most 1.0 s. A drain timeout is not proof the handle stopped: the episode
  keeps observing the SDK completion and never speaks over it.
* The fallback waits for REAL quiet: 1.5 s after the latest confirmed
  end-of-speech. There is no "speak regardless" ceiling over a monologue. When
  fresh speech arrived after the watchdog fired, the episode holds until 4.0 s
  after that speech ended so the new turn (which supersedes this episode) can
  take over first.
* While the candidate's turn hook is running (a new turn is being processed
  but its reply generation has not been armed yet) the episode holds silently:
  the new turn owns the next action. The hold ends when that turn's arm
  supersedes or adopts the episode, when the hook ends without a reply (the
  episode resumes from the live snapshot), or at a named 10 s exit.
* A lost VAD end-of-speech is reconciled only from a fresh VAD inference that
  reports not-speaking with at least 1.5 s of silence. A missing inference
  heartbeat while the speaking latch is set is a fault, not silence: it is
  detected after 2.0 s and resolves within 10 s of detection.
* VAD "speaking" with no transcribed words for 6.0 s (measured from the later of
  the fire, the latest VAD start and the latest transcript) is not trusted as
  speech (background noise or a stuck latch): it releases the one interruptible
  fallback. The same single fallback is released when missing evidence or the
  60 s speech cap would otherwise end the episode silently.
* The fallback text is resolved from the CURRENT authorized reply snapshot
  immediately before speaking. A missing objective is an explicit failure,
  never an old captured question or a generic goodbye.
* One fallback per episode, two pre-output cancellations per logical exchange,
  a 2.0 s fallback-to-first-output alert bound and a hard 10 s exit after
  qualifying quiet. Every exit has a fixed name. While an episode is active the
  silence ladder defers to it; the episode ends as soon as the fallback's first
  output is confirmed, so a wedged playout never holds the ladder.

Everything logged is a fixed identifier or a number (logger allowlist fields
``error_type``, ``error_category``, ``rejection_reason``, ``phase``,
``duration_sec`` and ``option_count``). No text, names or identifiers leave.
Pure stdlib; the coordinator injects every clock, event and callable.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import os
from typing import Any, Awaitable, Callable

import phone_m036_bundle


def watchdog_speech_pause_enabled() -> bool:
    """S02 is phone-only and dark unless both literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_WATCHDOG_SPEECH_PAUSE") or "").strip().lower() == "on"
    return master_on and child_on


#: Quiet needed after the latest confirmed end-of-speech before recovery speaks.
QUIET_GRACE_SEC = 1.5
#: Recovery is due at most this long after the latest trustworthy speech end.
ACTION_BUDGET_SEC = 4.0
#: Exact-handle drain wait before the drain is treated as unconfirmed.
DRAIN_WAIT_SEC = 1.0
#: Fallback say() to first worker output; past this the episode logs a fault.
FALLBACK_FIRST_OUTPUT_SEC = 2.0
#: Healthy recovery first output, measured from the quiet anchor.
HEALTHY_TARGET_SEC = 7.0
#: No safe recovery by this long after qualifying quiet: named exit.
HARD_EXIT_SEC = 10.0
#: A VAD inference older than this (while one was seen before) is missing.
INFERENCE_STALE_SEC = 2.0
#: Missing evidence must resolve within this long of its detection.
MISSING_EVIDENCE_EXIT_SEC = 10.0
#: Absolute cap on waiting through genuine, continuously observed speech. A
#: final for that speech normally supersedes the episode long before this.
SPEECH_WAIT_CAP_SEC = 60.0
#: VAD-only "speaking" with no transcribed words for this long is not speech.
NO_WORDS_SEC = 6.0
#: Stale-handle cancellations allowed per logical exchange before any output.
MAX_PRE_OUTPUT_CANCELS = 2
#: Poll step for the quiet loop; any end-of-speech wakes it immediately.
POLL_SEC = 0.25

LOG_TYPE = "phone_m036_recovery"

#: Every named way an episode ends (fixed set, used as ``rejection_reason``).
EXITS = frozenset({
    "first_audio", "superseded", "cancelled", "fallback_spoken",
    "fallback_failed", "fallback_no_output", "interrupt_refused",
    "drain_failed", "drain_unconfirmed", "cancel_cap", "missing_objective",
    "missing_evidence", "speech_cap", "turn_unresolved",
})


def note_vad_event(speaking: dict, event_type: Any, event: Any, now: float) -> None:
    """Stamp content-free VAD timing on the shared speech-state dict.

    Called for every VAD event whatever the flag says; it only writes keys the
    inherited code never reads (``started_mono`` and ``inference_*``).
    """
    try:
        if event_type == "start_of_speech":
            speaking["started_mono"] = now
        elif event_type == "inference_done":
            raw = getattr(event, "speaking", None)
            silence = float(getattr(event, "silence_duration", 0.0) or 0.0)
            # All three together, so a malformed event leaves no partial stamp.
            speaking["inference_speaking"] = raw if isinstance(raw, bool) else None
            speaking["inference_silence"] = silence
            speaking["inference_mono"] = now
    except Exception:  # noqa: BLE001 - observation never breaks the VAD hook
        pass


def note_transcript_activity(speaking: dict, now: float) -> None:
    """Stamp WHEN words were last transcribed (no text) on the speech dict.

    Called for every non-empty transcript whatever the flag says; it only
    writes ``transcript_mono``, a key the inherited code never reads.
    """
    try:
        speaking["transcript_mono"] = now
    except Exception:  # noqa: BLE001 - observation never breaks the STT hook
        pass


def _words_stale(state: dict, now: float, since: float | None) -> bool:
    """True when the speaking latch has carried no transcribed words for
    ``NO_WORDS_SEC``, measured from the latest of ``since`` (the fire), the
    latest VAD start and the latest transcript."""
    marks = [float(since)] if isinstance(since, (int, float)) else []
    for key in ("started_mono", "transcript_mono"):
        value = state.get(key)
        if isinstance(value, (int, float)):
            marks.append(float(value))
    if not marks:
        return False
    return now - max(marks) >= NO_WORDS_SEC


def assess_quiet(state: dict, now: float,
                 since: float | None = None, *,
                 finals_only_stt: bool = False) -> tuple[str, float | None]:
    """Classify the candidate's speech state from the shared dict.

    Returns ``(verdict, anchor)``: ``speaking``; ``missing_evidence`` (speaking
    latch set, inference heartbeat stale, words still recent); ``quiet_inferred``
    (speaking latch set but a fresh inference proves >= grace of silence: a lost
    VAD end); ``no_words`` (speaking latch set but no transcribed words for
    ``NO_WORDS_SEC``: noise or a stuck latch; only when ``since`` is given); or
    ``quiet`` (latch clear). ``anchor`` is the trustworthy speech-end time.

    ``finals_only_stt`` (bundle fix, reviewer B minor): with S03's Saaras v4
    server segmentation a real answer may carry no final until the speaker
    stops, so "no words for 6 s" is not proof of noise while a FRESH local
    inference heartbeat still hears speech: that case stays ``speaking`` (the
    episode's own hard bound then ends it silently, never a fallback spoken
    over a talking candidate).
    """
    ended = state.get("ended_mono")
    ended = float(ended) if isinstance(ended, (int, float)) else None
    if not state.get("value"):
        return "quiet", ended
    no_words = since is not None and _words_stale(state, now, since)
    seen = state.get("inference_mono")
    if not isinstance(seen, (int, float)):
        # No heartbeat source on this call: the latch and words are the evidence.
        return ("no_words" if no_words else "speaking"), None
    if now - float(seen) > INFERENCE_STALE_SEC:
        return ("no_words" if no_words else "missing_evidence"), None
    if no_words and finals_only_stt and state.get("inference_speaking") is True:
        no_words = False
    silence = state.get("inference_silence")
    if (
        state.get("inference_speaking") is False
        and isinstance(silence, (int, float))
        and float(silence) >= QUIET_GRACE_SEC
    ):
        return "quiet_inferred", float(seen) - float(silence)
    return ("no_words" if no_words else "speaking"), None


class Episode:
    """One recovery episode: the record of a fired watchdog for one reply."""

    __slots__ = (
        "token", "generation", "exchange", "revision", "phase", "has_objective",
        "cause", "handle_id", "fired_mono", "quiet_anchor", "quiet_mono",
        "said_mono", "first_output_mono", "exit", "inferred", "fresh_speech",
        "fallback_said", "drain_task", "cancelled", "anchor_seen", "held_mono",
        "observed", "admission_drain",
    )

    def __init__(self, token: int, generation: int, exchange: int, revision: int,
                 phase: Any, has_objective: bool, fired_mono: float) -> None:
        self.token = token
        self.generation = generation
        self.exchange = exchange
        self.revision = revision
        self.phase = phase if isinstance(phase, str) else None
        self.has_objective = has_objective
        self.cause: str | None = None
        self.handle_id: int | None = None
        self.fired_mono = fired_mono
        self.quiet_anchor: float | None = None
        self.quiet_mono: float | None = None
        self.said_mono: float | None = None
        self.first_output_mono: float | None = None
        self.exit: str | None = None
        self.inferred = False
        self.fresh_speech = False
        self.fallback_said = False
        self.drain_task: asyncio.Future | None = None
        self.cancelled: set[int] = set()
        self.anchor_seen: float | None = None
        self.held_mono: float | None = None
        #: M036 S21: other admitted lines this episode waited for (never cut).
        self.observed: set[int] = set()
        #: M036 S21: the drain this episode observes for ANOTHER admitted line
        #: (never its own cancelled handle). It never blocks a forced release.
        self.admission_drain: asyncio.Future | None = None


class RecoveryController:
    """Single owner of every S02 recovery episode on one call."""

    def __init__(self, *, enabled: bool, clock: Callable[[], float],
                 log: Callable[..., None]) -> None:
        self.enabled = bool(enabled)
        self._clock = clock
        self._log = log
        self._token = 0
        self._armed: int | None = None
        self.active: Episode | None = None
        self.cancels: dict[int, int] = {}
        self.counters: dict[str, int] = {}
        self.exits: list[str] = []
        #: S03 Saaras v4 server segmentation is live (finals only on stop);
        #: set by the coordinator. See ``assess_quiet``.
        self.finals_only_stt = False
        #: Candidate turn hooks currently running (see ``track_turn``).
        self.turns_in_flight = 0
        #: M036 S21: the speech admission (one output lease), installed by the
        #: coordinator only when S21 is effective. None = today's behaviour.
        self.admission: SpeechAdmission | None = None

    def track_turn(self, hook: Callable[..., Any]) -> Callable[..., Any]:
        """Wrap the candidate turn hook so recovery knows a turn is in flight.

        Disabled: the hook itself is returned (byte-identical wiring). Enabled:
        the wrapper counts the hook as running until it returns or raises; the
        SDK arms the next reply synchronously right after it returns, so there
        is no gap between "hook done" and "generation bumped".
        """
        if not self.enabled:
            return hook

        @functools.wraps(hook)
        async def tracked(*args: Any, **kwargs: Any) -> Any:
            self.turns_in_flight += 1
            try:
                result = hook(*args, **kwargs)
                if inspect.isawaitable(result):
                    result = await result
                return result
            finally:
                self.turns_in_flight -= 1

        return tracked

    # ── bookkeeping ────────────────────────────────────────────────────────
    def count(self, name: str) -> None:
        if self.enabled:
            self.counters[name] = self.counters.get(name, 0) + 1

    def _emit(self, category: str, *, level: str = "info", episode: Episode | None = None,
              reason: str | None = None, duration: float | None = None,
              count: int | None = None) -> None:
        fields: dict[str, Any] = {"error_type": LOG_TYPE, "error_category": category}
        if reason is not None:
            fields["rejection_reason"] = reason
        if episode is not None and episode.phase is not None:
            fields["phase"] = episode.phase
        if duration is not None:
            fields["duration_sec"] = round(max(0.0, float(duration)), 3)
        if count is not None:
            fields["option_count"] = int(count)
        try:
            self._log(level, **fields)
        except Exception:  # noqa: BLE001 - logging never breaks recovery
            pass

    # ── ownership ──────────────────────────────────────────────────────────
    def arm(self, generation: int, *, rearm: bool) -> int | None:
        """Transfer ownership to a new watchdog BEFORE the old one is cancelled.

        A rearm keeps the same generation, so an active episode stays the owner
        (the silence ladder keeps deferring) until the new monitor resolves it.
        A new generation supersedes any active episode.
        """
        if not self.enabled:
            return None
        self._token += 1
        self._armed = self._token
        active = self.active
        if active is not None and active.fallback_said:
            # Its one fallback already went out: never adopted for a second.
            self._finish(active, "fallback_spoken")
        elif active is not None and not (rearm and active.generation == generation):
            self._finish(active, "superseded")
        elif active is not None:
            active.token = self._token
            self._emit("ownership_transferred", episode=active, reason="rearmed")
        return self._token

    def fire(self, token: int | None, *, generation: int, exchange: int, revision: int,
             snapshot: dict, cause: str) -> Episode | None:
        """The watchdog fired: open (or adopt) this token's episode."""
        if not self.enabled or token is None or token != self._armed:
            return None
        active = self.active
        if active is not None and active.generation == generation:
            active.token = token
            active.cause = cause
            self._emit("eligible_adopted", episode=active, reason=cause)
            return active
        episode = Episode(
            token, generation, exchange, revision, snapshot.get("phase"),
            _usable_fallback(snapshot), self._clock(),
        )
        episode.cause = cause
        self.active = episode
        self.count("eligible")
        self._emit("eligible", episode=episode, reason=cause)
        return episode

    def resolved_by_audio(self, token: int | None) -> None:
        """Audio arrived for this token's reply: any adopted episode is done."""
        active = self.active
        if active is not None and token is not None and active.token == token:
            self._finish(active, "first_audio")

    def release(self, token: int | None) -> None:
        """A monitor task ended. Only the current owner's token retires it."""
        active = self.active
        if active is None or token is None or active.token != token:
            return
        if active.exit is None:
            self._finish(active, "fallback_spoken" if active.fallback_said else "cancelled")

    def blocks_silence(self) -> bool:
        """The silence ladder consults the owner: no prompt while recovering."""
        if not self.enabled or self.active is None:
            return False
        self.count("silence_deferred")
        self._emit("silence_deferred_to_recovery", episode=self.active)
        return True

    def _finish(self, episode: Episode, reason: str) -> None:
        reason = reason if reason in EXITS else "unlisted"
        if episode.exit is None:
            episode.exit = reason
            self.exits.append(reason)
            self.count(f"exit_{reason}")
            level = "info" if reason in {
                "first_audio", "superseded", "cancelled", "fallback_spoken",
            } else "warn"
            self._emit("episode_exit", level=level, episode=episode, reason=reason,
                       duration=self._clock() - episode.fired_mono)
        drain = episode.drain_task
        if drain is not None and not drain.done():
            drain.cancel()
        elif drain is not None and not drain.cancelled():
            drain.exception()  # retrieved: never an unhandled-task warning
        episode.drain_task = None
        episode.admission_drain = None
        if self.active is episode:
            self.active = None

    def fail(self, episode: Episode, reason: str) -> None:
        self._finish(episode, reason)

    # ── the recovery itself ────────────────────────────────────────────────
    async def prepare(
        self, episode: Episode, *, current_handle: Callable[[], Any],
        is_current: Callable[[], bool], speech_state: dict, speech_ended: asyncio.Event,
        live_snapshot: Callable[[], dict], first_output: asyncio.Event,
    ) -> dict | None:
        """Cancel the stale handle, wait for real quiet, resolve the action.

        Returns the CURRENT authorized snapshot to speak from, or ``None`` when
        the episode ended with a named exit (nothing may be spoken).
        """
        handle = current_handle()
        if (
            handle is not None
            and not self._admission_spares(episode, handle)
            and not await self._cancel_handle(episode, handle)
        ):
            return None
        while True:
            verdict = await self._await_quiet(
                episode, is_current=is_current, speech_state=speech_state,
                speech_ended=speech_ended,
            )
            if verdict is None:
                return None
            if not is_current():
                self._finish(episode, "superseded")
                return None
            if self.turns_in_flight > 0:
                continue  # a new turn is being processed: hold (bounded) in the wait
            if verdict != "forced" and self.admission is not None and self._admission_hold(
                episode, current=current_handle(),
            ):
                # M036 S21: another admitted line still plays: observe it. A
                # forced release (missing evidence / speech cap) is never held:
                # the SDK queues the fallback behind that line (review N5).
                continue
            handle = current_handle()
            if handle is None or id(handle) in episode.cancelled or id(handle) in episode.observed:
                break
            # The reply's speech was created AFTER the watchdog fired.
            if first_output.is_set():
                # It is playing: the authorized reply reached the line late.
                self._finish(episode, "first_audio")
                return None
            if not await self._cancel_handle(episode, handle):
                return None
        snapshot = live_snapshot()
        if not _usable_fallback(snapshot):
            self.count("missing_objective")
            self._finish(episode, "missing_objective")
            return None
        episode.phase = snapshot.get("phase") if isinstance(snapshot.get("phase"), str) else episode.phase
        if first_output.is_set():
            # The cancelled reply's audio surfaced after the watchdog fired: a
            # late old-generation output. It cannot vouch for the fallback.
            self.count("late_stale_output")
            self._emit("late_stale_output_cleared", episode=episode)
            first_output.clear()
        return snapshot

    def _admission_spares(self, episode: Episode, handle: Any) -> bool:
        """M036 S21: never cut a legal / terminal line that holds the lease;
        the quiet loop waits for it, then speaks the owed fallback (the
        spared line is never mistaken for this reply's audio). False with
        S21 off."""
        admission = self.admission
        if admission is None:
            return False
        holder = admission.holder(current=handle)
        if holder is None or holder.handle is not handle:
            return False
        episode.observed.add(id(handle))
        self.count("admission_spared")
        self._emit("admission_lease_spared", episode=episode, reason=holder.family)
        return True

    def _admission_hold(self, episode: Episode, *, current: Any = None,
                        exempt: Any = ()) -> bool:
        """M036 S21: True while another ADMITTED line holds the output lease
        and this episode must not speak (or cut it). Synchronous: it only
        hands that line's playout to the episode's existing drain observation,
        so the caller's own quiet wait (and its named-exit bounds) holds.

        A legal or terminal line is never cut; a non-legal line that is the
        current handle keeps today's exact-handle cancel (returns False)."""
        admission = self.admission
        if admission is None:
            return False
        skip = set(episode.cancelled)
        skip.update(id(item) for item in exempt if item is not None)
        holder = admission.holder(current=current, exempt=skip)
        if holder is None:
            return False
        if episode.drain_task is None:
            future = admission.playout_future(holder)
            if future is None:
                return False  # nothing observable: never a silent hold
            episode.drain_task = future
            episode.admission_drain = future
        episode.observed.add(id(holder.handle))
        self.count("admission_hold")
        self._emit("admission_lease_held", episode=episode, reason=holder.family)
        return True

    async def _cancel_handle(self, episode: Episode, handle: Any) -> bool:
        episode.handle_id = id(handle)
        if id(handle) in episode.cancelled:
            # Adopted after a rearm: the same exact handle is not re-cancelled
            # (or re-counted); its drain, if still pending, is still observed.
            return True
        spent = self.cancels.get(episode.exchange, 0)
        if spent >= MAX_PRE_OUTPUT_CANCELS:
            self.count("cap_cancellations")
            self._finish(episode, "cancel_cap")
            return False
        interrupt = getattr(handle, "interrupt", None)
        if not callable(interrupt):
            self._finish(episode, "interrupt_refused")
            return False
        self.cancels[episode.exchange] = spent + 1
        episode.cancelled.add(id(handle))
        started = self._clock()
        try:
            interrupt(force=True)
            wait = getattr(handle, "wait_for_playout", None)
            value = wait() if callable(wait) else None
        except Exception:  # noqa: BLE001
            self._finish(episode, "interrupt_refused")
            return False
        if not inspect.isawaitable(value):
            self._emit("drain_confirmed", episode=episode, duration=0.0)
            return True
        drain = asyncio.ensure_future(value)
        episode.drain_task = drain
        done, _ = await asyncio.wait({drain}, timeout=DRAIN_WAIT_SEC)
        if done:
            if drain.cancelled() or drain.exception() is not None:
                self._finish(episode, "drain_failed")
                return False
            self._emit("drain_confirmed", episode=episode, duration=self._clock() - started)
            episode.drain_task = None
            return True
        # Not proof the handle stopped: keep observing completion while the
        # quiet wait runs; nothing is spoken until it completes.
        self.count("drain_timeout")
        self._emit("drain_timeout_observing", level="warn", episode=episode,
                   duration=self._clock() - started)
        return True

    async def _await_quiet(
        self, episode: Episode, *, is_current: Callable[[], bool],
        speech_state: dict, speech_ended: asyncio.Event,
    ) -> str | None:
        fired = episode.fired_mono
        ended_at_fire = speech_state.get("ended_mono")
        started_at_fire = speech_state.get("started_mono")
        if speech_state.get("value"):
            episode.fresh_speech = True
        missing_since: float | None = None
        deferred_logged = False
        no_words_logged = False
        while True:
            if not is_current():
                self._finish(episode, "superseded")
                return None
            now = self._clock()
            drain = episode.drain_task
            if drain is not None and drain.done():
                if drain.cancelled() or drain.exception() is not None:
                    self._finish(episode, "drain_failed")
                    return None
                self._emit("drain_completed_late", episode=episode, duration=now - fired)
                episode.drain_task = None
                episode.admission_drain = None
                drain = None
            if self.turns_in_flight > 0:
                # A new candidate turn is being processed: its own arm decides
                # the next action (supersede or adopt). Hold silently, bounded.
                if episode.held_mono is None:
                    episode.held_mono = now
                    self.count("turn_hold")
                    self._emit("held_for_turn_in_flight", episode=episode)
                if now - episode.held_mono >= HARD_EXIT_SEC:
                    self._finish(episode, "turn_unresolved")
                    return None
                episode.quiet_mono = None
                await self._poll(speech_ended, drain)
                continue
            if episode.held_mono is not None:
                # The hook ended without arming a new reply: resume.
                self._emit("turn_hold_released", episode=episode,
                           duration=now - episode.held_mono)
                episode.held_mono = None
            if (
                speech_state.get("ended_mono") != ended_at_fire
                or speech_state.get("started_mono") != started_at_fire
            ):
                episode.fresh_speech = True
            verdict, anchor = assess_quiet(
                speech_state, now, fired, finals_only_stt=self.finals_only_stt,
            )
            anchor = _tail_anchor(episode, verdict, anchor)  # M036 S14
            if anchor is not None and (
                episode.anchor_seen is None
                or abs(anchor - episode.anchor_seen) > POLL_SEC
            ):
                # A new trustworthy speech end (not inference-delivery jitter on
                # an inferred one): the quiet clock restarts.
                episode.anchor_seen = anchor
                episode.quiet_mono = None
            if verdict == "missing_evidence":
                if missing_since is None:
                    missing_since = now
                    self.count("missing_observation")
                    self._emit("missing_inference_detected", level="warn", episode=episode)
                if now - missing_since >= MISSING_EVIDENCE_EXIT_SEC:
                    if drain is None or self._stop_admission_drain(episode, drain):
                        return self._forced_release(episode, "missing_evidence", now)
                    self._finish(episode, "missing_evidence")
                    return None
                episode.quiet_mono = None
            else:
                if missing_since is not None and verdict != "no_words":
                    self._emit("missing_inference_resolved", episode=episode,
                               duration=now - missing_since)
                missing_since = None
            if verdict == "speaking":
                episode.quiet_mono = None
                no_words_logged = False
                if not deferred_logged:
                    deferred_logged = True
                    self.count("deferred_speaking")
                    self._emit("deferred_candidate_speaking", episode=episode)
                if now - fired >= SPEECH_WAIT_CAP_SEC:
                    if drain is None or self._stop_admission_drain(episode, drain):
                        return self._forced_release(episode, "speech_cap", now)
                    self._finish(episode, "speech_cap")
                    return None
            elif verdict in {"quiet", "quiet_inferred", "no_words"}:
                if verdict == "no_words" and not no_words_logged:
                    # VAD says speaking, but no words for NO_WORDS_SEC: noise or
                    # a stuck latch, not speech. The bounded path owns it now.
                    no_words_logged = True
                    self.count("no_words_speech")
                    self._emit("no_words_treated_as_quiet", level="warn", episode=episode)
                hold = ACTION_BUDGET_SEC if episode.fresh_speech else QUIET_GRACE_SEC
                due = now if anchor is None else anchor + hold
                if anchor is not None and anchor + QUIET_GRACE_SEC <= now:
                    # Qualifying quiet reached: the hard exit clock starts here.
                    if episode.quiet_mono is None:
                        episode.quiet_mono = now
                elif anchor is None and episode.quiet_mono is None:
                    episode.quiet_mono = now
                if now >= due and drain is None:
                    if verdict == "quiet_inferred" and not episode.inferred:
                        episode.inferred = True
                        self.count("inferred_boundary")
                        self._emit("inferred_speech_end", episode=episode)
                    episode.quiet_anchor = anchor
                    if deferred_logged or episode.fresh_speech:
                        self._emit("defer_released", episode=episode, duration=now - fired)
                    return verdict
                if (
                    episode.quiet_mono is not None
                    and now - episode.quiet_mono >= HARD_EXIT_SEC
                ):
                    if self._stop_admission_drain(episode, drain):
                        # M036 S21 (review N4/N5): the wait for ANOTHER admitted
                        # line ends at S02's own hard-exit bound with the owed
                        # fallback (the SDK queues it behind that line, which is
                        # never cut), never a silent exit. No new deadline.
                        return self._forced_release(episode, "admission_bound", now)
                    self.count("exit_10s")
                    self._finish(episode, "drain_unconfirmed")
                    return None
            await self._poll(speech_ended, drain)

    def _stop_admission_drain(self, episode: Episode, drain: Any) -> bool:
        """M036 S21 (review N5): True when ``drain`` only observes ANOTHER
        admitted line (never this episode's own cancelled handle). That
        observation stops so the forced fallback is spoken on time (the SDK
        queues it behind the playing line); the lease itself is untouched.
        Always False with S21 off (no admission drain ever exists)."""
        if drain is None or drain is not episode.admission_drain:
            return False
        episode.drain_task = None
        episode.admission_drain = None
        if not drain.done():
            drain.cancel()
        self.count("admission_hold_forced")
        return True

    def _forced_release(self, episode: Episode, reason: str, now: float) -> str:
        """Missing evidence / the speech cap: speak the ONE interruptible
        fallback instead of leaving the call silent with the ladder held."""
        self.count(f"forced_{reason}")
        self._emit("forced_release", level="warn", episode=episode, reason=reason,
                   duration=now - episode.fired_mono)
        episode.quiet_anchor = None
        if episode.quiet_mono is None:
            episode.quiet_mono = now
        return "forced"

    @staticmethod
    async def _poll(speech_ended: asyncio.Event, drain: asyncio.Future | None) -> None:
        waiters: list[asyncio.Future] = []
        ended_wait = asyncio.ensure_future(speech_ended.wait())
        waiters.append(ended_wait)
        if drain is not None:
            waiters.append(drain)
        speech_ended.clear()
        try:
            await asyncio.wait(waiters, timeout=POLL_SEC, return_when=asyncio.FIRST_COMPLETED)
        finally:
            if not ended_wait.done():
                ended_wait.cancel()
            await asyncio.gather(ended_wait, return_exceptions=True)

    async def after_say(self, episode: Episode, speech: Any,
                        first_output: asyncio.Event) -> bool:
        """Bound fallback-to-first-output; False means stop (fault handled)."""
        episode.fallback_said = True
        now = self._clock()
        episode.said_mono = now
        self.count("fallback")
        self._emit("fallback_spoken", episode=episode,
                   duration=now - (episode.quiet_anchor if episode.quiet_anchor is not None
                                   else episode.fired_mono))
        output = asyncio.ensure_future(first_output.wait())
        try:
            done, _ = await asyncio.wait({output}, timeout=FALLBACK_FIRST_OUTPUT_SEC)
            if not done:
                self.count("fallback_output_late")
                self._emit("fallback_first_output_late", level="warn", episode=episode,
                           duration=FALLBACK_FIRST_OUTPUT_SEC)
                quiet = episode.quiet_mono if episode.quiet_mono is not None else now
                remaining = max(0.0, quiet + HARD_EXIT_SEC - self._clock())
                done, _ = await asyncio.wait({output}, timeout=remaining)
        finally:
            if not output.done():
                output.cancel()
            await asyncio.gather(output, return_exceptions=True)
        if not first_output.is_set():
            interrupt = getattr(speech, "interrupt", None)
            if callable(interrupt):
                try:
                    interrupt(force=True)
                except Exception:  # noqa: BLE001
                    pass
            self.count("exit_10s")
            self._finish(episode, "fallback_no_output")
            return False
        episode.first_output_mono = self._clock()
        latency = episode.first_output_mono - episode.said_mono
        self._emit("fallback_first_output", episode=episode, duration=latency)
        anchor = episode.quiet_anchor if episode.quiet_anchor is not None else episode.fired_mono
        gap = episode.first_output_mono - anchor
        self._emit("recovery_output_gap", episode=episode, duration=gap)
        if gap > HEALTHY_TARGET_SEC:
            self.count("gap_over_7s")
            self._emit("recovery_gap_over_target", level="warn", episode=episode, duration=gap)
        else:
            self.count("success")
        # Output confirmed: the episode is done. The silence ladder owns
        # inactivity again even if this playout later wedges; the
        # fallback_generation guard still allows no second fallback.
        self._finish(episode, "fallback_spoken")
        return True

    def fallback_failed(self, episode: Episode) -> None:
        if episode.first_output_mono is not None or episode.exit is not None:
            # The candidate already heard it (or the episode ended another
            # way): a later playout error is not a fallback failure.
            self._finish(episode, "fallback_spoken")
            return
        self.count("fallback_error")
        self._finish(episode, "fallback_failed")


def _usable_fallback(snapshot: Any) -> bool:
    if not isinstance(snapshot, dict):
        return False
    fallback = snapshot.get("fallback")
    return isinstance(fallback, str) and bool(fallback.strip())


async def supervise(coro: Awaitable[None], controller: RecoveryController,
                    token: int | None, first_output: asyncio.Event) -> None:
    """Run one watchdog monitor; its exit (any reason) retires its episode."""
    try:
        await coro
    finally:
        active = controller.active
        if (
            active is not None and active.token == token
            and not active.fallback_said and first_output.is_set()
        ):
            controller.resolved_by_audio(token)
        controller.release(token)


# ── M036 S14: streamed-tail recovery through this single owner ──────────────
#
# A0 streams a screening reply; when a hard veto truncates its tail AFTER a
# clean prefix was released, the reply's first audio already arrived and no
# watchdog episode exists. S14 (flag read in ``phone.py``) opens ONE tail
# episode on this same controller: the released prefix is left to drain on its
# exact handle (or is stopped through ``_cancel_handle`` if its playout stalls),
# then the ordinary quiet wait runs with the prefix-output end as a quiet
# anchor floor, and the live authorized snapshot is resolved. The coordinator
# speaks at most the one fallback this episode allows, sharing the watchdog's
# per-generation fallback claim. Nothing here speaks.

#: Named exits added by S14 (the inherited exits stay valid).
EXITS = EXITS | frozenset({
    "tail_no_handle", "tail_prefix_interrupted", "tail_superseded",
    "tail_already_recovered",
})
#: Prefix playout bound: a base allowance plus a reading-rate allowance for the
#: released characters, capped. Past it the exact handle is stopped.
TAIL_DRAIN_BASE_SEC = 4.0
TAIL_DRAIN_CHARS_PER_SEC = 8.0
TAIL_DRAIN_MAX_SEC = 30.0


class TailEpisode(Episode):
    """A recovery episode opened by a truncated streamed tail."""

    __slots__ = ("output_end", "reason", "action")

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.output_end: float | None = None
        self.reason: str | None = None
        self.action: str | None = None


def _tail_anchor(episode: Episode, verdict: str, anchor: float | None) -> float | None:
    """The later of the trustworthy speech end and the prefix-output end.

    Only a tail episode carries a prefix-output end; every other episode gets
    ``anchor`` back unchanged. Applied only to quiet verdicts, so it can never
    turn speech into quiet."""
    floor = getattr(episode, "output_end", None)
    if not isinstance(floor, (int, float)) or verdict not in {"quiet", "quiet_inferred", "no_words"}:
        return anchor
    return float(floor) if anchor is None or anchor < floor else anchor


def tail_drain_bound(prefix_chars: Any) -> float:
    chars = prefix_chars if isinstance(prefix_chars, int) and prefix_chars > 0 else 0
    return min(TAIL_DRAIN_MAX_SEC, TAIL_DRAIN_BASE_SEC + chars / TAIL_DRAIN_CHARS_PER_SEC)


def open_tail(controller: RecoveryController, *, generation: int, exchange: int,
              revision: int, snapshot: dict, reason: Any,
              action: Any) -> tuple[TailEpisode | None, int | None]:
    """Open the one tail episode for a truncated generation.

    Returns ``(episode, token)``, or ``(None, None)`` when disabled or another
    episode already owns the call (it keeps ownership; no second path)."""
    if not controller.enabled:
        return None, None
    if controller.active is not None:
        controller.count("tail_owned_by_active")
        controller._emit("tail_owned_by_active", episode=controller.active)
        return None, None
    controller._token += 1
    token = controller._token
    controller._armed = token
    episode = TailEpisode(
        token, generation, exchange, revision, snapshot.get("phase"),
        _usable_fallback(snapshot), controller._clock(),
    )
    episode.cause = "streamed_tail_truncated"
    episode.reason = reason if isinstance(reason, str) else None
    episode.action = action if isinstance(action, str) else None
    controller.active = episode
    controller.count("tail_eligible")
    controller._emit("tail_eligible", episode=episode, reason=episode.reason)
    return episode, token


async def prepare_tail(
    controller: RecoveryController, episode: TailEpisode, *, handle: Any,
    drain_bound: float, is_current: Callable[[], bool], speech_state: dict,
    speech_ended: asyncio.Event, live_snapshot: Callable[[], dict],
) -> dict | None:
    """Drain the released prefix, wait for real quiet, resolve the live action.

    Returns the CURRENT authorized snapshot, or ``None`` after a named exit."""
    started = controller._clock()
    wait = getattr(handle, "wait_for_playout", None)
    value = None
    try:
        value = wait() if callable(wait) else None
    except Exception:  # noqa: BLE001
        controller._finish(episode, "drain_failed")
        return None
    stopped = False
    if inspect.isawaitable(value):
        playout = asyncio.ensure_future(value)
        try:
            done, _ = await asyncio.wait({playout}, timeout=max(0.0, float(drain_bound)))
        finally:
            if not playout.done():
                playout.cancel()
            await asyncio.gather(playout, return_exceptions=True)
        if done:
            if playout.cancelled() or playout.exception() is not None:
                controller._finish(episode, "drain_failed")
                return None
        else:
            # The prefix playout stalled: stop that exact handle through the
            # established lifecycle (bounded, observed, counted per exchange).
            controller.count("tail_drain_timeout")
            controller._emit("tail_prefix_drain_timeout", level="warn", episode=episode,
                             duration=controller._clock() - started)
            if not is_current():
                controller._finish(episode, "superseded")
                return None
            if not await controller._cancel_handle(episode, handle):
                return None
            stopped = True
    if not is_current():
        controller._finish(episode, "superseded")
        return None
    if not stopped and getattr(handle, "interrupted", False) is True:
        # The candidate barged into the prefix: their turn owns what comes next.
        controller._finish(episode, "tail_prefix_interrupted")
        return None
    now = controller._clock()
    episode.output_end = now
    episode.fired_mono = now
    controller._emit("tail_prefix_drained", episode=episode, duration=now - started)
    verdict = await controller._await_quiet(
        episode, is_current=is_current, speech_state=speech_state,
        speech_ended=speech_ended,
    )
    if verdict is None:
        return None
    if not is_current():
        controller._finish(episode, "superseded")
        return None
    if not await _await_admission(
        controller, episode, own=handle, is_current=is_current,
        speech_state=speech_state, speech_ended=speech_ended,
    ):
        return None
    snapshot = live_snapshot()
    if not _usable_fallback(snapshot):
        controller.count("missing_objective")
        controller._finish(episode, "missing_objective")
        return None
    return snapshot


async def _await_admission(
    controller: RecoveryController, episode: Episode, *, own: Any,
    is_current: Callable[[], bool], speech_state: dict, speech_ended: asyncio.Event,
) -> bool:
    """M036 S21: while another admitted line holds the lease, keep waiting in
    the episode's OWN quiet wait (the same deadlines and named exits); no
    second loop or deadline. False = the episode ended (named exit)."""
    while controller.admission is not None and controller._admission_hold(
        episode, exempt=(own,),
    ):
        verdict = await controller._await_quiet(
            episode, is_current=is_current, speech_state=speech_state,
            speech_ended=speech_ended,
        )
        if verdict is None:
            return False
        if not is_current():
            controller._finish(episode, "superseded")
            return False
        if verdict == "forced":
            return True  # review N5: a forced release is never held
    return True


def report_tail_output(controller: RecoveryController, episode: Episode) -> None:
    """Tail-only output contract, logged apart from watchdog recovery.

    ``after_say`` emits the shared ``recovery_output_gap``/``success`` record
    for every episode; this adds the ``tail_`` record so dashboards can split
    tail recovery from watchdog recovery. Call it after ``after_say`` confirmed
    first output."""
    if not isinstance(episode, TailEpisode) or episode.first_output_mono is None:
        return
    anchor = episode.quiet_anchor if episode.quiet_anchor is not None else episode.fired_mono
    gap = episode.first_output_mono - anchor
    controller._emit("tail_recovery_output_gap", episode=episode, duration=gap)
    controller.count("tail_gap_over_7s" if gap > HEALTHY_TARGET_SEC else "tail_success")


# ── M036 lane B: sustained-speech yield recovery through this single owner ──
#
# ``phone_speech_yield`` stops an audible generated line when the candidate
# keeps talking over it (flag read there). The stopped line's owed question is
# handed to THIS controller as one ``speech_yield`` episode: the exact handle's
# drain is observed (bounded), then the ordinary quiet wait runs with the
# yield moment as its fire time. A candidate turn that commits supersedes the
# episode through the ordinary arm (its words take the interrupted-turn path);
# only when no turn arrives does the coordinator speak the one fallback the
# live authorized snapshot allows. Nothing here speaks.

EXITS = EXITS | frozenset({"yield_superseded", "yield_already_recovered", "yield_no_handle",
                           "yield_speech_held"})


def _words_since(speech_state: dict, since: float) -> bool:
    """True when any transcript (no text kept) arrived after ``since``."""
    stamp = speech_state.get("transcript_mono")
    return isinstance(stamp, (int, float)) and not isinstance(stamp, bool) and stamp > since


async def _await_wordless_end(
    controller: RecoveryController, episode: Episode, *, capped: float,
    is_current: Callable[[], bool], speech_state: dict, speech_ended: asyncio.Event,
) -> str | None:
    """The speech cap (or missing evidence) ran out and not ONE word was
    transcribed since the yield: a TV, babble, an open line or a stuck latch,
    not a candidate turn. Keep ownership instead of exiting silently: re-ask
    ``ACTION_BUDGET_SEC`` after the real speech end (first output inside the
    7 s target), or at the latest ``HARD_EXIT_SEC`` after the cap (the fault
    deadline). Any word that arrives meanwhile hands the turn back to the
    candidate (silent exit). Returns ``"quiet"`` / ``"forced"`` or None."""
    controller.count("yield_no_words_cap")
    controller._emit("yield_no_words_past_cap", level="warn", episode=episode,
                     duration=capped - episode.fired_mono)
    anchor: float | None = None
    while True:
        if not is_current():
            controller._finish(episode, "superseded")
            return None
        now = controller._clock()
        if _words_since(speech_state, episode.fired_mono):
            controller.count("yield_speech_held")
            controller._finish(episode, "yield_speech_held")
            return None
        if controller.turns_in_flight > 0:
            anchor = None
            if now - capped >= HARD_EXIT_SEC:
                controller._finish(episode, "turn_unresolved")
                return None
        elif speech_state.get("value"):
            anchor = None
            if now - capped >= HARD_EXIT_SEC:
                controller.count("forced_no_words_deadline")
                controller._emit("forced_release", level="warn", episode=episode,
                                 reason="speech_cap", duration=now - episode.fired_mono)
                episode.quiet_anchor = capped
                episode.quiet_mono = now
                return "forced"
        else:
            if anchor is None:
                # The latch was set at the cap, so a speech end stamped since
                # is this noise's real end; anything older is stale.
                ended = speech_state.get("ended_mono")
                anchor = (float(ended) if isinstance(ended, (int, float))
                          and not isinstance(ended, bool) and ended >= capped - POLL_SEC
                          else now)
            if now >= min(anchor + ACTION_BUDGET_SEC, capped + HARD_EXIT_SEC):
                episode.quiet_anchor = anchor
                episode.quiet_mono = now
                controller._emit("defer_released", episode=episode,
                                 duration=now - episode.fired_mono)
                return "quiet"
        await controller._poll(speech_ended, None)


class YieldEpisode(TailEpisode):
    """A recovery episode opened by a sustained-speech yield."""


def open_yield(controller: RecoveryController, *, generation: int, exchange: int,
               revision: int, snapshot: dict) -> tuple[YieldEpisode | None, int | None]:
    """Open the one yield episode, or ``(None, None)`` when disabled or another
    episode already owns the call (it keeps ownership; no second path)."""
    if not controller.enabled:
        return None, None
    if controller.active is not None:
        controller.count("yield_owned_by_active")
        controller._emit("yield_owned_by_active", episode=controller.active)
        return None, None
    controller._token += 1
    token = controller._token
    controller._armed = token
    episode = YieldEpisode(
        token, generation, exchange, revision, snapshot.get("phase"),
        _usable_fallback(snapshot), controller._clock(),
    )
    episode.cause = "speech_yield"
    controller.active = episode
    controller.count("yield_eligible")
    controller._emit("yield_eligible", episode=episode)
    return episode, token


async def prepare_yield(
    controller: RecoveryController, episode: YieldEpisode, *, handle: Any,
    is_current: Callable[[], bool], speech_state: dict, speech_ended: asyncio.Event,
    live_snapshot: Callable[[], dict],
) -> dict | None:
    """Observe the stopped handle's drain, wait for real quiet, resolve the
    live action. Returns the CURRENT authorized snapshot or ``None`` after a
    named exit. Unlike a tail episode, an interrupted handle is the expected
    state here (the yield stopped it), not a hand-off to the candidate."""
    started = controller._clock()
    wait = getattr(handle, "wait_for_playout", None)
    try:
        value = wait() if callable(wait) else None
    except Exception:  # noqa: BLE001
        controller._finish(episode, "drain_failed")
        return None
    if inspect.isawaitable(value):
        drain = asyncio.ensure_future(value)
        done, _ = await asyncio.wait({drain}, timeout=DRAIN_WAIT_SEC)
        if done:
            if drain.cancelled() or drain.exception() is not None:
                controller._finish(episode, "drain_failed")
                return None
            controller._emit("drain_confirmed", episode=episode,
                             duration=controller._clock() - started)
        else:
            # Not proof the handle stopped: the quiet wait keeps observing it.
            episode.drain_task = drain
            controller.count("drain_timeout")
            controller._emit("drain_timeout_observing", level="warn", episode=episode,
                             duration=controller._clock() - started)
    if not is_current():
        controller._finish(episode, "superseded")
        return None
    # A yield means the candidate is talking: "no words yet" is never proof of
    # noise while a FRESH local inference still hears speech (finals-only STT
    # can go 30 s without a final in a monologue). The same rule S03's v4
    # profile applies; restored right after this episode's wait.
    finals_only = controller.finals_only_stt
    controller.finals_only_stt = True
    try:
        verdict = await controller._await_quiet(
            episode, is_current=is_current, speech_state=speech_state,
            speech_ended=speech_ended,
        )
    finally:
        controller.finals_only_stt = finals_only
    if verdict is None:
        return None
    if verdict == "forced" and speech_state.get("value"):
        # The speech cap (or missing evidence) ran out while the candidate
        # is still flagged speaking. A yield exists so the bot stops talking
        # over them: while words were transcribed since the yield (a real
        # monologue) it never speaks over them now; their turn owns the reply.
        if _words_since(speech_state, episode.fired_mono):
            controller.count("yield_speech_held")
            controller._finish(episode, "yield_speech_held")
            return None
        # No word at all since the yield: noise or a stuck latch. A silent
        # exit here would leave the owed question unasked (dead air).
        verdict = await _await_wordless_end(
            controller, episode, capped=controller._clock(), is_current=is_current,
            speech_state=speech_state, speech_ended=speech_ended,
        )
        if verdict is None:
            return None
    if not is_current():
        controller._finish(episode, "superseded")
        return None
    if not await _await_admission(
        controller, episode, own=handle, is_current=is_current,
        speech_state=speech_state, speech_ended=speech_ended,
    ):
        return None
    snapshot = live_snapshot()
    if not _usable_fallback(snapshot):
        controller.count("missing_objective")
        controller._finish(episode, "missing_objective")
        return None
    return snapshot


# ── bundle integration: bounded playout once output has started ───────────
#: Bundle review B (major): S02 bounds "no first TTS frame" only. Once a frame
#: exists nothing bounded a playout that then wedges (Bulbul v4's in-band
#: frame-before-output stall, delegated here by S10), and the gate / pre-loop
#: lines had no watchdog at all. With S02 ON, every such line's playout is
#: bounded by a base allowance plus a slow reading-rate allowance for its
#: text, capped; past it the exact handle is force-stopped and the caller
#: takes its named exit. Generous on purpose: a healthy line never meets it.
PLAYOUT_STALL_BASE_SEC = 8.0
PLAYOUT_STALL_CHARS_PER_SEC = 8.0
PLAYOUT_STALL_MAX_SEC = 60.0


def playout_stall_bound(text: Any) -> float:
    """Seconds a started line may take to finish playing before it is a stall."""
    chars = len(text) if isinstance(text, str) else 0
    return min(PLAYOUT_STALL_MAX_SEC, PLAYOUT_STALL_BASE_SEC + chars / PLAYOUT_STALL_CHARS_PER_SEC)

