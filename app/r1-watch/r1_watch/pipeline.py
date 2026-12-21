"""One call's analysis core: Recall messages in, rule episodes, stills and map writes out.

Synchronous and single-threaded by design: the live session runs it on its own worker thread, and
``tools/replay.py`` runs the very same object over a recorded folder. It does no network I/O; every
result goes to ``sink`` as a ``MapOut``, ``FlagOut`` or ``StillOut``.

Times: every rule time is Recall's absolute clock (``data.data.timestamp.absolute``). ``wall_ms``
is used only for the lag measurement and the 10 s stale rule.
"""

from __future__ import annotations

import base64
import binascii
import dataclasses
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from .aftercheck import AfterCheckResult, AfterChecks, CallView
from .capture import CallCapture
from .continuity import FACE_SLOT_MS, EmbedCache, IdentityCfg, IdentityHub, RejoinDecision, threshold_map
from .contracts import STILL_RULE_IDS, BindInfo, RuleSettings, SpokenIntervention, parse_iso_ms
from .engines import AnalysisPool
from .identity import BotCorrection, CandidateTracker, MapWrite, Reclassified, UnclearChange, is_proof_face
from .log import log as _presence_log
from .media import (
    STALE_MS,
    DecodedFrame,
    DecoderFactory,
    LatestSlot,
    Percentiles,
    ResolutionStats,
    VideoDecoder,
    lag_ms,
)
from .observations import PRESENCE_CONF, FaceSample, is_present
from .presence import IdentityState, PresenceClock, PresenceOut, PresenceTracker
from .rules import (
    CAMERA_GAP_MS,
    FULL_SAMPLE_INTERVAL_MS,
    Baseline,
    Episode,
    EyesAwayRule,
    FaceAbsentRule,
    FacesMultipleRule,
    HeadTurnedRule,
    IdFactory,
    LipMovementRule,
    LiveLipRule,
    OtherSpeechRule,
    PresenceAbsentRule,
    RuleEvent,
    StillFaceRule,
    TimedSample,
    new_detection_id,
)
from .stills import StillEncoder, StillRing
from .vad import Answer, AudioFeeder, SpeechEvent, VadModel, VoicedRun

ACCEPTED_EVENTS = frozenset(
    {
        "video_separate_h264.data",
        "audio_separate_raw.data",
        "participant_events.join",
        "participant_events.leave",
        "participant_events.screenshare_on",
        "participant_events.screenshare_off",
    }
)
CROP_INTERVAL_MS = 200  # up to 5 face crops a second while the candidate speaks
SAMPLE_BUFFER_MS = 15 * 60_000
ANSWER_SETTLE_MS = 3_000
MAX_EPISODES_PER_RULE = 50
MAX_PARTICIPANTS = 32
MAX_B64_CHARS = 6 * 1024 * 1024
SHARE_FRAME_MS = 2_000
TICK_MEDIA_MS = 200
#: PR 4: presence episode ids kept per socket (``f"{epoch}-{n}"``, n = 1..1000); past it the
#: state still moves, without an id or a still
MAX_PRESENCE_EPISODES = 1000
#: PR 4: presence stills per socket (one per episode, nearest start + 1.0 s)
MAX_PRESENCE_STILLS = 200
PRESENCE_STILL_OFFSET_MS = 1_000
#: the ring keeps one still a second: half a second past the target, the nearest one is there
PRESENCE_STILL_WAIT_MS = 500
#: the API's episode pattern is ``^[0-9]{1,6}-[0-9]{1,6}$``
MAX_EPISODE_EPOCH = 999_999
#: PR 4: a presence check is shed (counted skipped) when the frame in hand is this much later than
#: the call's smallest lag so far (Recall's clock against ours, skew cancelled): the call is behind
PRESENCE_SHED_LAG_MS = 500
#: vision bundle: a scene frame is not taken while the call is this much behind its smallest lag
#: (notes are shed before presence checks, whose threshold is PRESENCE_SHED_LAG_MS)
SCENE_SHED_LAG_MS = 250


@dataclass(frozen=True)
class MapOut:
    write: MapWrite


@dataclass(frozen=True)
class FlagOut:
    kind: str  # start | end | complete
    episode: Episode
    settings: RuleSettings


@dataclass(frozen=True)
class StillOut:
    detection_id: str
    n: int
    jpeg: bytes


@dataclass(frozen=True)
class AfterCheckOut:
    result: AfterCheckResult


@dataclass(frozen=True)
class PresenceStillOut:
    """PR 4: the one still of a presence episode (never a flag still, never the outbox)."""

    episode: str
    jpeg: bytes


#: PresenceOut (slice 1) is made only when the bind says ``presence: true``; PresenceStillOut
#: (PR 4) only in presence-sample mode with the bind's ``capture``.
Output = MapOut | FlagOut | StillOut | AfterCheckOut | PresenceOut | PresenceStillOut


#: A1 review M2: failures of the new identity code before it is switched off for the call
LIVE_ERRORS_MAX = 3
#: A1 (W-N1): ``identity_stats`` is at most this long as Postgres prints it (A0's 0224 check)
IDENTITY_STATS_MAX_BYTES = 4096


def _jsonb_text_bytes(value: object) -> int:
    """The length of ``value`` as ``jsonb::text`` prints it (a space after every ``:`` and ``,``)."""
    import json

    return len(json.dumps(value, separators=(", ", ": "), ensure_ascii=False).encode("utf-8"))


def bounded_identity_stats(stats: dict[str, object]) -> dict[str, object]:
    """Numbers rounded to 0.01, and the oldest timeline buckets dropped until the object fits."""
    out: dict[str, object] = {}
    for key, value in stats.items():
        if isinstance(value, float):
            value = round(value, 2)
        out[key] = value
    while _jsonb_text_bytes(out) > IDENTITY_STATS_MAX_BYTES:
        rows = [k for k in ("timeline_voice", "timeline_face") if out.get(k)]
        if not rows:
            break
        longest = max(rows, key=lambda k: len(out[k]))  # type: ignore[arg-type]
        out[longest] = list(out[longest])[1:]  # type: ignore[call-overload]
        if not out[longest]:
            del out[longest]
    return out


@dataclass
class PipelineDeps:
    vad: VadModel
    face_pool: AnalysisPool | None = None
    decoder_factory: DecoderFactory | None = None
    still_encoder: StillEncoder | None = None
    ids: IdFactory = new_detection_id
    analysis_timeout_s: float = 0.25
    #: identity engines (task B2): None = that engine is off for this call
    voice_embedder: Any = None
    face_embedder: Any = None
    face_cropper: Any = None
    voice_engine_word: str = "none"
    #: the temporary capture writer (design 1.3); None = no capture for this call
    capture: CallCapture | None = None
    #: the evaluation capture (staff-trial calls with ``capture: true`` only; ``evalcap.py``)
    eval_capture: Any = None
    #: evaluation only (``tools/replay.py``): every whole-frame sample of a watched camera is shown
    #: to this hook as (participant id, frame, excluded word) - the vision-AI engine's input
    frame_tap: Any = None
    #: PR 4: the presence-sample spacing (ms) when R1_WATCH_PRESENCE_SAMPLES is on; None = off
    presence_sample_ms: int | None = None
    #: Lexy identity speaks (A1): ``R1_WATCH_IDENTITY_LIVE`` and ``R1_WATCH_VOICE_ENROL_GUARDED``
    #: (``off|log|on``). Both ``off`` (the default) = today's pipeline exactly.
    identity_live: str = "off"
    voice_enrol_guarded: str = "off"


@dataclass
class _Stream:
    decoder: VideoDecoder
    slot: LatestSlot = field(default_factory=LatestSlot)
    last_t: int | None = None
    frames: int = 0
    #: M8: not an analysis target right now; the decoder waits for the next IDR when it becomes one
    paused: bool = False


class _Participant:
    def __init__(self, pid: int, is_host: bool | None) -> None:
        self.pid = pid
        self.is_host = is_host is True
        self.streams: dict[str, _Stream] = {}
        self.feeder: AudioFeeder | None = None
        self.share_on = False
        self.share_frame_t: int | None = None
        self.last_full_count = 0
        self.last_box: tuple[int, int, int, int] | None = None
        self.last_full_t: int | None = None
        self.last_any_t: int | None = None
        self.samples: deque[TimedSample] = deque(maxlen=6000)
        self.baseline: Baseline | None = None
        self.pending: list[Answer] = []
        self.visual: dict[str, Any] = {}
        self.other: OtherSpeechRule | None = None
        self.ring = StillRing()
        self.cam_last_t: int | None = None
        self.runs: deque[VoicedRun] = deque(maxlen=2048)
        self.answers: deque[Answer] = deque(maxlen=256)
        #: PR 4: the presence-only absence rule (kept OUTSIDE ``visual``: no flag, no cap, no still)
        self.presence_rule: PresenceAbsentRule | None = None
        self.last_presence_t: int | None = None
        #: PR 4: (episode id, target media time) of the presence still still to pick
        self.presence_still: tuple[str, int] | None = None


class CallPipeline:
    def __init__(self, bind: BindInfo, deps: PipelineDeps, sink: Callable[[Output], None]) -> None:
        self.bind = bind
        self.deps = deps
        self._sink = sink
        self.tracker = CandidateTracker()
        self.tracker.load_map(bind.candidate_map)
        #: tracker outputs made before the first message (no media time yet to stamp them with)
        self._early: list[object] = []
        self._early = self.tracker.set_bot_participant(bind.bot_participant_id, 0)
        # A candidate established before this socket means the live baselines (memory only) are
        # gone: enrol=restarted, a new baseline for live hints, rejoin decisions left open.
        restarted = any(row.role == "candidate" for row in bind.candidate_map)
        # A1 (W-0): the ONLY place a hub is built with ``live=True``. ``on``: the live hub is the
        # call's hub. ``log``: today's hub stays the call's hub and a live "shadow" hub runs beside it,
        # its episodes only counted. No identity block in the first bind, or the switch off: today's
        # hub alone. The choice is fixed for this socket (like the scene), from the first bind.
        live_mode = deps.identity_live if bind.identity is not None and deps.identity_live in ("log", "on") else "off"
        self.identity_mode = live_mode
        #: A1 review M2: exceptions caught in the new identity code (the summary line carries it)
        self.identity_errors = 0
        #: a session rolls back at most once: set on entry to ``_rollback_identity``, never cleared
        self._rollback_started = False
        #: A1 review S1: one embedding pass in ``log`` (the shadow takes the call's hub's vectors)
        self._embed_cache = EmbedCache() if live_mode == "log" else None
        #: A1 review M4: detection ids of the candidate's episodes whose open the live hub noted
        self._noted: dict[str, str] = {}
        self._live_cid: int | None = None
        self.identity_cfg: IdentityCfg | None = None
        if live_mode != "off":
            assert bind.identity is not None
            self.identity_cfg = IdentityCfg(
                rule=bind.identity.rule,
                face=bind.identity.face,
                voice=bind.identity.voice,
                lips=bind.identity.lips,
                enrol=deps.voice_enrol_guarded,
            )
        self.identity = self._new_hub(live_mode == "on", restarted)
        #: A1 ``log``: the live hub whose outputs are discarded (numbers only)
        self.shadow: IdentityHub | None = self._new_hub(True, restarted) if live_mode == "log" else None
        #: the live hub of this socket (the call's hub in ``on``, the shadow in ``log``), else None
        self.live_hub: IdentityHub | None = self.identity if live_mode == "on" else self.shadow
        #: A1 W-L1: the live lip rule (no flag), only with a live hub and the bind's lips mode on
        self.live_lips: LiveLipRule | None = (
            LiveLipRule(self.identity_cfg.rule) if self.identity_cfg is not None and self.identity_cfg.lips != "off" else None
        )
        self.shadow_eps = {"face": 0, "voice": 0, "lips": 0}
        self._identity_state: IdentityState | None = None
        if self.tracker.candidate_id is not None:
            for hub in self._hubs():
                hub.set_candidate(self.tracker.candidate_id, None)
        self._live_cid = self.tracker.candidate_id
        self.after = AfterChecks()
        self._interviewer_runs: deque[VoicedRun] = deque(maxlen=1024)
        self.capture = deps.capture if bind.video else None
        if self.capture is not None:
            for row in bind.candidate_map:  # the map from before this socket (a reconnect)
                self.capture.role(row.participant_id, row.role, row.at_ms)
        self._people: dict[int, _Participant] = {}
        self._interviewer: AudioFeeder | None = None
        self._interviewer_last_run_end: int | None = None
        self.media_now: int | None = None
        # M7: the per-rule cap counts the booking's earlier sockets too when the API says how many
        # flags it already holds (PROPOSED bind ``rule_counts``); without it each socket starts at 0
        self._episodes: dict[str, int] = dict(bind.rule_counts)
        self._capped: set[str] = set()
        self._unclear: Episode | None = None
        #: slice 1 (Lexy camera truth): fed from the existing samples, read only when bind.presence
        self.presence = PresenceTracker()
        self.presence_errors = 0
        self._presence_error_ms: int | None = None
        #: PR 4 (presence samples): counters for the per-call summary, and the rule's clock anchor
        self.presence_clock = PresenceClock()
        self.presence_samples = 0
        self.presence_skipped = 0
        self.presence_busy_ms = 0
        self.presence_episodes = 0
        self.presence_stills = 0
        #: PR 4: the presence block and spacing the open rules were made for (a change closes them)
        self._presence_key: tuple[object, int] | None = None
        #: PR 4: presence samples were on at some point of this socket (for the summary line)
        self.presence_fast_seen = False
        #: PR 4: the smallest frame lag seen (the load-shedding baseline)
        self._lag_floor: int | None = None
        #: vision bundle: the scene-note worker's tap (``scene_notes.SceneTap``), set by the session
        #: only when the worker runs for this socket. None = nothing here changes.
        self.scene_tap: Any = None
        self.scene_errors = 0
        self._scene_error_ms: int | None = None
        # health counters
        self.frames_decoded = 0
        self.frames_analysed = 0
        self.frames_skipped = 0
        #: M8: video messages of people who are not analysis targets (never decoded)
        self.frames_not_watched = 0
        self.max_gap_ms = 0
        self.lags = Percentiles()
        self.resolution = ResolutionStats()
        self.first_live_frame_ms: int | None = None
        self.busy_ms = 0
        self.invalid_messages = 0
        self.stale_frames = 0
        self._last_tick_media: int | None = None
        #: the face probe while the bot's id is unknown (identity summary only, not health keys)
        self.probe_samples = 0
        self.probe_faces = 0
        #: the tallest probed frame and the tallest detected face in it (source pixels): they say
        #: why a real person was not proved (a small source, a small face)
        self.probe_src_px = 0
        self.probe_face_px = 0
        self._webcam_seen: set[int] = set()
        self._audio_seen: set[int] = set()

    # ── A1: the live identity hub (W-0) ─────────────────────────────────

    def _new_hub(self, live: bool, restarted: bool) -> IdentityHub:
        if not live:
            return IdentityHub(
                threshold_map(self.bind.rules),
                self.deps.ids,
                voice_embedder=self.deps.voice_embedder,
                face_embedder=self.deps.face_embedder,
                face_cropper=self.deps.face_cropper,
                restarted=restarted,
                video=self.bind.video,
                engine_word=self.deps.voice_engine_word,
                embed_cache=self._embed_cache,
            )
        cfg = self.identity_cfg
        assert cfg is not None
        fast_face = cfg.face != "off"
        # the shadow (``log``) never shares the call's detection ids: its episodes are only counted
        ids = self.deps.ids if self.identity_mode == "on" else (lambda: "shadow")
        return IdentityHub(
            threshold_map(self.bind.rules),
            ids,
            voice_embedder=self.deps.voice_embedder,
            face_embedder=self.deps.face_embedder,
            face_cropper=self.deps.face_cropper,
            restarted=restarted,
            video=self.bind.video,
            engine_word=self.deps.voice_engine_word,
            face_slot_ms=int(cfg.rule.face_slot_ms) if fast_face else FACE_SLOT_MS,
            face_enrol_slot_ms=int(cfg.rule.face_enrol_slot_ms) if fast_face else None,
            live=True,
            identity_cfg=cfg,
            embed_cache=self._embed_cache,
        )

    def _stop_live_identity(self) -> None:
        """A1 rollback: no live hub, no shadow, no live lip rule, no identity object from here on."""
        now = self.media_now or 0
        outs: list[object] = []
        if self.identity_mode == "on":
            outs = list(self.identity.stop_live(now))
            self._rollback_voice_checks(outs)
        self.identity_mode = "off"
        self._drop_live_extras()
        if self.shadow is not None:
            self.shadow.drop_templates()
        self.shadow = None
        # emitted with no live hub left, so no live-guarded call runs (nothing can re-enter)
        self._emit_rollback_ends(outs)

    def _rollback_voice_checks(self, ends: list[object]) -> None:
        """The live voice checks of each rollback end's span, as ``_with_voice_checks`` adds them,
        read directly (never through ``_live``, so nothing can re-enter the rollback). The start's
        numbers go first: an end never claims checks nobody measured for its span; a failed read
        is counted and the end goes out without them."""
        for ev in ends:
            if isinstance(ev, RuleEvent):
                ep = ev.episode
                try:
                    ep.measured = {k: v for k, v in ep.measured.items() if not k.startswith("vc_")}
                    extra = self.identity.voice_checks_in(ep.started_ms, ep.ended_ms if ep.ended_ms is not None else ep.started_ms)
                except Exception:  # noqa: BLE001 - numbers only; the end still goes out
                    self.identity_errors += 1
                    extra = {}
                if extra:
                    ep.measured = {**ep.measured, **extra}

    def _emit_rollback_ends(self, ends: list[object]) -> None:
        """The rollback's episode ends, once; a failure is counted and never stops the call."""
        if ends and self.media_now is not None:
            try:
                self._emit_identity(ends)
            except Exception:  # noqa: BLE001 - see the docstring
                self.identity_errors += 1

    def _drop_live_extras(self) -> None:
        """The parts of the new identity code that cannot fail: no live hub, shadow, lip rule or
        identity object from here on, and no embedding cache (review R4)."""
        self.identity_mode = "off"
        self.live_hub = None
        self.live_lips = None
        self._identity_state = None
        self.presence.identity = None
        if self._embed_cache is not None:
            self._embed_cache.clear()
            self._embed_cache = None
        self.identity._cache = None

    def _rollback_identity(self) -> None:
        """Review R1/R2: the rollback can never stop the call. If ``stop_live`` fails, the call's hub
        is forced back to today's rules (``force_today``, which still ends an open live episode as
        ``superseded``; those ends are emitted once the extras are dropped). Review R3: a
        rollback in ``on`` while the bind still carries the block posts ONE last identity object
        (every word ``unknown``, ``tmpl`` off, the same episode numbers), urgently, then none."""
        if self._rollback_started:
            return  # at most one rollback per session: a nested or later call does nothing
        self._rollback_started = True
        was_on = self.identity_mode == "on"
        last = self._identity_state
        try:
            self._stop_live_identity()
        except Exception:  # noqa: BLE001 - see the docstring
            self.identity_errors += 1
            self.shadow = None
            closed: list[object] = []
            failures = getattr(self.identity, "teardown_failures", 0)
            try:
                # the open live episode ends (``superseded``) as in ``_stop_live_identity``
                closed = list(self.identity.force_today(self.media_now or 0))
            except Exception:  # noqa: BLE001
                self.identity.live = False
                self.identity.voice_rule = self.identity.face_rule = None
            self.identity_errors += max(0, getattr(self.identity, "teardown_failures", 0) - failures)
            if was_on:
                self._rollback_voice_checks(closed)
            try:
                self._drop_live_extras()
            except Exception:  # noqa: BLE001 - a third fault: live identity still ends here, by hand
                self.identity_errors += 1
                self.identity_mode = "off"
                self.live_hub = None
                self.live_lips = None
                self._identity_state = None
                self.presence.identity = None
            self._emit_rollback_ends(closed)
        if was_on and self.bind.identity is not None and self.bind.presence and self.media_now is not None:
            final = IdentityState(
                face="unknown",
                voice="unknown",
                lips="unknown",
                tmpl="off",
                fe=0 if last is None else last.fe,
                ve=0 if last is None else last.ve,
                le=0 if last is None else last.le,
                final=True,
            )
            self._emit_presence(0, lambda: self.presence.identity_update(final, urgent=True))
            self.presence.identity = None  # later presence outs carry no identity

    def _live(self, fn: Callable[..., Any], *args: Any) -> Any:
        """A1 review M2: every shadow-only or live-only call goes through here. An exception is
        counted and swallowed, so today's path (presence, after-checks, flags) always goes on; after
        ``LIVE_ERRORS_MAX`` the new identity code is switched off for the call (today's hub stays)."""
        if self.live_hub is None:
            return None
        try:
            return fn(*args)
        except Exception:  # noqa: BLE001 - new code must never stop today's analysis
            self.identity_errors += 1
            if self.identity_errors >= LIVE_ERRORS_MAX:
                self._live_failed()
            return None

    def _hub(self, fn: Callable[..., list[object]], *args: Any) -> list[object]:
        """A call on the call's own hub: guarded only while that hub is the live one (``on``)."""
        if not self.identity.live:
            return fn(*args)
        got = self._live(fn, *args)
        return got if isinstance(got, list) else []

    def _live_failed(self) -> None:
        _presence_log.warn("r1_watch_presence", phase="identity_off_errors", errors=self.identity_errors)
        self._rollback_identity()

    def _candidate_changed(self, pid: int | None) -> None:
        """A1 review M4: a new candidate participant (bot correction, rejoin): what was noted and
        seen of the previous one goes, and the live lip rule starts again."""
        if pid == self._live_cid:
            return
        self._live_cid = pid
        hub = self.live_hub
        if self.live_lips is not None:
            # the reset's ``gone`` edge is not noted in the hub on purpose: forget_visual below
            # drops the old person's lip span (open or not) with the rest of their notes
            self.live_lips.reset(self.media_now or 0)
        if hub is not None:
            hub.forget_visual()
        self._noted.clear()

    def _note_rule_event(self, ev: RuleEvent) -> None:
        """A1 (W-V1) and review M4: the live hub learns when the candidate's ``faces_multiple`` and
        ``face_absent`` episodes open, and every close of one it noted, by detection id (the close
        may come after the participant stopped being the candidate)."""
        hub = self.live_hub
        ep = ev.episode
        if hub is None or ep.rule_id not in ("faces_multiple", "face_absent"):
            return
        opened = ev.kind in ("start", "complete") and ep.participant_id is not None and ep.participant_id == self.tracker.candidate_id
        if opened:
            hub.note_episode(ep.rule_id, ep.started_ms, True, ep.detection_id)
            self._noted[ep.detection_id] = ep.rule_id
            while len(self._noted) > 64:
                del self._noted[next(iter(self._noted))]
        if ev.kind in ("end", "complete") and ep.detection_id in self._noted:
            del self._noted[ep.detection_id]
            hub.note_episode(ep.rule_id, ep.ended_ms if ep.ended_ms is not None else ep.started_ms, False, ep.detection_id)

    def _hubs(self) -> list[IdentityHub]:
        return [self.identity] if self.shadow is None else [self.identity, self.shadow]

    def _shadow_outs(self, outputs: list[object]) -> None:
        """``log``: the shadow's outputs are never published; its episode starts are counted."""
        for out in outputs:
            if isinstance(out, RuleEvent) and out.kind in ("start", "complete"):
                kind = "voice" if out.episode.rule_id == "voice_mismatch" else "face" if out.episode.rule_id == "face_mismatch" else None
                if kind is not None:
                    self.shadow_eps[kind] += 1

    def _candidate_video_t(self) -> int | None:
        cid = self.tracker.candidate_id
        person = self._people.get(cid) if cid is not None else None
        return person.last_any_t if person is not None else None

    def _live_identity_tick(self, now: int, wall_ms: int) -> None:
        """A1: the live lip rule's step and the identity state for the presence post."""
        hub = self.live_hub
        if hub is None:
            return
        lips = self.live_lips
        cid = self.tracker.candidate_id
        person = self._people.get(cid) if cid is not None else None
        if lips is not None and person is not None and lips.audio_t is not None and person.last_any_t is not None:
            upto = min(lips.audio_t, person.last_any_t, now)
            camera_on = person.cam_last_t is not None and now - person.cam_last_t <= CAMERA_GAP_MS
            edge = lips.evaluate(upto, camera_on)
            if edge == "open":
                hub.note_episode("lips", upto, True)
                if self.identity_mode == "log":
                    self.shadow_eps["lips"] += 1
            elif edge is not None:
                hub.note_episode("lips", upto, False)
        if self.identity_mode != "on" or not self.bind.presence:
            return
        state = IdentityState(
            face=hub.face_word(),
            voice=hub.voice_word(now),
            lips="unknown" if lips is None else lips.word,
            tmpl=hub.tmpl_word(now),
            fe=hub.face_eps,
            ve=hub.voice_eps,
            le=0 if lips is None else lips.episodes,
            vn=hub.voice_evidence(),
            ln=0 if lips is None or not lips.open else lips.evidence,
        )
        if state != self._identity_state:
            self._identity_state = state
            self._emit_presence(wall_ms, lambda: self.presence.identity_update(state))

    def _with_voice_checks(self, ep: Episode, t_ms: int) -> None:
        """A1 (W-N1), ``on`` only: the live hub's voice checks inside a flag's span, as numbers."""
        if self.identity_mode == "on" and self.live_hub is not None:
            end = ep.ended_ms if ep.ended_ms is not None else t_ms
            extra = self._live(self.live_hub.voice_checks_in, ep.started_ms, end)
            if extra:
                ep.measured = {**ep.measured, **extra}

    def identity_stats(self) -> dict[str, object] | None:
        """W-N1: the live hub's numbers for health, or None (no live hub: nothing is sent)."""
        hub = self.live_hub
        if hub is None:
            return None
        now = self.media_now or 0
        stats = hub.stats(now)
        lips = self.live_lips
        stats["ep_lips_n"] = 0 if lips is None else lips.episodes
        stats["ep_lips_s"] = 0 if lips is None else round(lips.open_ms(now) / 1000, 1)
        if self.identity_mode == "log":
            stats["shadow_face_n"] = self.shadow_eps["face"]
            stats["shadow_voice_n"] = self.shadow_eps["voice"]
            stats["shadow_lips_n"] = self.shadow_eps["lips"]
        return bounded_identity_stats(stats)

    # ── bind updates ────────────────────────────────────────────────────

    def update_bind(self, bind: BindInfo) -> None:
        """A re-bind (every 30 s for the whole socket): the bot's id may arrive now (H2), same rules.

        A1 rollback: a re-bind without the identity block (the API modes went off) returns this
        socket to today's hub for good (a later block does not bring the live hub back)."""
        self.bind = bind
        if bind.identity is None and self.identity_mode != "off":
            try:
                self._rollback_identity()  # review R1: guarded; the bot id below is applied either way
            except Exception:  # noqa: BLE001 - a rollback fault must never stop a re-bind on the worker thread
                self.identity_errors += 1
        known_before = self.tracker.bot_participant_id
        outputs = self.tracker.set_bot_participant(bind.bot_participant_id, self.media_now or 0)
        if self.media_now is None:
            self._early.extend(outputs)
        else:
            self._emit_tracker(outputs)
            bot = self.tracker.bot_participant_id
            if bot is not None and bot != known_before and bot in self._people:
                # whatever was kept for the bot as a participant (decoder, audio feeder) goes
                self._drop_person(bot, self.media_now, "not_candidate")

    def _emit_early(self) -> None:
        if not self._early or self.media_now is None:
            return
        early, self._early = self._early, []
        t = self.media_now
        self._emit_tracker([dataclasses.replace(o, at_ms=t) if isinstance(o, MapWrite) else o for o in early])

    def _rule(self, rule_id: str) -> RuleSettings | None:
        """An enabled rule's settings. A rule set to ``vlm`` or ``pb_vlm_confirm`` runs its
        purpose-built engine live (the vision AI is used in the evaluation and after the call;
        ``vlm_live_fallbacks`` counts the rules this applied to)."""
        settings = self.bind.rules.get(rule_id)
        return settings if settings is not None and settings.enabled else None

    @property
    def vlm_live_fallbacks(self) -> int:
        return sum(1 for s in self.bind.rules.values() if s.enabled and s.engine in ("vlm", "pb_vlm_confirm"))

    @property
    def presence_fast_ms(self) -> int | None:
        """PR 4: the presence-sample spacing in force, or None (step 1 exactly). On only when the
        watcher's setting is on AND the bind says ``presence: true`` AND carries ``face_every_time``.
        The spacing is the slowest of the setting, bind's ``presence_ms`` and the rule's
        ``interval_ms``, and the rule is run at that spacing (its coverage counts real samples)."""
        fet = self.bind.face_every_time
        ms = self.deps.presence_sample_ms
        if ms is None or fet is None or not self.bind.presence or not self.bind.video:
            return None
        return max(ms, fet.presence_ms, fet.rule.interval_ms)

    # ── messages ────────────────────────────────────────────────────────

    def handle(self, msg: Mapping[str, Any], wall_ms: int) -> str | None:
        """Process one Recall message. Returns ``bot_mismatch`` when the socket must close."""
        event = msg.get("event") if isinstance(msg, Mapping) else None
        if event not in ACCEPTED_EVENTS:
            self.invalid_messages += 1
            return None
        data = msg.get("data")
        if not isinstance(data, Mapping):
            self.invalid_messages += 1
            return None
        bot = data.get("bot")
        bot_id = bot.get("id") if isinstance(bot, Mapping) else None
        if not isinstance(bot_id, str):
            self.invalid_messages += 1
            return None
        if bot_id.lower() != self.bind.recall_bot_id:
            return "bot_mismatch"
        inner = data.get("data")
        if not isinstance(inner, Mapping):
            self.invalid_messages += 1
            return None
        participant = inner.get("participant")
        pid = participant.get("id") if isinstance(participant, Mapping) else None
        if isinstance(pid, bool) or not isinstance(pid, int) or pid < 0:
            pid = None
        is_host = participant.get("is_host") if isinstance(participant, Mapping) else None
        is_bot = participant.get("is_bot") if isinstance(participant, Mapping) else None
        ts = inner.get("timestamp")
        t_ms = parse_iso_ms(ts.get("absolute")) if isinstance(ts, Mapping) else None
        if t_ms is None:
            self.invalid_messages += 1
            return None
        self.media_now = t_ms if self.media_now is None else max(self.media_now, t_ms)
        if self._early:
            self._emit_early()
        if self.capture is not None:
            self.capture.mark(t_ms)
        # Rule time is media time: tick on media progress, whatever speed the messages arrive at
        # (a replay and a live call behave the same). The session also ticks on the wall clock.
        if self._last_tick_media is None or self.media_now - self._last_tick_media >= TICK_MEDIA_MS:
            self.tick(wall_ms)
        if event == "video_separate_h264.data":
            self._on_video(pid, is_host, inner, t_ms, wall_ms)
        elif event == "audio_separate_raw.data":
            self._on_audio(pid, is_host, inner, t_ms)
        if self.deps.eval_capture is not None and event.startswith("participant_events."):
            self.deps.eval_capture.event(event, pid, is_host, is_bot, t_ms)
        if event == "video_separate_h264.data":
            pass
        elif event == "participant_events.join":
            self._emit_tracker(
                self.tracker.on_join(
                    pid, is_host if isinstance(is_host, bool) else None, is_bot if isinstance(is_bot, bool) else None, t_ms
                )
            )
        elif event == "participant_events.leave":
            self._emit_tracker(self.tracker.on_leave(pid, t_ms))
        elif event in ("participant_events.screenshare_on", "participant_events.screenshare_off") and pid is not None:
            person = self._person(pid, is_host)
            if person is not None:
                person.share_on = event.endswith("_on")
        return None

    def _person(self, pid: int | None, is_host: object) -> _Participant | None:
        if pid is None or self.tracker.is_bot(pid):
            return None
        person = self._people.get(pid)
        if person is None:
            if len(self._people) >= MAX_PARTICIPANTS:
                return None
            person = _Participant(pid, is_host if isinstance(is_host, bool) else None)
            self._people[pid] = person
        return person

    @staticmethod
    def _buffer(inner: Mapping[str, Any]) -> bytes | None:
        raw = inner.get("buffer")
        if not isinstance(raw, str) or not raw or len(raw) > MAX_B64_CHARS:
            return None
        try:
            return base64.b64decode(raw, validate=True)
        except (binascii.Error, ValueError):
            return None

    # ── video ───────────────────────────────────────────────────────────

    def _on_video(self, pid: int | None, is_host: object, inner: Mapping[str, Any], t_ms: int, wall_ms: int) -> None:
        if not self.bind.video or self.deps.decoder_factory is None:
            return
        kind = inner.get("type")
        if kind not in ("webcam", "screenshare"):
            self.invalid_messages += 1
            return
        person = self._person(pid, is_host)
        if person is None:
            return
        self._emit_tracker(self.tracker.on_media(pid, is_host if isinstance(is_host, bool) else None, "video", t_ms))
        targets = self.tracker.analysis_targets()
        if kind == "screenshare":
            person.share_frame_t = t_ms
        elif len(self._webcam_seen) < MAX_PARTICIPANTS:
            self._webcam_seen.add(person.pid)
        # The bot's id is unknown and nobody is established: the pending pick's webcam is decoded
        # and sampled for a face only (no capture, no stills, no rules) until a face proves it is
        # not the bot's tile.
        probing = kind == "webcam" and person.pid not in targets and person.pid == self.tracker.probe_target()
        if person.pid not in targets and not probing:
            # M8: only analysis targets are decoded (and captured); anyone else's camera costs no
            # base64 decode, no H.264 decode and no memory. Decoding restarts at the next IDR when
            # the person becomes a target.
            paused = person.streams.get(kind)
            if paused is not None and not paused.paused:
                paused.decoder.resync()
                paused.slot.take()
                paused.paused = True
            self.frames_not_watched += 1
            return
        data = self._buffer(inner)
        if data is None:
            self.invalid_messages += 1
            return
        if self.capture is not None and self.tracker.candidate_id is not None and not probing:
            # task B4 (LOW): nothing is captured before a candidate is established; while it is
            # unclear every guest is a target, and other people's cameras must not reach the disk.
            # After that the targets are the candidate and a provisional rejoin of the candidate.
            self.capture.write(person.pid, kind, t_ms, data)
        stream = person.streams.get(kind)
        if stream is None:
            stream = _Stream(self.deps.decoder_factory())
            person.streams[kind] = stream
        stream.paused = False
        frames = stream.decoder.decode(data, t_ms)
        for frame in frames:
            self.frames_decoded += 1
            stream.frames += 1
            if probing:
                # MUST 3 and 4: a probe frame counts as decoded only (no gap, resolution, first
                # live frame or stills ring: those describe the analysis)
                stream.slot.put(frame)
                continue
            if stream.last_t is not None and kind == "webcam":
                self.max_gap_ms = max(self.max_gap_ms, frame.t_ms - stream.last_t)
            stream.last_t = frame.t_ms
            stream.slot.put(frame)
            if self.scene_tap is not None and kind == "webcam":
                self._scene_guard(wall_ms, self._scene_frame, person, frame, wall_ms)
            self.resolution.add(f"{person.pid}:{kind}", kind, frame.height, frame.t_ms)
            if kind == "webcam":
                person.cam_last_t = frame.t_ms
                if self.bind.presence and person.pid == self.tracker.candidate_id:
                    self._emit_presence(wall_ms, lambda: self.presence.frame_arrived(person.pid, wall_ms))
                if self.first_live_frame_ms is None:
                    self.first_live_frame_ms = frame.t_ms
                if self.deps.still_encoder is not None and person.ring.due(frame.t_ms):
                    person.ring.add(frame.t_ms, self.deps.still_encoder.encode(frame))
        if kind == "webcam":
            self._sample(person, stream, wall_ms, probing)

    def drop_video_backlog(self, pid: int, kind: str, dropped: int) -> None:
        """The session dropped queued packets of this stream: decoding restarts at the next IDR."""
        self.frames_skipped += dropped
        if self.capture is not None:
            self.capture.gap(pid, kind)
        person = self._people.get(pid)
        stream = person.streams.get(kind) if person is not None else None
        if stream is not None:
            stream.decoder.resync()

    def _sample(self, person: _Participant, stream: _Stream, wall_ms: int, probing: bool = False) -> None:
        frame = stream.slot.peek()
        if frame is None or self.deps.face_pool is None:
            return
        lag = lag_ms(wall_ms, frame.t_ms)
        if lag is not None:
            self.lags.add(lag)
            if self._lag_floor is None or lag < self._lag_floor:
                self._lag_floor = lag
            if lag > STALE_MS:
                stream.slot.take()
                self.frames_skipped += 1
                self.stale_frames += 1
                if not probing and self.bind.presence and person.pid == self.tracker.candidate_id:
                    self._presence_mode(wall_ms)
                    self._emit_presence(wall_ms, lambda: self.presence.stale(wall_ms))
                return
        speaking = person.feeder is not None and person.feeder.segmenter.in_answer
        full_due = person.last_full_t is None or frame.t_ms - person.last_full_t >= FULL_SAMPLE_INTERVAL_MS
        crop_due = (
            not probing
            and not full_due
            and speaking
            and person.last_box is not None
            and (person.last_any_t is None or frame.t_ms - person.last_any_t >= CROP_INTERVAL_MS)
        )
        if full_due or crop_due:
            stream.slot.take()
            self._analyse_due(person, frame, wall_ms, full_due, probing)
        if not full_due and not probing:
            # PR 4: the presence check keeps its own schedule, also on a frame that got a crop (a
            # crop with no face does not prove absence: the face may only have left the crop). It
            # comes AFTER the existing sampling, so its cost or failure never cuts a crop.
            self._presence_check(person, frame, wall_ms, lag)

    def _analyse_due(self, person: _Participant, frame: DecodedFrame, wall_ms: int, full_due: bool, probing: bool) -> None:
        assert self.deps.face_pool is not None
        crop = None if full_due else person.last_box
        sample, busy = self.deps.face_pool.analyse(frame, crop, self.deps.analysis_timeout_s)
        if sample is None:
            self.frames_skipped += 1
            return
        if probing:
            # only whether a proof face is there reaches the tracker; nothing else of the sample
            # is kept (no baseline, rules, identity, evaluation capture or frame tap)
            self.busy_ms += busy
            person.last_any_t = frame.t_ms
            person.last_full_t = frame.t_ms
            has_face = any(is_proof_face(f) for f in sample.faces)
            self.probe_src_px = max(self.probe_src_px, int(frame.height))
            seen = [f.height_px for f in sample.faces if f.conf is not None and f.conf >= PRESENCE_CONF]
            if seen:
                self.probe_face_px = max(self.probe_face_px, int(max(seen)))
            self.probe_samples += 1
            self.probe_faces += int(has_face)
            self._emit_tracker(self.tracker.on_probe_sample(person.pid, frame.t_ms, has_face))
            return
        self.frames_analysed += 1
        self.busy_ms += busy
        if self.deps.eval_capture is not None:
            self.deps.eval_capture.frame(person.pid, frame)
        person.last_any_t = frame.t_ms
        if full_due:
            person.last_full_t = frame.t_ms
        self._on_face_sample(person, frame, sample)
        if self.scene_tap is not None and sample.full_frame:
            self._scene_guard(
                wall_ms,
                self.scene_tap.on_faces,
                person.pid,
                self.tracker.candidate_id,
                frame.t_ms,
                person.last_full_count,
                self._scene_spacing(),
            )
        if sample.full_frame and self.bind.presence and person.pid == self.tracker.candidate_id:
            fast = self._presence_mode(wall_ms)
            if fast is None:
                self._emit_presence(wall_ms, lambda: self.presence.sample(person.last_full_count, wall_ms))
            else:
                # PR 4: a full sample feeds the presence rule too (crops never do)
                person.last_presence_t = frame.t_ms
                self._presence_guard(wall_ms, self._presence_feed, person, frame, sample, wall_ms, fast, True)
        if full_due and self.deps.frame_tap is not None:
            self.deps.frame_tap(person.pid, frame, self._excluded(person))

    def _on_face_sample(self, person: _Participant, frame: DecodedFrame, sample: FaceSample) -> None:
        present = [f for f in sample.faces if is_present(f)]
        if sample.full_frame:
            person.last_full_count = len(present)
        primary = sample.primary if sample.primary is not None and is_present(sample.primary) else None
        if primary is not None:
            half_w = primary.w * frame.width * 0.9
            half_h = primary.h * frame.height * 0.9
            cx, cy = primary.cx * frame.width, primary.cy * frame.height
            person.last_box = (
                max(0, int(cx - half_w)),
                max(0, int(cy - half_h)),
                min(frame.width, int(cx + half_w)),
                min(frame.height, int(cy + half_h)),
            )
        elif sample.full_frame:
            person.last_box = None
        ts = TimedSample(sample, person.last_full_count, self._excluded(person))
        person.samples.append(ts)
        while person.samples and person.samples[0].t_ms < sample.t_ms - SAMPLE_BUFFER_MS:
            person.samples.popleft()
        speaking = person.feeder is not None and person.feeder.segmenter.in_answer
        if person.baseline is None:
            eyes = self._rule("eyes_away_while_speaking")
            person.baseline = Baseline(min_eye_px=eyes.thresholds["min_eye_px"] if eyes else 20.0)
        person.baseline.collect(ts, speaking)
        self._ensure_visual(person)
        events: list[RuleEvent] = []
        still = person.visual.get("still_face_in_view")
        if still is not None:
            events += still.on_sample(ts)
        multi = person.visual.get("faces_multiple")
        if multi is not None:
            events += multi.on_sample(ts)
        absent = person.visual.get("face_absent")
        if absent is not None:
            events += absent.on_sample(ts)
        self._emit_rule_events(events, person)
        role = self.tracker.role_of(person.pid)
        if self.live_hub is not None and person.pid == self.tracker.candidate_id:
            self._live(self._live_visual, ts)
        self._emit_identity(self._hub(self.identity.on_face_sample, person.pid, role, frame, sample, ts.faces_in_view))
        if self.shadow is not None:
            self._live(self._shadow_face, person.pid, role, frame, sample, ts.faces_in_view)

    def _excluded(self, person: _Participant) -> str | None:
        now = self.media_now or 0
        if person.share_on or (person.share_frame_t is not None and now - person.share_frame_t <= SHARE_FRAME_MS):
            return "share"
        if self._interviewer is not None:
            if self._interviewer.segmenter.voiced_now:
                return "interviewer"
            if self._interviewer_last_run_end is not None and now - self._interviewer_last_run_end <= 300:
                return "interviewer"
        return None

    def _ensure_visual(self, person: _Participant) -> None:
        if person.visual:
            return
        role = lambda pid=person.pid: self.tracker.role_of(pid) or "provisional"  # noqa: E731
        ids = self.deps.ids
        still_settings = self._rule("still_face_in_view")
        still = StillFaceRule(still_settings.thresholds, person.pid, role, ids) if still_settings else None
        if still is not None:
            person.visual["still_face_in_view"] = still
        multi = self._rule("faces_multiple")
        if multi is not None:
            person.visual["faces_multiple"] = FacesMultipleRule(
                multi.thresholds, person.pid, role, ids, is_still=still.is_still if still else None
            )
        absent = self._rule("face_absent")
        if absent is not None:
            person.visual["face_absent"] = FaceAbsentRule(absent.thresholds, person.pid, role, ids)
        for rule_id, cls in (
            ("head_turned_while_speaking", HeadTurnedRule),
            ("eyes_away_while_speaking", EyesAwayRule),
            ("speech_without_lip_movement", LipMovementRule),
        ):
            settings = self._rule(rule_id)
            if settings is not None:
                person.visual[rule_id] = cls(settings.thresholds, person.pid, role, ids)

    # ── audio ───────────────────────────────────────────────────────────

    def _on_audio(self, pid: int | None, is_host: object, inner: Mapping[str, Any], t_ms: int) -> None:
        pcm = self._buffer(inner)
        if pcm is None:
            self.invalid_messages += 1
            return
        if self.deps.eval_capture is not None and pid is not None:
            self.deps.eval_capture.audio("bot" if pid == self.tracker.bot_participant_id else f"p{pid}", t_ms, pcm)
        if pid is not None and pid == self.tracker.bot_participant_id:
            if self.capture is not None:
                self.capture.energy("bot", t_ms, pcm)
            if self._interviewer is None:
                hook = self.identity.on_bot_frame if self.deps.voice_embedder is not None else None
                if hook is not None and self.live_hub is not None:
                    hook = self._bot_frame_both
                self._interviewer = AudioFeeder(self.deps.vad, on_frame=hook)
            for ev in self._interviewer.feed(t_ms, pcm):
                if ev.kind == "run" and ev.run is not None:
                    self._interviewer_last_run_end = ev.run.end_ms
                    self._interviewer_runs.append(ev.run)
            return
        if pid is not None and not self.tracker.is_bot(pid) and len(self._audio_seen) < MAX_PARTICIPANTS:
            self._audio_seen.add(pid)
        self._emit_tracker(self.tracker.on_media(pid, is_host if isinstance(is_host, bool) else None, "audio", t_ms))
        person = self._person(pid, is_host)
        if person is None:
            return
        if self.capture is not None and person.pid in self.tracker.analysis_targets():
            self.capture.energy(f"p{person.pid}", t_ms, pcm)  # an envelope for the offset (design 1.7)
        if person.feeder is None:
            hook = None
            if self.deps.voice_embedder is not None:
                hook = lambda t, frame, voiced, p=person.pid: self.identity.on_audio_frame(  # noqa: E731
                    p, self.tracker.role_of(p), t, frame, voiced
                )
            if self.live_hub is not None:
                hook = lambda t, frame, voiced, p=person.pid: self._audio_frame_live(p, t, frame, voiced)  # noqa: E731
            person.feeder = AudioFeeder(self.deps.vad, on_frame=hook)
        self._speech_events(person, person.feeder.feed(t_ms, pcm))

    def _live_visual(self, ts: TimedSample) -> None:
        assert self.live_hub is not None
        self.live_hub.on_visual(ts)
        if self.live_lips is not None:
            self.live_lips.on_sample(ts)

    def _shadow_face(self, pid: int, role: str | None, frame: DecodedFrame, sample: FaceSample, faces: int) -> None:
        if self.shadow is not None:
            self._shadow_outs(self.shadow.on_face_sample(pid, role, frame, sample, faces))

    def _bot_frame_both(self, t_ms: int, frame: Any, voiced: bool) -> None:
        self._hub(self._bot_frame_main, t_ms, frame, voiced)
        if self.shadow is not None:
            self._live(self.shadow.on_bot_frame, t_ms, frame, voiced)

    def _bot_frame_main(self, t_ms: int, frame: Any, voiced: bool) -> list[object]:
        self.identity.on_bot_frame(t_ms, frame, voiced)
        return []

    def _audio_main(self, pid: int, role: str | None, t_ms: int, frame: Any, voiced: bool) -> list[object]:
        self.identity.on_audio_frame(pid, role, t_ms, frame, voiced)
        return []

    def _audio_frame_live(self, pid: int, t_ms: int, frame: Any, voiced: bool) -> None:
        """A1: one candidate/provisional audio frame to every hub and the live lip rule (the new
        code guarded, review M2)."""
        role = self.tracker.role_of(pid)
        if self.deps.voice_embedder is not None:
            self._hub(self._audio_main, pid, role, t_ms, frame, voiced)
            if self.shadow is not None:
                self._live(self.shadow.on_audio_frame, pid, role, t_ms, frame, voiced)
        if self.live_lips is not None and role == "candidate":
            self._live(self.live_lips.on_voiced, t_ms, voiced)

    def _speech_events(self, person: _Participant, events: list[SpeechEvent]) -> None:
        role = self.tracker.role_of(person.pid)
        for ev in events:
            if ev.kind == "run" and ev.run is not None:
                person.runs.append(ev.run)
            if ev.kind == "answer_end" and ev.answer is not None:
                person.answers.append(ev.answer)
            if ev.kind == "run" and ev.run is not None and role in ("other", "host"):
                if person.other is None:
                    settings = self._rule("other_participant_speech")
                    if settings is None:
                        continue
                    person.other = OtherSpeechRule(
                        settings.thresholds, person.pid, lambda pid=person.pid: self.tracker.role_of(pid) or "other", self.deps.ids
                    )
                self._emit_rule_events(person.other.on_run(ev.run), person)
            elif ev.kind == "answer_end" and ev.answer is not None and person.pid in self.tracker.analysis_targets():
                person.pending.append(ev.answer)

    def _settle_answers(self, person: _Participant, force: bool = False) -> None:
        if not person.pending:
            return
        now = self.media_now or 0
        keep: list[Answer] = []
        for answer in person.pending:
            caught_up = person.last_any_t is not None and person.last_any_t >= answer.end_ms
            if force or caught_up or now - answer.end_ms >= ANSWER_SETTLE_MS:
                if person.baseline is None:
                    person.baseline = Baseline()
                self._ensure_visual(person)
                samples = list(person.samples)
                events: list[RuleEvent] = []
                for rule_id in ("head_turned_while_speaking", "eyes_away_while_speaking", "speech_without_lip_movement"):
                    rule = person.visual.get(rule_id)
                    if rule is not None:
                        events += rule.on_answer(answer, samples, person.baseline)
                self._emit_rule_events(events, person)
            else:
                keep.append(answer)
        person.pending = keep

    # ── ticks and the end ───────────────────────────────────────────────

    def tick(self, wall_ms: int) -> None:
        if self.scene_tap is not None:
            self._scene_guard(wall_ms, self.scene_tap.candidate_is, self.tracker.candidate_id)
        if self.bind.presence:
            self._presence_mode(wall_ms)
            # wall clock: frames that stop while the socket lives must show even without media time
            self._emit_presence(
                wall_ms, lambda: self.presence.tick(wall_ms, video_bound=self.bind.video, candidate_id=self.tracker.candidate_id)
            )
        now = self.media_now
        if now is None:
            return
        self._last_tick_media = now
        self._emit_tracker(self.tracker.tick(now))
        for person in list(self._people.values()):
            if person.feeder is not None:
                self._speech_events(person, person.feeder.advance(now))
            camera_on = person.cam_last_t is not None and now - person.cam_last_t <= CAMERA_GAP_MS
            if person.presence_rule is not None:
                self._presence_guard(wall_ms, self._presence_tick, person, now, wall_ms, camera_on)
            events: list[RuleEvent] = []
            for rule_id in ("face_absent", "faces_multiple"):
                rule = person.visual.get(rule_id)
                if rule is not None:
                    events += rule.on_tick(now, camera_on)
            if person.other is not None:
                events += person.other.on_tick(now)
            self._emit_rule_events(events, person)
            self._settle_answers(person)
        if self._interviewer is not None:
            for ev in self._interviewer.advance(now):
                if ev.kind == "run" and ev.run is not None:
                    self._interviewer_last_run_end = ev.run.end_ms
                    self._interviewer_runs.append(ev.run)
        if self.live_hub is None:
            self._emit_identity(self.identity.tick(now))
        else:
            video_t = self._candidate_video_t()
            self._emit_identity(self._hub(self.identity.tick, now, video_t if self.identity.live else None))
            if self.shadow is not None:
                self._live(self._shadow_tick, now, video_t)
            self._live(self._live_identity_tick, now, wall_ms)
        for result in self.after.due(now, self._view()):
            self._sink(AfterCheckOut(result))

    def finish(self, reason: str = "call_end") -> None:
        """This socket's analysis ends: flush speech, settle answers, end every open episode with
        ``measured.ended_by = reason`` (``ENDED_BY_CLOSE``: ``call_end`` only when the call ended)."""
        now = self.media_now
        if now is None:
            if self.capture is not None:
                self.capture.close()
            if self.deps.eval_capture is not None:
                self.deps.eval_capture.close()
            return
        for person in list(self._people.values()):
            if person.feeder is not None:
                self._speech_events(person, person.feeder.segmenter.flush(now))
            self._settle_answers(person, force=True)
            events: list[RuleEvent] = []
            for rule in person.visual.values():
                events += rule.close(now, reason)
            if person.other is not None:
                events += person.other.close(now, reason)
            self._emit_rule_events(events, person)
        if self._unclear is not None:
            self._end_unclear(now, reason)
        self._emit_identity(self._hub(self.identity.finish, now, reason))
        if self.shadow is not None:
            self._live(self._shadow_finish, now, reason)
        if self._embed_cache is not None:  # review R4: nobody reads it after the end
            self._embed_cache.clear()
            self._embed_cache = None
        self.identity._cache = None
        for result in self.after.due(now, self._view(), final=True):
            self._sink(AfterCheckOut(result))
        if self.capture is not None:
            self.capture.close()
        if self.deps.eval_capture is not None:
            self.deps.eval_capture.close()

    # ── after-checks (addendum A6) ──────────────────────────────────────

    def flag_acknowledged(self, detection_id: str, flag8: str) -> None:
        """The API answered ``POST /flags`` for one of this call's episodes with its flag8."""
        self.after.ack(detection_id, flag8)

    def interventions_spoken(self, items: tuple[SpokenIntervention, ...]) -> None:
        self.after.spoken(items)

    def _view(self) -> CallView:
        def samples(pid: int) -> list[TimedSample]:
            person = self._people.get(pid)
            return list(person.samples) if person is not None else []

        def runs(pid: int) -> list[VoicedRun]:
            person = self._people.get(pid)
            return list(person.runs) if person is not None else []

        def answers(pid: int) -> list[Answer]:
            person = self._people.get(pid)
            return list(person.answers) if person is not None else []

        def others(pid: int) -> list[VoicedRun]:
            out: list[VoicedRun] = []
            for p in self._people.values():
                if p.pid != pid and self.tracker.role_of(p.pid) in ("other", "host"):
                    out += list(p.runs)
            return out

        def baseline(pid: int) -> Baseline:
            person = self._people.get(pid)
            return person.baseline if person is not None and person.baseline is not None else Baseline()

        def thresholds(rule_id: str) -> Mapping[str, float] | None:
            settings = self.bind.rules.get(rule_id)
            return settings.thresholds if settings is not None else None

        multi = self.bind.rules.get("faces_multiple")
        counter = FacesMultipleRule(multi.thresholds, None, lambda: "candidate", self.deps.ids) if multi is not None else None

        return CallView(
            samples=samples,
            runs=runs,
            answers=answers,
            interviewer_runs=lambda: list(self._interviewer_runs),
            others_runs=others,
            baseline=baseline,
            identity_checks=self.identity.checks,
            candidate_id=lambda: self.tracker.candidate_id,
            thresholds=thresholds,
            count_faces=(lambda ts: counter.count(ts.sample)) if counter is not None else (lambda ts: ts.faces_in_view),
        )

    # ── identity (task B2) ──────────────────────────────────────────────

    def _emit_presence(self, wall_ms: int, call: Callable[[], PresenceOut | None]) -> None:
        """Slice 1: presence never changes what the rules see. An error is counted and logged at
        most once a minute; the frame, sample or tick goes on exactly as without presence."""
        try:
            out = call()
        except Exception:  # noqa: BLE001 - see the docstring
            self._presence_failed(wall_ms)
            return
        if out is not None:
            self._sink(out)

    def _presence_failed(self, wall_ms: int) -> None:
        self.presence_errors += 1
        if self._presence_error_ms is None or wall_ms - self._presence_error_ms >= 60_000:
            self._presence_error_ms = wall_ms
            _presence_log.warn("r1_watch_presence", phase="error", count=self.presence_errors)

    def _presence_guard(self, wall_ms: int, fn: Callable[..., object], *args: object) -> None:
        """PR 4: every presence-sample call site goes through here (or ``_emit_presence``): an
        error is counted and logged like step 1's, and nothing else of the frame or tick changes."""
        try:
            fn(*args)
        except Exception:  # noqa: BLE001 - see the docstring
            self._presence_failed(wall_ms)

    # ── PR 4: presence samples and the presence-only rule ───────────────

    def _presence_mode(self, wall_ms: int) -> int | None:
        """The spacing in force (None = step 1), told to the tracker so its outs are marked. When the
        block or the spacing changed since the open rules were made (a re-bind: the API's switch
        turned off, or a new block), they are closed with a final post first. Never raises."""
        try:
            fast = self.presence_fast_ms
            key = (self.bind.face_every_time, fast) if fast is not None else None
            if key != self._presence_key:
                if self._presence_key is not None:
                    self._presence_close_all(wall_ms)
                self._presence_key = key
            if fast is not None:
                self.presence_fast_seen = True
            self.presence.fast_clock = self.presence_clock if fast is not None else None
            return fast
        except Exception:  # noqa: BLE001 - presence never changes what the rules see
            self._presence_failed(wall_ms)
            return None

    def _presence_close_all(self, wall_ms: int) -> None:
        """The presence rules were made for a block or spacing no longer in force: close an open
        episode with one final post (its id, ``episode_ended``) and drop every presence rule. The
        next sample makes a new rule if presence samples are still on; else step 1 takes over."""
        for person in self._people.values():
            if person.presence_rule is not None and person.presence_rule.open is not None:
                self._emit_presence(wall_ms, lambda: self.presence.rule_close(wall_ms))
            person.presence_rule = None
            person.presence_still = None

    def _presence_check(self, person: _Participant, frame: DecodedFrame, wall_ms: int, lag: int | None) -> None:
        """PR 4: the presence check's own schedule. Shed first under load: when the call is behind
        (the frame is ``PRESENCE_SHED_LAG_MS`` later than the call's smallest lag) or no analyser is
        free, the check is skipped and counted (the spacing still advances); the rule's floor keeps
        the answer right from the full samples."""
        if not self.bind.presence or person.pid != self.tracker.candidate_id:
            return
        fast = self._presence_mode(wall_ms)
        if fast is None or (person.last_presence_t is not None and frame.t_ms - person.last_presence_t < fast):
            return
        pool = self.deps.face_pool
        has_free = getattr(pool, "has_free", None)
        behind = lag is not None and self._lag_floor is not None and lag - self._lag_floor > PRESENCE_SHED_LAG_MS
        if behind or (callable(has_free) and not has_free()):
            person.last_presence_t = frame.t_ms
            self.presence_skipped += 1
            return
        self._presence_guard(wall_ms, self._presence_sample, person, frame, wall_ms, fast)

    def _presence_sample(self, person: _Participant, frame: DecodedFrame, wall_ms: int, fast: int) -> None:
        """A detector-only sample of the whole frame in hand: by ``peek`` when no crop was due on it,
        else the same frame right after its crop. It feeds only the presence rule (never the flag
        rules, the baselines, identity, the evaluation capture, ``frame_tap``, ``frames_analysed``
        or ``busy_ms``)."""
        pool = self.deps.face_pool
        assert pool is not None
        person.last_presence_t = frame.t_ms
        sample, busy = pool.analyse(frame, None, self.deps.analysis_timeout_s, detector_only=True)
        if sample is None:
            self.presence_skipped += 1
            return
        self.presence_samples += 1
        self.presence_busy_ms += busy
        if self.scene_tap is not None:
            faces = sum(1 for f in sample.faces if is_present(f))
            self._scene_guard(
                wall_ms, self.scene_tap.on_faces, person.pid, self.tracker.candidate_id, frame.t_ms, faces, self._scene_spacing()
            )
        self._presence_feed(person, frame, sample, wall_ms, fast, False)

    def _presence_feed(self, person: _Participant, frame: DecodedFrame, sample: FaceSample, wall_ms: int, fast: int, full: bool) -> None:
        fet = self.bind.face_every_time
        assert fet is not None
        self.presence_clock.anchor = (frame.t_ms, frame.mono_s)
        rule = person.presence_rule
        if rule is None:
            r = fet.rule
            rule = PresenceAbsentRule(
                {"absent_s": r.absent_s, "absent_ratio": r.absent_ratio, "min_frame_coverage": r.min_frame_coverage},
                person.pid,
                lambda: "candidate",
                lambda: "presence",  # never the flag id factory: presence episodes are not flags
                interval_ms=fast,
                end_hits=r.end_hits,
                end_window=r.end_window,
            )
            person.presence_rule = rule
        n = sum(1 for f in sample.faces if is_present(f))
        for ev in rule.on_sample(TimedSample(sample, n), full):
            self._presence_event(person, ev, wall_ms, n)
        self._emit_presence(wall_ms, lambda: self.presence.fast_sample(n, rule.open is not None, wall_ms))
        self._presence_guard(wall_ms, self._presence_still_due, person, frame.t_ms)

    def _presence_event(self, person: _Participant, ev: RuleEvent, wall_ms: int, faces: int) -> None:
        if ev.kind == "start":
            self.presence_episodes += 1
            n = self.presence_episodes
            epoch = self.bind.epoch
            episode = f"{epoch}-{n}" if n <= MAX_PRESENCE_EPISODES and 1 <= epoch <= MAX_EPISODE_EPOCH else None
            started = ev.episode.started_ms
            anchor = self.presence_clock.anchor
            since_wall = wall_ms - max(0, (anchor[0] - started) if anchor is not None else 0)
            self._emit_presence(wall_ms, lambda: self.presence.rule_start(wall_ms, episode, started, since_wall, self.presence_clock))
            if episode is not None and self.bind.capture and self.presence_stills < MAX_PRESENCE_STILLS:
                person.presence_still = (episode, started + PRESENCE_STILL_OFFSET_MS)
        elif ev.kind == "end":
            self._emit_presence(wall_ms, lambda: self.presence.rule_end(faces, wall_ms, ev.episode.measured.get("ended_by")))

    def _presence_still_due(self, person: _Participant, t_ms: int) -> None:
        due = person.presence_still
        if due is None or t_ms - due[1] < PRESENCE_STILL_WAIT_MS:
            return
        person.presence_still = None
        still = person.ring.nearest(due[1])
        if still is None or self.presence_stills >= MAX_PRESENCE_STILLS:
            return
        self.presence_stills += 1
        self._sink(PresenceStillOut(due[0], still.jpeg))

    def _presence_tick(self, person: _Participant, now: int, wall_ms: int, camera_on: bool) -> None:
        rule = person.presence_rule
        assert rule is not None
        if self.presence_fast_ms is None or person.pid != self.tracker.candidate_id:
            # presence samples stopped (re-bind) or this is no longer the candidate: forget the rule
            if rule.open is not None:
                self.presence.rule_release()
            person.presence_rule = None
            person.presence_still = None
            return
        for ev in rule.on_tick(now, camera_on):
            self._presence_event(person, ev, wall_ms, 0)

    # ── vision bundle: the scene-note tap (reads only; never the rules, pool, outbox or ring) ──

    def _scene_guard(self, wall_ms: int, fn: Callable[..., object], *args: object) -> None:
        """Every scene call site: an error is counted and logged at most once a minute, and the
        frame, sample or tick goes on exactly as without the worker."""
        try:
            fn(*args)
        except Exception:  # noqa: BLE001 - see the docstring
            self.scene_errors += 1
            if self._scene_error_ms is None or wall_ms - self._scene_error_ms >= 60_000:
                self._scene_error_ms = wall_ms
                _presence_log.warn("r1_watch_scene", phase="tap_error", count=self.scene_errors)

    def _scene_spacing(self) -> int:
        """The candidate's face-count sampling spacing (coverage for the second-person signal)."""
        return self.presence_fast_ms or FULL_SAMPLE_INTERVAL_MS

    def _scene_frame(self, person: _Participant, frame: DecodedFrame, wall_ms: int) -> None:
        """The candidate's non-probe webcam frame, at the slot put. The tap converts it to RGB on
        THIS thread, and only when the worker wants a frame. Shed first under load: while the call
        is behind (``SCENE_SHED_LAG_MS``) or no face analyser is free, no frame is taken."""
        tap = self.scene_tap
        if person.pid != self.tracker.candidate_id or not tap.wanted:
            tap.candidate_is(self.tracker.candidate_id)
            return
        lag = lag_ms(wall_ms, frame.t_ms)
        pool = self.deps.face_pool
        has_free = getattr(pool, "has_free", None)
        behind = lag is not None and self._lag_floor is not None and lag - self._lag_floor > SCENE_SHED_LAG_MS
        shed = behind or (callable(has_free) and not has_free())
        tap.on_frame(person.pid, self.tracker.candidate_id, frame, wall_ms, shed)

    def _emit_identity(self, outputs: list[object]) -> None:
        for out in outputs:
            if isinstance(out, RejoinDecision):
                self._emit_tracker(self.tracker.decide_rejoin(out.participant_id, out.decided_by, out.t_ms))
            elif isinstance(out, RuleEvent):
                pid = out.episode.participant_id
                person = self._people.get(pid) if pid is not None else None
                self._emit_rule_events([out], person)

    # ── outputs ─────────────────────────────────────────────────────────

    def _emit_tracker(self, outputs: list[object]) -> None:
        for out in outputs:
            if isinstance(out, MapWrite):
                self._sink(MapOut(out))
                if self.capture is not None:
                    self.capture.role(out.participant_id, out.role, out.at_ms)
                if self.live_hub is None:
                    self._map_to_hub(self.identity, out)
                else:
                    for hub in self._hubs():
                        self._live(self._map_to_hub, hub, out)
                    if out.role == "candidate":
                        self._live(self._candidate_changed, out.participant_id)
            elif isinstance(out, UnclearChange):
                if out.kind == "start":
                    self._start_unclear(out)
                else:
                    self._end_unclear(out.t_ms)
            elif isinstance(out, Reclassified):
                # H1: an "other" may be the candidate's rejoin: what was raised for it as an other
                # (another voice on the call) ends here; it is now analysed as provisional
                person = self._people.get(out.participant_id)
                if person is not None and person.other is not None:
                    self._emit_rule_events(person.other.close(out.t_ms, "reclassified"), person)
                    person.other = None
            elif isinstance(out, BotCorrection):
                # H2: the "candidate" was the bot itself: drop its state and enrol again
                self._drop_person(out.participant_id, out.t_ms, "not_candidate")
                self._emit_identity(self._hub(self.identity.reset_candidate, out.t_ms))
                if self.shadow is not None:
                    self._live(self._shadow_reset, out.t_ms)
                self._live(self._candidate_changed, None)

    @staticmethod
    def _map_to_hub(hub: IdentityHub, out: MapWrite) -> None:
        if out.role == "candidate":
            hub.set_candidate(out.participant_id, out.at_ms)
        elif out.role == "provisional":
            hub.add_provisional(out.participant_id, out.at_ms)
        else:
            hub.drop_provisional(out.participant_id)

    def _shadow_tick(self, now: int, video_t: int | None) -> None:
        if self.shadow is not None:
            self._shadow_outs(self.shadow.tick(now, video_t))

    def _shadow_finish(self, now: int, reason: str) -> None:
        if self.shadow is not None:
            self._shadow_outs(self.shadow.finish(now, reason))

    def _shadow_reset(self, t_ms: int) -> None:
        if self.shadow is not None:
            self._shadow_outs(self.shadow.reset_candidate(t_ms))

    def _drop_person(self, pid: int, t_ms: int, reason: str) -> None:
        person = self._people.pop(pid, None)
        if person is None:
            return
        if person.presence_rule is not None and person.presence_rule.open is not None:
            self._presence_guard(t_ms, self.presence.rule_release)
        events: list[RuleEvent] = []
        for rule in person.visual.values():
            events += rule.close(t_ms, reason)
        if person.other is not None:
            events += person.other.close(t_ms, reason)
        self._emit_rule_events(events, person)

    def _start_unclear(self, change: UnclearChange) -> None:
        settings = self._rule("candidate_unclear")
        if settings is None or self._unclear is not None or not self._allow("candidate_unclear"):
            return
        ep = Episode(
            self.deps.ids(),
            "candidate_unclear",
            None,  # ruling R2: nobody can be named, so the flag carries no participant
            "provisional",
            change.t_ms,
            None,
            {"humans": change.humans, "guests": change.guests},
        )
        self._unclear = ep
        self._with_voice_checks(ep, change.t_ms)
        self._sink(FlagOut("start", ep, settings))

    def _end_unclear(self, t_ms: int, reason: str | None = None) -> None:
        ep = self._unclear
        settings = self._rule("candidate_unclear") or self.bind.rules.get("candidate_unclear")
        self._unclear = None
        if ep is None or settings is None:
            return
        ep.ended_ms = max(t_ms, ep.started_ms)
        ep.measured = {**ep.measured, "duration_s": round((ep.ended_ms - ep.started_ms) / 1000, 1)}
        if reason is not None:
            ep.measured["ended_by"] = reason
        self._with_voice_checks(ep, t_ms)
        self._sink(FlagOut("end", ep, settings))

    def _allow(self, rule_id: str) -> bool:
        count = self._episodes.get(rule_id, 0)
        if count >= MAX_EPISODES_PER_RULE:
            self._capped.add(rule_id)
            return False
        self._episodes[rule_id] = count + 1
        return True

    def _emit_rule_events(self, events: list[RuleEvent], person: _Participant | None) -> None:
        for ev in events:
            ep = ev.episode
            if self.live_hub is not None:
                self._live(self._note_rule_event, ev)
            settings = self.bind.rules.get(ep.rule_id)
            if settings is None:
                continue
            if ev.kind in ("start", "complete"):
                if not self._allow(ep.rule_id):
                    ep.suppressed = True
                    continue
                self.after.track(ep.detection_id, ep.rule_id, ep.participant_id, ep.started_ms)
            elif ep.suppressed:
                continue
            self._with_voice_checks(ep, ep.started_ms)
            self._sink(FlagOut(ev.kind, ep, settings))
            if ep.rule_id in STILL_RULE_IDS and person is not None:
                if ev.kind == "start":
                    picks = [p for p in person.ring.pick(ep.started_ms, None) if p[0] == 1]
                elif ev.kind == "end":
                    picks = [p for p in person.ring.pick(ep.started_ms, ep.ended_ms) if p[0] in (2, 3)]
                else:
                    picks = person.ring.pick(ep.started_ms, ep.ended_ms)
                for n, still in picks:
                    self._sink(StillOut(ep.detection_id, n, still.jpeg))

    # ── health ──────────────────────────────────────────────────────────

    def enrol_words(self) -> tuple[str, str]:
        """(face_enrol, voice_enrol) for health 3.7; ``off`` without video for the face."""
        face, voice = self.identity.enrol_words()
        return (face if self.bind.video else "off"), voice

    def identity_summary(self) -> dict[str, object]:
        """Closed numbers for the one ``r1_watch_identity_summary`` log line at socket finish: what
        the identity rule saw, so a real call shows why someone was (or was not) established."""
        tracker = self.tracker
        return {
            "people_seen": tracker.people_seen,
            "webcam_streams": len(self._webcam_seen),
            # ids that sent audio without ever being present (for example the bot's own stream
            # while its id is unknown); never counted as people
            "unlisted_audio": sum(1 for p in self._audio_seen if not tracker.was_present(p) and not tracker.is_bot(p)),
            "probe_samples": self.probe_samples,
            "probe_faces": self.probe_faces,
            "probe_src_px": self.probe_src_px,
            "probe_face_px": self.probe_face_px,
            "established": tracker.candidate_id is not None,
            "bot_known": tracker.bot_known,
            "interviewer_ref": self._interviewer is not None,
            # A1 review M1/M2: failures caught in the new identity code (only when it was configured)
            **({"identity_errors": self.identity_errors} if self.identity_cfg is not None else {}),
            # A1 (W-N1): the live hub's flat numbers (no timeline) only when one ran
            **{k: v for k, v in (self.identity_stats() or {}).items() if not isinstance(v, list)},
        }

    def health_fields(self) -> dict[str, int]:
        decode_errors = sum(s.decoder.errors for p in self._people.values() for s in p.streams.values())
        speech_ms = 0
        for pid in self.tracker.analysis_targets() | ({self.tracker.candidate_id} if self.tracker.candidate_id is not None else set()):
            person = self._people.get(pid)
            if person is not None and person.feeder is not None:
                speech_ms += person.feeder.segmenter.voiced_ms_total
        fields = {
            "frames_decoded": self.frames_decoded,
            "frames_analysed": self.frames_analysed,
            "frames_skipped": self.frames_skipped,
            "decode_errors": decode_errors,
            "max_gap_s": int(self.max_gap_ms // 1000),
            "lag_p95_ms": int(self.lags.pct(0.95)),
            "speech_s": int(speech_ms // 1000),
            "candidate_ambiguous_s": int(self.tracker.ambiguous_ms // 1000),
            "busy_ms": int(self.busy_ms + self.identity.busy_ms + (self.shadow.busy_ms if self.shadow is not None else 0)),
        }
        fields.update(self.resolution.fields())
        if self.first_live_frame_ms is not None:
            fields["first_live_frame_abs_ms"] = int(self.first_live_frame_ms)
        return {k: max(0, int(v)) for k, v in fields.items()}
