"""The post-call pass (design 1.8, contracts 4.4 and 3.3 with ``origin: "post_call"``).

A TEMPORARY production testing aid behind the API's ``R1_MEET_INTEGRITY_POSTCALL`` (addendum A2):
nothing in the watcher depends on it; the live path stands alone.

The job downloads the stored video (may be null: audio only) and the worker's stereo OGG (left = the
candidate side, the meeting audio without the bot; right = the interviewer) to its own disk folder,
then runs the SAME rule state machines as live over the whole call, at higher rates:

- face presence, face count and head direction on whole frames at 5 a second;
- eye and lip measures on face crops cut from the full-resolution frame at up to 10 a second while
  the candidate speaks;
- face continuity every 5 s against a gallery enrolled over the first 3 minutes (8 crops, one per
  22.5 s slot);
- voice continuity on the OGG's left channel with the echo filter, the right channel being the
  interviewer reference (overlap and a live-made embedding bank, as live), baseline from the first
  45 s of speech. The left channel is the whole meeting minus the bot, so another person's voice is
  in it too: voice episodes carry ``channel: mixed_left`` (design 1.8 "partial").

Clock (design 1.7). The stored file's nominal start is ``recording_started_at``. When this machine
still holds the call's capture, its energy envelopes of the live candidate and bot audio are
cross-correlated with the file's own audio to MEASURE the file's offset (``offset_file_ms``,
confidence good | low | none; none = 0, the nominal clock). The OGG is placed against the file's
audio the same way (or against the live envelopes when there is no file; with neither, its start is
taken as ``recording_started_at``). Every detection is sent on Recall's absolute clock.

Scope limits (design 1.8):
- The video rules treat ``video_url`` as a CANDIDATE-ONLY file (a one-person ``gallery_view_v2``
  file or a composite); the API sends null for a ``speaker_view`` file, which can show Lexy's tile.
- When candidate-only inputs are given (this machine's capture of the candidate's own camera, or
  Recall's separate 360p camera parts of the candidate's ids), the video rules run on THOSE, and the
  stored file is not analysed at all: faces in other people's tiles are never counted, and the
  stills come from the same candidate-only frames.
- While the candidate shares the screen, the stored mixed file shows the share: those frames are not
  analysed (the share intervals come from the capture or the screen-share parts; when none is known
  every frame is analysed and episodes carry ``share_known: false``). Camera-off stretches show a
  dark name card in the file: frames whose picture is almost uniformly dark are treated as camera
  off, never as a missing face.
- Not run after the call: ``other_participant_speech`` (needs each person's own audio),
  ``participant_joined`` (the API makes it), ``candidate_unclear`` and ``identity_after_rejoin``
  (need the live participant timeline; a file has no participant ids).

Biometric templates (voice centroid, face gallery) live in this job's memory only and are dropped
with it. The downloaded files are deleted when the job ends, whatever the outcome.
"""

from __future__ import annotations

import asyncio
import heapq
import math
import os
import shutil
import tempfile
from collections import deque
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from . import align
from .capture import CaptureReader, CaptureStore, interval_total, merge_intervals
from .continuity import IdentityHub, threshold_map
from .contracts import (
    RULESET_VERSION,
    STILL_RULE_IDS,
    UUID_RE,
    RuleSettings,
    clean_flat,
    effective_rules,
    iso_ms,
    parse_iso_ms,
)
from .media import DecodedFrame
from .observations import FaceSample, is_present
from .rules import (
    CAMERA_GAP_MS,
    Baseline,
    Episode,
    EyesAwayRule,
    FaceAbsentRule,
    FacesMultipleRule,
    HeadTurnedRule,
    LipMovementRule,
    RuleEvent,
    StillFaceRule,
    TimedSample,
    new_detection_id,
)
from .vad import Answer, AudioFeeder, VadModel

FULL_INTERVAL_MS = 200  # 5 whole frames a second
CROP_INTERVAL_MS = 100  # up to 10 face crops a second while the candidate speaks
LIVE_FULL_INTERVAL_MS = 500
FACE_SLOT_MS = 5_000
FACE_ENROL_SLOT_MS = 22_500  # 8 gallery crops over the first 3 minutes
TICK_MS = 200
ANSWER_SETTLE_MS = 2_000
SAMPLE_BUFFER_MS = 15 * 60_000
MAX_EPISODES_PER_RULE = 50
MAX_STILLS = 150
DARK_MEAN = 40.0  # a camera-off card: dark ...
DARK_STD = 18.0  # ... and almost uniform
FILE_LIVE_MAX_LAG_MS = 120_000
OGG_MAX_LAG_MS = 600_000
POSTCALL_DEADLINE_S = 45 * 60
INTERNAL_PID = 1  # the candidate inside one job when no participant id is known

#: The rules the post-call pass runs (design 1.8), in order.
POSTCALL_RULE_IDS = (
    "face_absent",
    "faces_multiple",
    "still_face_in_view",
    "head_turned_while_speaking",
    "eyes_away_while_speaking",
    "speech_without_lip_movement",
    "voice_mismatch",
    "face_mismatch",
)
FIELDS = frozenset(
    {
        "job_id",
        "booking_id",
        "session_id",
        "round_id",
        "recording_started_at",
        "video_url",
        "audio_url",
        "rules",
        "candidate_only_inputs",
        "audio_started_at_ms",
    }
)
#: contracts v1.5 R20: the ``source`` word of the status answer, from the job's own source word
SOURCE_WORDS = {"file": "file", "capture": "candidate_inputs", "parts": "candidate_inputs", "audio_only": "audio_only"}
PART_FIELDS = frozenset({"participant_id", "type", "start_abs_ms", "duration_ms", "url"})


class RequestError(ValueError):
    def __init__(self, field_name: str) -> None:
        super().__init__(field_name)
        self.field = field_name


# ── request (contracts 4.4) ─────────────────────────────────────────────────


@dataclass(frozen=True)
class Part:
    """One of Recall's separate 360p parts (contracts 4.5 ``fallback_parts`` row)."""

    participant_id: int
    type: str  # webcam | screenshare
    start_abs_ms: int
    duration_ms: int
    url: str


@dataclass(frozen=True)
class CandidateOnly:
    """``candidate_only_inputs`` (contracts v1.5 R19): ``{"capture": bool, "parts": [...]}``."""

    capture: bool
    parts: tuple[Part, ...]


@dataclass(frozen=True)
class PostCallRequest:
    job_id: str
    booking_id: str
    session_id: str | None
    round_id: str | None
    recording_started_ms: int
    video_url: str | None
    audio_url: str | None
    rules: Mapping[str, RuleSettings]
    candidate_only: CandidateOnly | None
    #: contracts v1.5 R19: absolute time of the first sample of the worker's audio (the OGG's
    #: nominal start); None only from an API older than v1.5 (then ``recording_started_ms``)
    audio_started_ms: int | None = None

    @property
    def audio_nominal_ms(self) -> int:
        return self.audio_started_ms if self.audio_started_ms is not None else self.recording_started_ms


def _int(value: object, lo: int = 0, hi: int = 2**53) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        return None
    return value


def parse_parts(raw: object, field_name: str, max_parts: int = 200) -> tuple[Part, ...]:
    if not isinstance(raw, list) or len(raw) > max_parts:
        raise RequestError(field_name)
    out: list[Part] = []
    for row in raw:
        if not isinstance(row, Mapping) or set(row) - PART_FIELDS or PART_FIELDS - set(row):
            raise RequestError(field_name)
        pid = _int(row.get("participant_id"))
        start = _int(row.get("start_abs_ms"))
        dur = _int(row.get("duration_ms"), 0, 24 * 3600 * 1000)
        url = row.get("url")
        kind = row.get("type")
        if pid is None or start is None or dur is None or kind not in ("webcam", "screenshare") or not isinstance(url, str) or not url:
            raise RequestError(field_name)
        out.append(Part(pid, kind, start, dur, url))
    return tuple(out)


def parse_postcall(body: object) -> PostCallRequest:
    if not isinstance(body, Mapping):
        raise RequestError("body")
    for key in body:
        if key not in FIELDS:
            raise RequestError(str(key))
    job_id, booking_id = body.get("job_id"), body.get("booking_id")
    if not isinstance(job_id, str) or not UUID_RE.match(job_id):
        raise RequestError("job_id")
    if not isinstance(booking_id, str) or not UUID_RE.match(booking_id):
        raise RequestError("booking_id")
    ids: dict[str, str | None] = {}
    for key in ("session_id", "round_id"):
        value = body.get(key)
        if value is not None and (not isinstance(value, str) or not UUID_RE.match(value)):
            raise RequestError(key)
        ids[key] = value
    started = parse_iso_ms(body.get("recording_started_at"))
    if started is None:
        raise RequestError("recording_started_at")
    urls: dict[str, str | None] = {}
    for key in ("video_url", "audio_url"):
        value = body.get(key)
        if value is not None and (not isinstance(value, str) or not value or len(value) > 8192):
            raise RequestError(key)
        urls[key] = value
    if urls["video_url"] is None and urls["audio_url"] is None:
        raise RequestError("audio_url")
    audio_started = body.get("audio_started_at_ms")
    if audio_started is not None and _int(audio_started) is None:
        raise RequestError("audio_started_at_ms")
    rules = body.get("rules")
    if not isinstance(rules, Mapping):
        raise RequestError("rules")
    cand = body.get("candidate_only_inputs")
    only: CandidateOnly | None = None
    if cand is not None:
        # R19: exactly {"capture": true|false, "parts": [<4.5 fallback_parts rows>]}
        if not isinstance(cand, Mapping) or set(cand) != {"capture", "parts"}:
            raise RequestError("candidate_only_inputs")
        capture = cand.get("capture")
        if not isinstance(capture, bool):
            raise RequestError("candidate_only_inputs")
        parts = parse_parts(cand.get("parts"), "candidate_only_inputs")
        only = CandidateOnly(capture, parts)
    return PostCallRequest(
        job_id,
        booking_id,
        ids["session_id"],
        ids["round_id"],
        started,
        urls["video_url"],
        urls["audio_url"],
        effective_rules(rules),
        only,
        audio_started,
    )


# ── sources ─────────────────────────────────────────────────────────────────


@dataclass
class VideoSource:
    """Frames for the video rules, on Recall's absolute clock."""

    word: str  # file | capture | parts
    frames: Callable[[], Iterator[DecodedFrame]]
    stills: Callable[[list[int]], dict[int, DecodedFrame]]
    #: True for the stored file: during a share the share fills the picture
    mixed_layout: bool
    share: list[tuple[int, int]] = field(default_factory=list)
    share_known: bool = False
    #: known camera-on time (capture runs, webcam parts); None = unknown (the dark-card test decides)
    camera_on: list[tuple[int, int]] | None = None
    participant_id: int | None = None


def _inside(t: int, spans: list[tuple[int, int]]) -> bool:
    return any(a <= t < b for a, b in spans)


def is_dark_card(frame: DecodedFrame) -> bool:
    """A camera-off card (``gallery_view_v2`` "name on black", our own "Camera off" card): the
    picture is almost uniformly dark. A person in a dim room still has texture well above this."""
    try:
        rgb, _ = frame.image.to_rgb(96)
    except Exception:  # noqa: BLE001
        return False
    arr = np.asarray(rgb, dtype=np.float32)
    if arr.ndim != 3 or arr.size == 0:
        return False
    luma = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
    return float(luma.mean()) < DARK_MEAN and float(luma.std()) < DARK_STD


# ── the analysis core (synchronous; one job's worker thread) ────────────────


@dataclass
class Coverage:
    video_ms: int = 0
    audio_ms: int = 0
    eyes_small_frames: int = 0
    frames_decoded: int = 0
    frames_analysed: int = 0
    dark_frames: int = 0
    share_frames: int = 0


@dataclass
class Finding:
    episode: Episode
    settings: RuleSettings
    #: the vision AI's answer for a ``vlm`` / ``pb_vlm_confirm`` rule (flat, contracts 3.3)
    vlm_verdict: dict[str, Any] | None = None
    engine: str | None = None


def scaled_count_thresholds(t: Mapping[str, float], interval_ms: int) -> dict[str, float]:
    """``faces_multiple`` counts frames: keep the same SPAN of time as live (5 of 6 at 2 a second
    = 3 s) when frames come faster."""
    factor = LIVE_FULL_INTERVAL_MS / interval_ms
    window = max(1, int(round(t["window"] * factor)))
    hits = min(window, max(1, int(math.ceil(t["hits"] * factor))))
    return {**t, "window": window, "hits": hits}


class PostCallAnalyser:
    """Video frames and the OGG's two channels in, finished episodes out. No I/O, no clock."""

    def __init__(
        self,
        rules: Mapping[str, RuleSettings],
        *,
        vad: VadModel,
        face_analyser: Any = None,
        voice_embedder: Any = None,
        face_embedder: Any = None,
        face_cropper: Any = None,
        engine_word: str = "none",
        source: VideoSource | None = None,
        ids: Callable[[], str] = new_detection_id,
        vlm: Any = None,
    ) -> None:
        self.rules = {k: v for k, v in rules.items() if k in POSTCALL_RULE_IDS}
        self.source = source
        self.ids = ids
        self.vlm = vlm
        self.pid = source.participant_id if source is not None and source.participant_id is not None else INTERNAL_PID
        self.coverage = Coverage()
        self.findings: list[Finding] = []
        self._open: dict[str, Finding] = {}
        self._counts: dict[str, int] = {}
        configured = vlm is not None and getattr(vlm, "configured", False)
        #: rules set to a vision-AI engine that ran purpose-built here (no client, or identity rules)
        self.vlm_fallbacks = sum(
            1
            for k, v in self.rules.items()
            if v.enabled and v.engine in ("vlm", "pb_vlm_confirm") and (not configured or k in ("voice_mismatch", "face_mismatch"))
        )
        self._analyser = face_analyser
        video = source is not None and face_analyser is not None
        self.identity = IdentityHub(
            threshold_map(self._enabled_map()),
            ids,
            voice_embedder=voice_embedder,
            face_embedder=face_embedder if video else None,
            face_cropper=face_cropper if video else None,
            restarted=False,
            video=video,
            engine_word=engine_word,
            face_slot_ms=FACE_SLOT_MS,
            face_enrol_slot_ms=FACE_ENROL_SLOT_MS,
        )
        self.identity.set_candidate(self.pid, None)
        self._cand = AudioFeeder(vad, on_frame=self._on_cand_frame if voice_embedder is not None else None)
        self._lexy = AudioFeeder(vad, on_frame=self.identity.on_bot_frame if voice_embedder is not None else None)
        self._lexy_last_end: int | None = None
        self._answers: list[Answer] = []
        self.samples: deque[TimedSample] = deque()
        self.baseline: Baseline | None = None
        self._visual: dict[str, Any] = {}
        self._last_full: int | None = None
        self._last_any: int | None = None
        self._last_box: tuple[int, int, int, int] | None = None
        self._last_count = 0
        self._last_seen_full: int | None = None
        self.now: int | None = None
        self._last_tick: int | None = None
        self._audio_end: int | None = None
        self.vlm_track: Any = None
        if configured and self.source is not None and face_analyser is not None:
            from .engines.vlm import VLM_RULES, VlmTrack

            vlm_rules = {k: v for k, v in self.rules.items() if v.enabled and v.engine == "vlm" and k in VLM_RULES}
            if vlm_rules:
                self.vlm_track = VlmTrack(vlm, vlm_rules, None, ids)
        self._build_visual()

    # ── settings ────────────────────────────────────────────────────────

    def _enabled_map(self) -> dict[str, RuleSettings]:
        return {k: v for k, v in self.rules.items() if v.enabled}

    def _rule(self, rule_id: str) -> RuleSettings | None:
        s = self.rules.get(rule_id)
        return s if s is not None and s.enabled else None

    def _pb_rule(self, rule_id: str) -> RuleSettings | None:
        """The settings when the purpose-built engine runs this rule (not when the vision AI does)."""
        s = self._rule(rule_id)
        if s is not None and self.vlm_track is not None and rule_id in self.vlm_track.rules:
            return None
        return s

    def _build_visual(self) -> None:
        if self.source is None or self._analyser is None:
            return
        role = lambda: "candidate"  # noqa: E731
        still = self._pb_rule("still_face_in_view")
        if still is not None:
            self._visual["still_face_in_view"] = StillFaceRule(still.thresholds, self.pid, role, self.ids, interval_ms=FULL_INTERVAL_MS)
        multi = self._pb_rule("faces_multiple")
        if multi is not None:
            sf = self._visual.get("still_face_in_view")
            self._visual["faces_multiple"] = FacesMultipleRule(
                scaled_count_thresholds(multi.thresholds, FULL_INTERVAL_MS),
                self.pid,
                role,
                self.ids,
                is_still=sf.is_still if sf is not None else None,
            )
        absent = self._pb_rule("face_absent")
        if absent is not None:
            self._visual["face_absent"] = FaceAbsentRule(absent.thresholds, self.pid, role, self.ids, interval_ms=FULL_INTERVAL_MS)
        for rule_id, cls in (
            ("head_turned_while_speaking", HeadTurnedRule),
            ("eyes_away_while_speaking", EyesAwayRule),
            ("speech_without_lip_movement", LipMovementRule),
        ):
            settings = self._pb_rule(rule_id)
            if settings is not None:
                self._visual[rule_id] = cls(settings.thresholds, self.pid, role, self.ids)
        eyes = self._rule("eyes_away_while_speaking")
        self.baseline = Baseline(min_eye_px=eyes.thresholds["min_eye_px"] if eyes else 20.0)

    # ── audio ───────────────────────────────────────────────────────────

    def _on_cand_frame(self, t_ms: int, frame: np.ndarray, voiced: bool) -> None:
        self.identity.on_audio_frame(self.pid, "candidate", t_ms, frame, voiced)

    def on_audio(self, t_ms: int, left: bytes, right: bytes | None) -> None:
        """One chunk of the OGG (16 kHz S16LE per channel) on the absolute clock."""
        self._advance(t_ms)
        if right is not None:
            for ev in self._lexy.feed(t_ms, right):
                if ev.kind == "run" and ev.run is not None:
                    self._lexy_last_end = ev.run.end_ms
        for ev in self._cand.feed(t_ms, left):
            if ev.kind == "answer_end" and ev.answer is not None:
                self._answers.append(ev.answer)
        n = len(left) // 2
        self.coverage.audio_ms += n * 1000 // 16_000
        end = t_ms + n * 1000 // 16_000
        self._audio_end = end if self._audio_end is None else max(self._audio_end, end)

    # ── video ───────────────────────────────────────────────────────────

    def _excluded(self, t: int) -> str | None:
        src = self.source
        if src is not None and not src.mixed_layout and _inside(t, src.share):
            return "share"
        if self._lexy.segmenter.voiced_now or (self._lexy_last_end is not None and t - self._lexy_last_end <= 300):
            return "interviewer"
        return None

    def on_frame(self, frame: DecodedFrame) -> None:
        src = self.source
        if src is None or self._analyser is None:
            return
        self._advance(frame.t_ms)
        self.coverage.frames_decoded += 1
        t = frame.t_ms
        full_due = self._last_full is None or t - self._last_full >= FULL_INTERVAL_MS
        speaking = self._cand.segmenter.in_answer
        crop_due = (
            not full_due and speaking and self._last_box is not None and (self._last_any is None or t - self._last_any >= CROP_INTERVAL_MS)
        )
        if not full_due and not crop_due:
            return
        if src.mixed_layout and src.share and _inside(t, src.share):
            if full_due:
                self._last_full = t
                self.coverage.share_frames += 1
            return
        if src.camera_on is not None and not _inside(t, src.camera_on):
            if full_due:
                self._last_full = t
            return
        if full_due and src.camera_on is None and src.word == "file" and is_dark_card(frame):
            self._last_full = t
            self.coverage.dark_frames += 1
            return
        sample = self._analyser.analyse(frame, None if full_due else self._last_box)
        self.coverage.frames_analysed += 1
        self._last_any = t
        if full_due:
            if self._last_seen_full is not None and t - self._last_seen_full <= CAMERA_GAP_MS:
                self.coverage.video_ms += t - self._last_seen_full
            self._last_full = t
            self._last_seen_full = t
        self._on_sample(frame, sample)
        if full_due and self.vlm_track is not None:
            self._events(self.vlm_track.on_frame(frame, self._excluded(t)), engine="vlm")

    def _on_sample(self, frame: DecodedFrame, sample: FaceSample) -> None:
        present = [f for f in sample.faces if is_present(f)]
        if sample.full_frame:
            self._last_count = len(present)
        primary = sample.primary if sample.primary is not None and is_present(sample.primary) else None
        if primary is not None:
            half_w, half_h = primary.w * frame.width * 0.9, primary.h * frame.height * 0.9
            cx, cy = primary.cx * frame.width, primary.cy * frame.height
            self._last_box = (
                max(0, int(cx - half_w)),
                max(0, int(cy - half_h)),
                min(frame.width, int(cx + half_w)),
                min(frame.height, int(cy + half_h)),
            )
            eyes = self._rule("eyes_away_while_speaking")
            if eyes is not None and (primary.eye_px or 0) < eyes.thresholds["min_eye_px"]:
                self.coverage.eyes_small_frames += 1
        elif sample.full_frame:
            self._last_box = None
        ts = TimedSample(sample, self._last_count, self._excluded(sample.t_ms))
        self.samples.append(ts)
        while self.samples and self.samples[0].t_ms < sample.t_ms - SAMPLE_BUFFER_MS:
            self.samples.popleft()
        if self.baseline is not None:
            self.baseline.collect(ts, self._cand.segmenter.in_answer)
        events: list[RuleEvent] = []
        for rule_id in ("still_face_in_view", "faces_multiple", "face_absent"):
            rule = self._visual.get(rule_id)
            if rule is not None:
                events += rule.on_sample(ts)
        self._events(events)
        self._identity(self.identity.on_face_sample(self.pid, "candidate", frame, sample, ts.faces_in_view))

    # ── time ────────────────────────────────────────────────────────────

    def _advance(self, t: int) -> None:
        self.now = t if self.now is None else max(self.now, t)
        if self._last_tick is None or self.now - self._last_tick >= TICK_MS:
            self.tick()

    def tick(self) -> None:
        now = self.now
        if now is None:
            return
        self._last_tick = now
        camera_on = self._last_seen_full is not None and now - self._last_seen_full <= CAMERA_GAP_MS
        events: list[RuleEvent] = []
        for rule_id in ("face_absent", "faces_multiple"):
            rule = self._visual.get(rule_id)
            if rule is not None:
                events += rule.on_tick(now, camera_on)
        self._events(events)
        if self.vlm_track is not None:
            self._events(self.vlm_track.tick(now), engine="vlm")
        self._settle(now, force=False)
        self._identity(self.identity.tick(now))

    def _settle(self, now: int, force: bool) -> None:
        keep: list[Answer] = []
        for answer in self._answers:
            if force or now - answer.end_ms >= ANSWER_SETTLE_MS:
                samples = list(self.samples)
                events: list[RuleEvent] = []
                for rule_id in ("head_turned_while_speaking", "eyes_away_while_speaking", "speech_without_lip_movement"):
                    rule = self._visual.get(rule_id)
                    if rule is not None and self.baseline is not None:
                        events += rule.on_answer(answer, samples, self.baseline)
                self._events(events)
                if self.vlm_track is not None:
                    self._events(self.vlm_track.on_answer(answer), engine="vlm")
            else:
                keep.append(answer)
        self._answers = keep

    def finish(self) -> list[Finding]:
        now = self.now
        if now is None:
            return self.findings
        if self._audio_end is not None:
            for ev in self._cand.segmenter.flush(self._audio_end):
                if ev.kind == "answer_end" and ev.answer is not None:
                    self._answers.append(ev.answer)
        self._settle(now, force=True)
        events: list[RuleEvent] = []
        for rule in self._visual.values():
            events += rule.close(now)
        self._events(events)
        if self.vlm_track is not None:
            self._events(self.vlm_track.close(now), engine="vlm")
        self._identity(self.identity.finish(now))
        self.identity.drop_templates()
        return self.findings

    # ── episodes ────────────────────────────────────────────────────────

    def _identity(self, outputs: list[object]) -> None:
        self._events([o for o in outputs if isinstance(o, RuleEvent)])

    def _events(self, events: list[RuleEvent], engine: str | None = None) -> None:
        for ev in events:
            ep = ev.episode
            settings = self.rules.get(ep.rule_id)
            if settings is None:
                continue
            if ev.kind in ("start", "complete"):
                count = self._counts.get(ep.rule_id, 0)
                if count >= MAX_EPISODES_PER_RULE:
                    ep.suppressed = True
                    continue
                self._counts[ep.rule_id] = count + 1
                finding = Finding(ep, settings, engine=engine)
                if ev.kind == "complete":
                    self.findings.append(finding)
                else:
                    self._open[ep.detection_id] = finding
            elif not ep.suppressed:
                finding = self._open.pop(ep.detection_id, None)
                if finding is not None:
                    self.findings.append(finding)


# ── the stills plan ─────────────────────────────────────────────────────────


def still_times(findings: list[Finding], limit: int = MAX_STILLS) -> list[tuple[str, int, int]]:
    """(detection_id, n, abs_ms): start, middle and end of every visual episode (at most 3 each)."""
    out: list[tuple[str, int, int]] = []
    for f in findings:
        ep = f.episode
        if ep.rule_id not in STILL_RULE_IDS:
            continue
        times = [ep.started_ms]
        if ep.ended_ms is not None and ep.ended_ms - ep.started_ms >= 1000:
            times += [(ep.started_ms + ep.ended_ms) // 2, ep.ended_ms]
        for n, t in enumerate(times, start=1):
            out.append((ep.detection_id, n, t))
            if len(out) >= limit:
                return out
    return out


# ── the job ─────────────────────────────────────────────────────────────────


@dataclass
class JobDeps:
    """What a job needs from the process (engines are shared read-only; one face analyser per job)."""

    vad: VadModel
    make_face_analyser: Callable[[], Any] | None = None
    still_encoder: Any = None
    voice_embedder: Any = None
    face_embedder: Any = None
    face_cropper: Any = None
    voice_engine_word: str = "none"
    vlm: Any = None
    work_root: str = "/tmp/r1-watch-jobs"


@dataclass
class PostCallResult:
    findings: list[Finding]
    stills: list[tuple[str, int, bytes]]
    coverage: Coverage
    offset_file: align.Offset
    offset_audio: align.Offset
    source_word: str
    vlm_fallbacks: int
    participant_id: int | None = None


def _energy_from_audio(path: str, cancel: Any) -> tuple[align.Envelope | None, align.Envelope | None, align.Envelope | None, int]:
    """(mix, left, right) envelopes of a file's audio on its own clock (0 = stream start) + length."""
    from .mediafile import iter_audio

    rows_mix: list[tuple[int, int, float]] = []
    rows_l: list[tuple[int, int, float]] = []
    rows_r: list[tuple[int, int, float]] = []
    end = 0
    for t, chunk in iter_audio(path, cancel=cancel):
        left = chunk[:, 0]
        right = chunk[:, 1] if chunk.shape[1] > 1 else None
        mono = left if right is None else (left + right) * 0.5
        rows_mix += align.pcm_rows(t, mono)
        rows_l += align.pcm_rows(t, left)
        if right is not None:
            rows_r += align.pcm_rows(t, right)
        end = t + len(chunk) * 1000 // 16_000
    return (
        align.envelope(rows_mix, start_ms=0),
        align.envelope(rows_l, start_ms=0),
        align.envelope(rows_r, start_ms=0) if rows_r else None,
        end,
    )


def _live_envelopes(reader: CaptureReader | None, pids: set[int] | None) -> tuple[align.Envelope | None, align.Envelope | None]:
    """(candidate + bot mix, candidate only) of the live call, from the capture's energy tracks."""
    if reader is None:
        return None, None
    cand: list[align.Envelope | None] = []
    bot: align.Envelope | None = None
    for track in reader.energy_tracks():
        env = align.envelope(reader.energy(track))
        if track == "bot":
            bot = env
        elif pids is None or (track[1:].isdigit() and int(track[1:]) in pids):
            cand.append(env)
    cand_mix = align.mix(cand)
    return align.mix([cand_mix, bot]), cand_mix


def _merge_streams(
    audio: Iterator[tuple[int, bytes, bytes | None]] | None, frames: Iterator[DecodedFrame] | None
) -> Iterator[tuple[int, int, Any]]:
    """Audio chunks and video frames in time order (audio first on a tie, so speech is known)."""
    streams = []
    if audio is not None:
        streams.append(((t, 0, (left, right)) for t, left, right in audio))
    if frames is not None:
        streams.append((f.t_ms, 1, f) for f in frames)
    return heapq.merge(*streams, key=lambda x: (x[0], x[1]))


def analyse(
    req: PostCallRequest,
    deps: JobDeps,
    *,
    video_path: str | None,
    audio_path: str | None,
    part_paths: dict[int, str],
    reader: CaptureReader | None,
    cancel: Any,
) -> PostCallResult:
    """The whole job after the downloads (blocking; runs on a worker thread)."""
    from .mediafile import iter_annexb, iter_audio, iter_video, seek_frames, to_s16le

    only = req.candidate_only
    cand_pids: set[int] | None = None
    if only is not None and only.parts:
        cand_pids = {p.participant_id for p in only.parts}
    elif reader is not None and reader.candidate_pids():
        cand_pids = reader.candidate_pids()

    # 1. clocks (design 1.7)
    live_mix, live_cand = _live_envelopes(reader, cand_pids)
    file_env = None
    offset_file = align.NONE
    if video_path is not None:
        file_env, _l, _r, _end = _energy_from_audio(video_path, cancel)
        offset_file = align.measure(live_mix, file_env, nominal_ms=req.recording_started_ms, max_lag_ms=FILE_LIVE_MAX_LAG_MS)
    file_abs0 = req.recording_started_ms + offset_file.offset_ms
    # The OGG's nominal start is ``audio_started_at_ms`` (contracts v1.5 R19); a measurement
    # replaces it. ``offset_audio.offset_ms`` is always "add to the nominal start" (R20).
    audio_nominal = req.audio_nominal_ms
    offset_audio = align.NONE
    ogg_abs0 = audio_nominal
    if audio_path is not None:
        ogg_mix, ogg_left, _ogg_right, _ogg_end = _energy_from_audio(audio_path, cancel)
        if file_env is not None:
            # the file's envelope starts at 0 = file_abs0
            rel = align.measure(file_env, ogg_mix, nominal_ms=audio_nominal - file_abs0, max_lag_ms=OGG_MAX_LAG_MS)
            if rel.confidence != "none":
                offset_audio = rel
                ogg_abs0 = audio_nominal + rel.offset_ms
        if offset_audio.confidence == "none" and live_cand is not None:
            rel = align.measure(live_cand, ogg_left, nominal_ms=audio_nominal, max_lag_ms=OGG_MAX_LAG_MS)
            if rel.confidence != "none":
                offset_audio = rel
                ogg_abs0 = audio_nominal + rel.offset_ms

    # 2. the video source
    source: VideoSource | None = None
    share: list[tuple[int, int]] = []
    share_known = False
    if only is not None and only.parts:
        share = merge_intervals([(p.start_abs_ms, p.start_abs_ms + p.duration_ms) for p in only.parts if p.type == "screenshare"])
        share_known = True
    elif reader is not None:
        share = reader.intervals("screenshare", cand_pids)
        share_known = True
    use_capture = only is not None and only.capture and reader is not None and bool(reader.intervals("webcam", cand_pids))
    if use_capture:
        assert reader is not None
        pids = sorted(pid for pid, kind in reader.streams if kind == "webcam" and (cand_pids is None or pid in cand_pids))

        def cap_frames() -> Iterator[DecodedFrame]:
            iters = [iter_annexb(reader.access_units(pid, "webcam"), cancel=cancel) for pid in pids]
            return heapq.merge(*iters, key=lambda f: f.t_ms)

        source = VideoSource(
            "capture",
            cap_frames,
            lambda targets: _sequential_stills(cap_frames(), targets),
            mixed_layout=False,
            share=share,
            share_known=True,
            camera_on=reader.intervals("webcam", cand_pids),
            participant_id=pids[0] if len(pids) == 1 else None,
        )
    elif only is not None and any(p.type == "webcam" for p in only.parts):
        cams = sorted(((i, p) for i, p in enumerate(only.parts) if p.type == "webcam"), key=lambda ip: ip[1].start_abs_ms)
        cam_pids = {p.participant_id for _i, p in cams}

        def part_frames() -> Iterator[DecodedFrame]:
            iters = [iter_video(part_paths[i], p.start_abs_ms, cancel=cancel) for i, p in cams if i in part_paths]
            return heapq.merge(*iters, key=lambda f: f.t_ms)

        source = VideoSource(
            "parts",
            part_frames,
            lambda targets: _sequential_stills(part_frames(), targets),
            mixed_layout=False,
            share=share,
            share_known=True,
            camera_on=merge_intervals([(p.start_abs_ms, p.start_abs_ms + p.duration_ms) for _i, p in cams]),
            participant_id=next(iter(cam_pids)) if len(cam_pids) == 1 else None,
        )
    elif video_path is not None and not (only is not None and only.capture):
        vp = video_path
        cam_on = reader.intervals("webcam", cand_pids) if reader is not None and reader.complete() else None
        source = VideoSource(
            "file",
            lambda: iter_video(vp, file_abs0, cancel=cancel),
            lambda targets: seek_frames(vp, file_abs0, targets),
            mixed_layout=True,
            share=share,
            share_known=share_known,
            camera_on=cam_on,
            participant_id=next(iter(cand_pids)) if cand_pids is not None and len(cand_pids) == 1 else None,
        )
    # candidate-only inputs were asked for but are not here: the stored file may show other people,
    # so the video rules do not run (audio rules still do) - never count another person's face.

    analyser_impl = deps.make_face_analyser() if (source is not None and deps.make_face_analyser is not None) else None
    if source is None:
        source_word = "audio_only" if audio_path is not None else "none"
    else:
        source_word = source.word
    try:
        core = PostCallAnalyser(
            req.rules,
            vad=deps.vad,
            face_analyser=analyser_impl,
            voice_embedder=deps.voice_embedder if audio_path is not None else None,
            face_embedder=deps.face_embedder,
            face_cropper=deps.face_cropper,
            engine_word=deps.voice_engine_word,
            source=source if analyser_impl is not None else None,
            vlm=deps.vlm,
        )

        def audio_chunks() -> Iterator[tuple[int, bytes, bytes | None]]:
            assert audio_path is not None
            for t, chunk in iter_audio(audio_path, cancel=cancel):
                left = to_s16le(chunk[:, 0])
                right = to_s16le(chunk[:, 1]) if chunk.shape[1] > 1 else None
                yield ogg_abs0 + t, left, right

        frames = source.frames() if (source is not None and analyser_impl is not None) else None
        for t, kind, item in _merge_streams(audio_chunks() if audio_path is not None else None, frames):
            if cancel is not None and cancel.is_set():
                from .mediafile import MediaError

                raise MediaError("cancelled")
            if kind == 0:
                core.on_audio(t, item[0], item[1])
            else:
                core.on_frame(item)
        findings = core.finish()
    finally:
        closer = getattr(analyser_impl, "close", None)
        if callable(closer):
            closer()
    _annotate(findings, source, share_known, offset_file, offset_audio, audio_path is not None)

    # 3. stills from the same frames the rules saw (the stored file, or the candidate-only inputs)
    stills: list[tuple[str, int, bytes]] = []
    plan = still_times(findings) if source is not None and deps.still_encoder is not None else []
    if plan:
        frames_at = source.stills([t for _d, _n, t in plan]) if source is not None else {}
        used: set[tuple[str, int]] = set()
        for det, n, t in plan:
            frame = frames_at.get(t)
            if frame is None:
                continue
            key = (det, frame.t_ms)
            if key in used:
                continue
            used.add(key)
            jpeg = deps.still_encoder.encode(frame)
            if jpeg:
                stills.append((det, n, jpeg))
    _confirm(findings, stills, deps.vlm)
    pid = source.participant_id if source is not None else None
    if pid is None and cand_pids is not None and len(cand_pids) == 1:
        pid = next(iter(cand_pids))
    return PostCallResult(findings, stills, core.coverage, offset_file, offset_audio, source_word, core.vlm_fallbacks, pid)


def _confirm(findings: list[Finding], stills: list[tuple[str, int, bytes]], vlm: Any) -> None:
    """``pb_vlm_confirm``: the vision AI's verdict on each purpose-built episode's stills."""
    wanted = [f for f in findings if f.settings.engine == "pb_vlm_confirm" and f.engine is None]
    if not wanted:
        return
    if vlm is None or not getattr(vlm, "configured", False):
        return  # the purpose-built result stands; counted in vlm_fallbacks
    from .engines.vlm import VlmBudget

    budget = VlmBudget()
    by_det: dict[str, list[bytes]] = {}
    for det, _n, jpeg in stills:
        by_det.setdefault(det, []).append(jpeg)
    for f in wanted:
        jpegs = by_det.get(f.episode.detection_id, [])
        f.vlm_verdict = vlm.confirm(f.episode.rule_id, jpegs, budget) if jpegs else {"status": "no_stills"}
        f.engine = "pb_vlm_confirm"


def _sequential_stills(frames: Iterator[DecodedFrame], targets: list[int]) -> dict[int, DecodedFrame]:
    """One pass over ``frames`` keeping the frame nearest each target (sources without seeking)."""
    wanted = sorted(set(targets))
    best: dict[int, DecodedFrame] = {}
    i = 0
    for frame in frames:
        while i < len(wanted) and frame.t_ms > wanted[i] + 3000:
            i += 1
        if i >= len(wanted):
            break
        for target in wanted[i:]:
            if frame.t_ms < target - 3000:
                break
            cur = best.get(target)
            if cur is None or abs(frame.t_ms - target) < abs(cur.t_ms - target):
                best[target] = frame
    return best


def _annotate(
    findings: list[Finding],
    source: VideoSource | None,
    share_known: bool,
    offset_file: align.Offset,
    offset_audio: align.Offset,
    has_audio: bool,
) -> None:
    for f in findings:
        m = f.episode.measured
        m["pass_fps"] = 5
        m["clock"] = offset_file.confidence if source is not None and source.word == "file" else "absolute"
        m["audio_clock"] = offset_audio.confidence if has_audio else "none"
        if source is not None and f.episode.rule_id not in ("voice_mismatch",):
            m["source"] = source.word
            if source.word == "file":
                m["share_known"] = share_known
        if f.episode.rule_id == "voice_mismatch":
            m["channel"] = "mixed_left"


# ── wire bodies (contracts 3.3, origin post_call) ───────────────────────────


def flag_body(req: PostCallRequest, finding: Finding, participant_id: int | None) -> dict[str, Any]:
    """One complete post-call flag. ``participant_id`` is the candidate's id when the job knows it
    (capture roles, candidate-only parts); a stored file has none, so it is null (proposal)."""
    ep = finding.episode
    return {
        "booking_id": req.booking_id,
        "epoch": 0,
        "origin": "post_call",
        "detection_id": ep.detection_id,
        "rule_id": ep.rule_id,
        "rule_version": RULESET_VERSION,
        "engine": finding.engine or finding.settings.reported_engine,
        "participant_role": "candidate",
        "participant_id": participant_id,
        "started_at": iso_ms(ep.started_ms),
        "ended_at": iso_ms(ep.ended_ms if ep.ended_ms is not None else ep.started_ms),
        "measured": clean_flat(ep.measured),
        "thresholds": clean_flat(dict(finding.settings.thresholds)),
        "vlm_verdict": clean_flat(finding.vlm_verdict) if finding.vlm_verdict else None,
        "job_id": req.job_id,
    }


def status_body(job: Any, result: dict[str, Any] | None) -> dict[str, Any]:
    """``GET /v1/postcall/<id>`` (contracts 4.4 with v1.5 R20). ``source`` is null until the job is
    done (R20 lists only file | candidate_inputs | audio_only, so nothing is invented before)."""
    r = result or {}
    return {
        "status": job.status,
        "coverage": r.get("coverage", {"video_s": 0, "audio_s": 0, "eyes_small_frames": 0}),
        "offset_file_ms": int(r.get("offset_file_ms", 0)),
        "offset_file_confidence": r.get("offset_file_confidence", "none"),
        "offset_audio_ms": int(r.get("offset_audio_ms", 0)),
        "offset_audio_confidence": r.get("offset_audio_confidence", "none"),
        "source": r.get("source"),
        "error": job.error,
    }


# ── the async runner (downloads, analysis thread, delivery) ─────────────────


@dataclass
class JobContext:
    http: Any
    api: Any
    allowed_hosts: frozenset[str]
    capture: CaptureStore | None
    deps: JobDeps
    log: Any
    limits: Any = None


async def run_postcall(job: Any, req: PostCallRequest, ctx: JobContext) -> dict[str, Any]:
    from .jobs import JobFailed
    from .mediafile import MediaError
    from .outbox import FlagOutbox, Op
    from .transfer import JobBudget, TransferError, download

    os.makedirs(ctx.deps.work_root, mode=0o700, exist_ok=True)
    work = tempfile.mkdtemp(prefix="pc-", dir=ctx.deps.work_root)
    reader: CaptureReader | None = None
    try:
        budget = JobBudget()
        video_path = audio_path = None
        part_paths: dict[int, str] = {}
        try:
            if req.video_url is not None:
                video_path = os.path.join(work, "video.mp4")
                await download(ctx.http, req.video_url, video_path, ctx.allowed_hosts, budget, ctx.limits)
            if req.audio_url is not None:
                audio_path = os.path.join(work, "audio.ogg")
                await download(ctx.http, req.audio_url, audio_path, ctx.allowed_hosts, budget, ctx.limits)
            only = req.candidate_only
            if only is not None and not only.capture:
                for i, part in enumerate(only.parts):
                    if part.type != "webcam":
                        continue  # a share part is only needed for its times
                    path = os.path.join(work, f"part{i}.mp4")
                    await download(ctx.http, part.url, path, ctx.allowed_hosts, budget, ctx.limits, recall_media=True)
                    part_paths[i] = path
        except TransferError as exc:
            raise JobFailed(exc.word) from None
        if ctx.capture is not None:
            reader = await asyncio.to_thread(ctx.capture.acquire, req.booking_id)
        try:
            result: PostCallResult = await asyncio.to_thread(
                analyse,
                req,
                ctx.deps,
                video_path=video_path,
                audio_path=audio_path,
                part_paths=part_paths,
                reader=reader,
                cancel=job.cancel,
            )
        except MediaError as exc:
            raise JobFailed("cancelled" if exc.word == "cancelled" else "media_unusable") from None
        if video_path is not None and result.coverage.frames_decoded == 0 and result.source_word == "file":
            raise JobFailed("video_unusable")
        if audio_path is not None and result.coverage.audio_ms == 0:
            raise JobFailed("audio_unusable")
        source = SOURCE_WORDS.get(result.source_word)
        if source is None:
            # video only, and the candidate-only inputs it asked for are not here: nothing could be
            # checked without counting other people's faces (design 1.8 scope limits)
            raise JobFailed("no_candidate_video")

        outbox = FlagOutbox(ctx.api, ctx.allowed_hosts, ctx.log, on_stale=lambda: None, drain_s=600.0)
        outbox.start()
        stills_by_det: dict[str, list[tuple[int, bytes]]] = {}
        for det, n, jpeg in result.stills:
            stills_by_det.setdefault(det, []).append((n, jpeg))
        for finding in result.findings:
            det = finding.episode.detection_id
            outbox.put(Op("start", flag_body(req, finding, result.participant_id), detection_id=det))
            for n, jpeg in stills_by_det.get(det, []):
                # contracts v1.5 R21: a post-call still carries the job's id, like its flag (M1)
                body = {"booking_id": req.booking_id, "epoch": 0, "detection_id": det, "job_id": req.job_id}
                outbox.put(Op("still", body, detection_id=det, n=n, jpeg=jpeg))
        outbox.close()
        drained = await outbox.wait_drained(660.0)
        if outbox.erased:
            raise JobFailed("erased")
        if outbox.unknown_job:
            raise JobFailed("unknown_job")
        if not drained:
            outbox.stop()
            raise JobFailed("api_unavailable")
        cov = result.coverage
        return {
            "coverage": {
                "video_s": int(cov.video_ms // 1000),
                "audio_s": int(cov.audio_ms // 1000),
                "eyes_small_frames": int(cov.eyes_small_frames),
            },
            "offset_file_ms": int(result.offset_file.offset_ms),
            "offset_file_confidence": result.offset_file.confidence if video_path is not None else "none",
            "offset_audio_ms": int(result.offset_audio.offset_ms),
            "offset_audio_confidence": result.offset_audio.confidence if audio_path is not None else "none",
            "flags": len(result.findings),
            "source": source,
        }
    finally:
        if reader is not None and ctx.capture is not None:
            ctx.capture.release(req.booking_id)
        shutil.rmtree(work, ignore_errors=True)


def coverage_total(spans: list[tuple[int, int]]) -> int:
    return interval_total(spans)
