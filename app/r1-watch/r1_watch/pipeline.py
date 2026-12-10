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
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from .contracts import STILL_RULE_IDS, BindInfo, RuleSettings, parse_iso_ms
from .engines import AnalysisPool
from .identity import CandidateTracker, MapWrite, UnclearChange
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
from .observations import FaceSample, is_present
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
    OtherSpeechRule,
    RuleEvent,
    StillFaceRule,
    TimedSample,
    new_detection_id,
)
from .stills import StillEncoder, StillRing
from .vad import Answer, AudioFeeder, SpeechEvent, VadModel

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


Output = MapOut | FlagOut | StillOut


@dataclass
class PipelineDeps:
    vad: VadModel
    face_pool: AnalysisPool | None = None
    decoder_factory: DecoderFactory | None = None
    still_encoder: StillEncoder | None = None
    ids: IdFactory = new_detection_id
    analysis_timeout_s: float = 0.25


@dataclass
class _Stream:
    decoder: VideoDecoder
    slot: LatestSlot = field(default_factory=LatestSlot)
    last_t: int | None = None
    frames: int = 0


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


class CallPipeline:
    def __init__(self, bind: BindInfo, deps: PipelineDeps, sink: Callable[[Output], None]) -> None:
        self.bind = bind
        self.deps = deps
        self._sink = sink
        self.tracker = CandidateTracker()
        self.tracker.load_map(bind.candidate_map)
        self.tracker.set_bot_participant(bind.bot_participant_id)
        self._people: dict[int, _Participant] = {}
        self._interviewer: AudioFeeder | None = None
        self._interviewer_last_run_end: int | None = None
        self.media_now: int | None = None
        self._episodes: dict[str, int] = {}
        self._capped: set[str] = set()
        self._unclear: Episode | None = None
        # health counters
        self.frames_decoded = 0
        self.frames_analysed = 0
        self.frames_skipped = 0
        self.max_gap_ms = 0
        self.lags = Percentiles()
        self.resolution = ResolutionStats()
        self.first_live_frame_ms: int | None = None
        self.busy_ms = 0
        self.invalid_messages = 0
        self.stale_frames = 0
        self._last_tick_media: int | None = None

    # ── bind updates ────────────────────────────────────────────────────

    def update_bind(self, bind: BindInfo) -> None:
        """A re-bind (every 30 s until the session id is known): bot id and ids, same rules."""
        self.bind = bind
        self.tracker.set_bot_participant(bind.bot_participant_id)

    def _rule(self, rule_id: str) -> RuleSettings | None:
        settings = self.bind.rules.get(rule_id)
        return settings if settings is not None and settings.enabled and settings.engine != "vlm" else None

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
        # Rule time is media time: tick on media progress, whatever speed the messages arrive at
        # (a replay and a live call behave the same). The session also ticks on the wall clock.
        if self._last_tick_media is None or self.media_now - self._last_tick_media >= TICK_MEDIA_MS:
            self.tick(wall_ms)
        if event == "video_separate_h264.data":
            self._on_video(pid, is_host, inner, t_ms, wall_ms)
        elif event == "audio_separate_raw.data":
            self._on_audio(pid, is_host, inner, t_ms)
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
            if person.pid not in targets:
                return  # only the candidate's share is decoded (resolution report)
        data = self._buffer(inner)
        if data is None:
            self.invalid_messages += 1
            return
        stream = person.streams.get(kind)
        if stream is None:
            stream = _Stream(self.deps.decoder_factory())
            person.streams[kind] = stream
        frames = stream.decoder.decode(data, t_ms)
        for frame in frames:
            self.frames_decoded += 1
            stream.frames += 1
            if stream.last_t is not None and person.pid in targets and kind == "webcam":
                self.max_gap_ms = max(self.max_gap_ms, frame.t_ms - stream.last_t)
            stream.last_t = frame.t_ms
            stream.slot.put(frame)
            if person.pid in targets:
                self.resolution.add(f"{person.pid}:{kind}", kind, frame.height, frame.t_ms)
                if kind == "webcam":
                    person.cam_last_t = frame.t_ms
                    if self.first_live_frame_ms is None:
                        self.first_live_frame_ms = frame.t_ms
                    if self.deps.still_encoder is not None and person.ring.due(frame.t_ms):
                        person.ring.add(frame.t_ms, self.deps.still_encoder.encode(frame))
        if kind == "webcam" and person.pid in targets:
            self._sample(person, stream, wall_ms)

    def drop_video_backlog(self, pid: int, kind: str, dropped: int) -> None:
        """The session dropped queued packets of this stream: decoding restarts at the next IDR."""
        self.frames_skipped += dropped
        person = self._people.get(pid)
        stream = person.streams.get(kind) if person is not None else None
        if stream is not None:
            stream.decoder.resync()

    def _sample(self, person: _Participant, stream: _Stream, wall_ms: int) -> None:
        frame = stream.slot.peek()
        if frame is None or self.deps.face_pool is None:
            return
        lag = lag_ms(wall_ms, frame.t_ms)
        if lag is not None:
            self.lags.add(lag)
            if lag > STALE_MS:
                stream.slot.take()
                self.frames_skipped += 1
                self.stale_frames += 1
                return
        speaking = person.feeder is not None and person.feeder.segmenter.in_answer
        full_due = person.last_full_t is None or frame.t_ms - person.last_full_t >= FULL_SAMPLE_INTERVAL_MS
        crop_due = (
            not full_due
            and speaking
            and person.last_box is not None
            and (person.last_any_t is None or frame.t_ms - person.last_any_t >= CROP_INTERVAL_MS)
        )
        if not full_due and not crop_due:
            return
        stream.slot.take()
        crop = None if full_due else person.last_box
        sample, busy = self.deps.face_pool.analyse(frame, crop, self.deps.analysis_timeout_s)
        if sample is None:
            self.frames_skipped += 1
            return
        self.frames_analysed += 1
        self.busy_ms += busy
        person.last_any_t = frame.t_ms
        if full_due:
            person.last_full_t = frame.t_ms
        self._on_face_sample(person, frame, sample)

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
        if pid is not None and pid == self.tracker.bot_participant_id:
            if self._interviewer is None:
                self._interviewer = AudioFeeder(self.deps.vad)
            for ev in self._interviewer.feed(t_ms, pcm):
                if ev.kind == "run" and ev.run is not None:
                    self._interviewer_last_run_end = ev.run.end_ms
            return
        self._emit_tracker(self.tracker.on_media(pid, is_host if isinstance(is_host, bool) else None, "audio", t_ms))
        person = self._person(pid, is_host)
        if person is None:
            return
        if person.feeder is None:
            person.feeder = AudioFeeder(self.deps.vad)
        self._speech_events(person, person.feeder.feed(t_ms, pcm))

    def _speech_events(self, person: _Participant, events: list[SpeechEvent]) -> None:
        role = self.tracker.role_of(person.pid)
        for ev in events:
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
        now = self.media_now
        if now is None:
            return
        self._last_tick_media = now
        self._emit_tracker(self.tracker.tick(now))
        for person in list(self._people.values()):
            if person.feeder is not None:
                self._speech_events(person, person.feeder.advance(now))
            camera_on = person.cam_last_t is not None and now - person.cam_last_t <= CAMERA_GAP_MS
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

    def finish(self) -> None:
        """End of the call: flush speech, settle answers, end every open episode."""
        now = self.media_now
        if now is None:
            return
        for person in list(self._people.values()):
            if person.feeder is not None:
                self._speech_events(person, person.feeder.segmenter.flush(now))
            self._settle_answers(person, force=True)
            events: list[RuleEvent] = []
            for rule in person.visual.values():
                events += rule.close(now)
            if person.other is not None:
                events += person.other.close(now)
            self._emit_rule_events(events, person)
        if self._unclear is not None:
            self._end_unclear(now)

    # ── outputs ─────────────────────────────────────────────────────────

    def _emit_tracker(self, outputs: list[object]) -> None:
        for out in outputs:
            if isinstance(out, MapWrite):
                self._sink(MapOut(out))
            elif isinstance(out, UnclearChange):
                if out.kind == "start":
                    self._start_unclear(out)
                else:
                    self._end_unclear(out.t_ms)

    def _start_unclear(self, change: UnclearChange) -> None:
        settings = self._rule("candidate_unclear")
        if settings is None or self._unclear is not None or not self._allow("candidate_unclear"):
            return
        ep = Episode(
            self.deps.ids(),
            "candidate_unclear",
            change.participant_id,
            "provisional",
            change.t_ms,
            None,
            {"humans": change.humans, "guests": change.guests},
        )
        self._unclear = ep
        self._sink(FlagOut("start", ep, settings))

    def _end_unclear(self, t_ms: int) -> None:
        ep = self._unclear
        settings = self._rule("candidate_unclear") or self.bind.rules.get("candidate_unclear")
        self._unclear = None
        if ep is None or settings is None:
            return
        ep.ended_ms = max(t_ms, ep.started_ms)
        ep.measured = {**ep.measured, "duration_s": round((ep.ended_ms - ep.started_ms) / 1000, 1)}
        self._sink(FlagOut("end", ep, settings))

    def _allow(self, rule_id: str) -> bool:
        count = self._episodes.get(rule_id, 0)
        if count >= MAX_EPISODES_PER_RULE:
            self._capped.add(rule_id)
            return False
        self._episodes[rule_id] = count + 1
        return True

    def _emit_rule_events(self, events: list[RuleEvent], person: _Participant) -> None:
        for ev in events:
            ep = ev.episode
            settings = self.bind.rules.get(ep.rule_id)
            if settings is None:
                continue
            if ev.kind in ("start", "complete"):
                if not self._allow(ep.rule_id):
                    ep.suppressed = True
                    continue
            elif ep.suppressed:
                continue
            self._sink(FlagOut(ev.kind, ep, settings))
            if ep.rule_id in STILL_RULE_IDS:
                if ev.kind == "start":
                    picks = [p for p in person.ring.pick(ep.started_ms, None) if p[0] == 1]
                elif ev.kind == "end":
                    picks = [p for p in person.ring.pick(ep.started_ms, ep.ended_ms) if p[0] in (2, 3)]
                else:
                    picks = person.ring.pick(ep.started_ms, ep.ended_ms)
                for n, still in picks:
                    self._sink(StillOut(ep.detection_id, n, still.jpeg))

    # ── health ──────────────────────────────────────────────────────────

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
            "busy_ms": int(self.busy_ms),
        }
        fields.update(self.resolution.fields())
        if self.first_live_frame_ms is not None:
            fields["first_live_frame_abs_ms"] = int(self.first_live_frame_ms)
        return {k: max(0, int(v)) for k, v in fields.items()}
