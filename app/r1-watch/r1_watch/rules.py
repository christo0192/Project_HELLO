"""The live rules: pure state machines over observations (design section 5, addendum A1 and A5).

No I/O, no clock: every input carries its own time on Recall's absolute clock, and every rule
returns ``RuleEvent``s (``start``, ``end`` or ``complete`` = start and end at once). Thresholds come
from bind (contracts section 7 defaults when a value is missing or invalid). ``measured`` holds only
numbers and closed words.

Exclusions for the head, eye and lip rules (a sample is not counted, its time is reported as
``excluded_s``): the participant is sharing their screen, or the interviewer (Lexy) is speaking as
far as the bot's own audio stream shows it. A camera that is off produces no samples at all, so no
visual rule can start on it, and an open ``face_absent`` episode ends when the frames stop.
"""

from __future__ import annotations

import statistics
import uuid
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Literal

from .contracts import IdentityRule
from .observations import Face, FaceSample, is_present
from .vad import Answer, VoicedRun

FULL_SAMPLE_INTERVAL_MS = 500  # 2 frames a second for presence, count and head
EYE_BLINK_EAR = 0.18
BASELINE_SPEECH_MS = 90_000
BASELINE_MIN_SAMPLES = 20
END_HITS = 4  # "a face in 4 of 5 frames" / "one face or none in 4 of 5 frames"
END_WINDOW = 5
CAMERA_GAP_MS = 2_000
#: ``measured.ended_by`` of an episode the watcher ends because its analysis of that stream stops
#: (task B4 M7): the call ended; the socket was lost; a newer socket for the booking took over (this
#: machine or another); the machine shuts down; the id turned out to be a possible rejoin of the
#: candidate (``other`` -> ``provisional``); the id was the bot's own (taken back)
ENDED_BY_CLOSE = ("call_end", "socket_lost", "superseded", "shutdown", "reclassified", "not_candidate")
STILL_ASSOC = 0.06  # normalised centre distance that is "the same face"
STILL_TOLERANCE = 0.015  # normalised centre distance within which a face has "not moved"
STILL_SIZE_TOLERANCE = 0.08
STILL_GONE_MS = 10_000
STILL_MIN_PRESENCE = 0.6
MAX_STILL_TRACKS = 8
LIP_DELTA = 0.035  # change in lip opening between samples that counts as movement
LIP_OPEN = 0.08  # an opening this wide counts as movement on its own
LIP_PAIR_MS = 600
LIP_MIN_COVERAGE = 0.5
LIP_MAX_DT_MS = 400  # a lip sample stands for at most two crop intervals (5 a second)
MAX_SAMPLE_DT_MS = 1_000


def new_detection_id() -> str:
    return str(uuid.uuid4())


@dataclass
class Episode:
    detection_id: str
    rule_id: str
    participant_id: int | None
    role: str
    started_ms: int
    ended_ms: int | None = None
    measured: dict = field(default_factory=dict)
    #: set when the per-call episode cap swallowed the start, so the end is swallowed too
    suppressed: bool = False


@dataclass(frozen=True)
class RuleEvent:
    kind: Literal["start", "end", "complete"]
    episode: Episode


@dataclass(frozen=True)
class TimedSample:
    sample: FaceSample
    #: faces in view: the count of this sample when whole-frame, else of the last whole-frame one
    faces_in_view: int
    #: None, or a closed word for why this moment does not count ("share", "interviewer")
    excluded: str | None = None

    @property
    def t_ms(self) -> int:
        return self.sample.t_ms


IdFactory = Callable[[], str]
RoleFn = Callable[[], str]


class _RuleBase:
    rule_id = ""

    def __init__(self, thresholds: Mapping[str, float], participant_id: int | None, role: RoleFn, ids: IdFactory) -> None:
        self.t = thresholds
        self.pid = participant_id
        self._role = role
        self._ids = ids
        self.open: Episode | None = None

    def _start(self, t_ms: int, measured: dict) -> RuleEvent:
        self.open = Episode(self._ids(), self.rule_id, self.pid, self._role(), t_ms, None, dict(measured))
        return RuleEvent("start", self.open)

    def _end(self, t_ms: int, measured: dict) -> RuleEvent:
        assert self.open is not None
        ep = self.open
        ep.ended_ms = max(t_ms, ep.started_ms)
        ep.measured = {**ep.measured, **measured}
        self.open = None
        return RuleEvent("end", ep)

    def _complete(self, start_ms: int, end_ms: int, measured: dict) -> RuleEvent:
        ep = Episode(self._ids(), self.rule_id, self.pid, self._role(), start_ms, max(end_ms, start_ms), dict(measured))
        return RuleEvent("complete", ep)

    def close(self, t_ms: int, reason: str = "call_end") -> list[RuleEvent]:
        """End the open episode: the call ended (``call_end``) or this socket's analysis stops for
        another reason (``ENDED_BY_CLOSE`` words, task B4 M7)."""
        if self.open is None:
            return []
        dur = (t_ms - self.open.started_ms) / 1000
        return [self._end(t_ms, {"duration_s": round(max(dur, 0.0), 1), "ended_by": reason})]


# ── face_absent ─────────────────────────────────────────────────────────────


class FaceAbsentRule(_RuleBase):
    rule_id = "face_absent"

    def __init__(
        self,
        *args: object,
        interval_ms: int = FULL_SAMPLE_INTERVAL_MS,
        end_hits: int = END_HITS,
        end_window: int = END_WINDOW,
        **kwargs: object,
    ) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._interval = interval_ms
        #: PR 4: the presence-only instance ends on 5 of 6; the flag rule keeps the 4 of 5 defaults
        self._end_hits = end_hits
        self._end_window = end_window
        self._samples: deque[tuple[int, bool]] = deque(maxlen=4096)
        self._history_since: int | None = None
        self._last_t: int | None = None

    def on_sample(self, ts: TimedSample) -> list[RuleEvent]:
        s = ts.sample
        if not s.full_frame:
            return []
        if self._last_t is not None and s.t_ms - self._last_t > CAMERA_GAP_MS:
            self._history_since = None
        if self._history_since is None:
            self._history_since = s.t_ms
        self._last_t = s.t_ms
        self._samples.append((s.t_ms, any(is_present(f) for f in s.faces)))
        absent_ms = int(self.t["absent_s"] * 1000)
        while self._samples and self._samples[0][0] <= s.t_ms - max(absent_ms, self._end_window * self._interval) - 60_000:
            self._samples.popleft()
        return self._evaluate(s.t_ms)

    def _evaluate(self, now: int) -> list[RuleEvent]:
        absent_ms = int(self.t["absent_s"] * 1000)
        if self.open is None:
            if self._history_since is None or now - self._history_since < absent_ms:
                return []
            window = [x for x in self._samples if x[0] > now - absent_ms]
            if not window:
                return []
            expected = max(1.0, absent_ms / self._interval)
            coverage = min(1.0, len(window) / expected)
            absent = sum(1 for _, has in window if not has) / len(window)
            if coverage < self.t["min_frame_coverage"] or absent < self.t["absent_ratio"]:
                return []
            # The episode starts at the first face-less sample of this stretch (one sample period of
            # slack before the window), and only once that is a full `absent_s` ago.
            first = next((t for t, has in self._samples if t >= now - absent_ms - self._interval and not has), None)
            if first is None or now - first < absent_ms:
                return []
            return [
                self._start(
                    first, {"absent_ratio": round(absent, 3), "frame_coverage": round(coverage, 3), "window_s": round(absent_ms / 1000, 1)}
                )
            ]
        last = list(self._samples)[-self._end_window :]
        if len(last) == self._end_window and sum(1 for _, has in last if has) >= self._end_hits:
            back = next(t for t, has in last if has)
            return [self._end(back, {"duration_s": round((back - self.open.started_ms) / 1000, 1), "ended_by": "face_back"})]
        return []

    def on_tick(self, now: int, camera_on: bool) -> list[RuleEvent]:
        if self.open is not None and not camera_on and self._last_t is not None:
            end = self._last_t
            return [self._end(end, {"duration_s": round((end - self.open.started_ms) / 1000, 1), "ended_by": "camera_off"})]
        return []


#: PR 4: whole-frame samples that must agree for the presence rule's floor (step 1's own
#: agreement, ``presence.PRESENCE_AGREE``)
PRESENCE_FLOOR_AGREE = 2


class PresenceAbsentRule(FaceAbsentRule):
    """PR 4: the presence-only absence rule (never a flag rule: ``FaceAbsentRule`` itself is
    unchanged). Over ``FaceAbsentRule`` it differs in three ways:

    - **Start time.** The episode starts at the first face-less sample AFTER the last face sample
      at or before the window start (the flag rule's one-period slack may cross a face sample).
    - **Floor (start).** When too few samples arrive for the coverage test (a low frame rate, or
      presence checks shed or timed out under load), the episode still starts once every sample
      for ``absent_s`` has been face-less and at least two of them were whole-frame samples (step
      1's own two agreeing samples). So the rule never stays silent where step 1 would speak.
    - **Floor (end).** Likewise the episode ends once a face has been in every sample for
      ``(end_hits - 1) * interval_ms`` and in at least two whole-frame samples, when the
      ``end_hits`` of ``end_window`` test is not met for want of samples.

    ``on_sample(ts, full=True)`` marks a whole-frame (full) sample; presence checks pass False."""

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)
        self._full: deque[int] = deque(maxlen=4096)

    def on_sample(self, ts: TimedSample, full: bool = False) -> list[RuleEvent]:
        if full and ts.sample.full_frame:
            self._full.append(ts.sample.t_ms)
        events = super().on_sample(ts)
        oldest = self._samples[0][0] if self._samples else None
        while self._full and (oldest is None or self._full[0] < oldest):
            self._full.popleft()
        return events

    def _fulls_since(self, t0: int) -> int:
        return sum(1 for t in self._full if t >= t0)

    def _run_start(self, *, has_face: bool) -> int | None:
        """The first sample of the newest run of samples that all have (or all lack) a face."""
        start = None
        for t, has in reversed(self._samples):
            if has != has_face:
                break
            start = t
        return start

    def _evaluate(self, now: int) -> list[RuleEvent]:
        absent_ms = int(self.t["absent_s"] * 1000)
        if self.open is None:
            if self._history_since is None or now - self._history_since < absent_ms:
                return []
            cutoff = now - absent_ms
            window = [x for x in self._samples if x[0] > cutoff]
            if not window:
                return []
            expected = max(1.0, absent_ms / self._interval)
            coverage = min(1.0, len(window) / expected)
            absent = sum(1 for _, has in window if not has) / len(window)
            measured = {"absent_ratio": round(absent, 3), "frame_coverage": round(coverage, 3), "window_s": round(absent_ms / 1000, 1)}
            if coverage >= self.t["min_frame_coverage"] and absent >= self.t["absent_ratio"]:
                # the last face sample at or before the window start: the start is never before it
                last_face = max((t for t, has in self._samples if has and t <= cutoff), default=None)
                first = next(
                    (t for t, has in self._samples if t >= cutoff - self._interval and not has and (last_face is None or t > last_face)),
                    None,
                )
                if first is None or now - first < absent_ms:
                    return []
                return [self._start(first, measured)]
            # the floor: every sample face-less for absent_s, two of them whole-frame samples
            run = self._run_start(has_face=False)
            if run is None or now - run < absent_ms or self._fulls_since(run) < PRESENCE_FLOOR_AGREE:
                return []
            return [self._start(run, {**measured, "floor": 1})]
        last = list(self._samples)[-self._end_window :]
        if len(last) == self._end_window and sum(1 for _, has in last if has) >= self._end_hits:
            back = next(t for t, has in last if has)
            return [self._end(back, {"duration_s": round((back - self.open.started_ms) / 1000, 1), "ended_by": "face_back"})]
        run = self._run_start(has_face=True)
        if run is not None and now - run >= (self._end_hits - 1) * self._interval and self._fulls_since(run) >= PRESENCE_FLOOR_AGREE:
            return [self._end(run, {"duration_s": round((run - self.open.started_ms) / 1000, 1), "ended_by": "face_back", "floor": 1})]
        return []


# ── still_face_in_view ──────────────────────────────────────────────────────


@dataclass
class _Track:
    cx: float
    cy: float
    h: float
    first_t: int
    last_t: int
    seen: int = 1
    episode_open: bool = False


def _iou(a: Face, b: Face) -> float:
    ax0, ay0, ax1, ay1 = a.cx - a.w / 2, a.cy - a.h / 2, a.cx + a.w / 2, a.cy + a.h / 2
    bx0, by0, bx1, by1 = b.cx - b.w / 2, b.cy - b.h / 2, b.cx + b.w / 2, b.cy + b.h / 2
    ix = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    iy = max(0.0, min(ay1, by1) - max(ay0, by0))
    inter = ix * iy
    union = a.w * a.h + b.w * b.h - inter
    return inter / union if union > 0 else 0.0


class StillFaceRule(_RuleBase):
    """An extra face that has not moved for ``still_s`` (a picture). One episode per still face;
    it ends when that face has been gone for 10 s, or at the end of the call."""

    rule_id = "still_face_in_view"

    def __init__(self, *args: object, interval_ms: int = FULL_SAMPLE_INTERVAL_MS, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._interval = interval_ms
        self._tracks: list[_Track] = []
        self._episodes: dict[int, Episode] = {}

    def is_still(self, face: Face) -> bool:
        """True when ``face`` sits on an established still track (faces_multiple ignores it)."""
        for tr in self._tracks:
            if tr.episode_open and abs(face.cx - tr.cx) <= STILL_ASSOC and abs(face.cy - tr.cy) <= STILL_ASSOC:
                return True
        return False

    def on_sample(self, ts: TimedSample) -> list[RuleEvent]:
        s = ts.sample
        if not s.full_frame:
            return []
        out: list[RuleEvent] = []
        primary = s.primary
        extras = [f for f in s.faces[1:] if primary is None or _iou(f, primary) < 0.3]
        still_ms = int(self.t["still_s"] * 1000)
        for face in extras:
            best: _Track | None = None
            best_d = 1e9
            for tr in self._tracks:
                d = max(abs(face.cx - tr.cx), abs(face.cy - tr.cy))
                if d <= STILL_ASSOC and d < best_d:
                    best, best_d = tr, d
            if best is None:
                if len(self._tracks) < MAX_STILL_TRACKS:
                    self._tracks.append(_Track(face.cx, face.cy, face.h, s.t_ms, s.t_ms))
                continue
            size_ok = best.h > 0 and abs(face.h / best.h - 1.0) <= STILL_SIZE_TOLERANCE
            if best_d > STILL_TOLERANCE or not size_ok:
                if not best.episode_open:  # it moved: the stillness clock restarts here
                    best.cx, best.cy, best.h, best.first_t, best.seen = face.cx, face.cy, face.h, s.t_ms, 0
            best.last_t = s.t_ms
            best.seen += 1
        for tr in list(self._tracks):
            if s.t_ms - tr.last_t > STILL_GONE_MS:
                self._tracks.remove(tr)
                ep = self._episodes.pop(id(tr), None)
                if ep is not None:
                    self.open = ep
                    out.append(self._end(tr.last_t, {"duration_s": round((tr.last_t - ep.started_ms) / 1000, 1), "ended_by": "face_gone"}))
                continue
            span = tr.last_t - tr.first_t
            expected = max(1.0, span / self._interval)
            if not tr.episode_open and span >= still_ms and tr.seen / expected >= STILL_MIN_PRESENCE:
                tr.episode_open = True
                ev = self._start(
                    tr.first_t,
                    {"still_s": round(span / 1000, 1), "presence": round(min(1.0, tr.seen / expected), 3), "height_ratio": round(tr.h, 3)},
                )
                self._episodes[id(tr)] = ev.episode
                self.open = None
                out.append(ev)
        return out

    def close(self, t_ms: int, reason: str = "call_end") -> list[RuleEvent]:
        out: list[RuleEvent] = []
        for key, ep in list(self._episodes.items()):
            self.open = ep
            out.append(self._end(t_ms, {"duration_s": round((t_ms - ep.started_ms) / 1000, 1), "ended_by": reason}))
            del self._episodes[key]
        return out


# ── faces_multiple ──────────────────────────────────────────────────────────


class FacesMultipleRule(_RuleBase):
    rule_id = "faces_multiple"

    def __init__(self, *args: object, is_still: Callable[[Face], bool] | None = None, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._is_still = is_still or (lambda _f: False)
        self._recent: deque[tuple[int, int]] = deque(maxlen=64)
        self._max_faces = 0

    def count(self, s: FaceSample) -> int:
        n = 0
        for f in s.faces:
            if f.conf is None or f.conf < self.t["min_conf"] or f.h < self.t["min_height_ratio"]:
                continue
            if self._is_still(f):
                continue
            n += 1
        return n

    def on_sample(self, ts: TimedSample) -> list[RuleEvent]:
        s = ts.sample
        if not s.full_frame:
            return []
        n = self.count(s)
        self._recent.append((s.t_ms, n))
        window = int(self.t["window"])
        hits = int(self.t["hits"])
        if self.open is None:
            last = list(self._recent)[-window:]
            multi = [t for t, c in last if c >= 2]
            if len(multi) >= hits:
                self._max_faces = max(c for _, c in last)
                return [self._start(multi[0], {"faces_max": self._max_faces, "hits": len(multi), "window": window})]
            return []
        self._max_faces = max(self._max_faces, n)
        last = list(self._recent)[-END_WINDOW:]
        singles = [t for t, c in last if c <= 1]
        if len(last) == END_WINDOW and len(singles) >= END_HITS:
            return [
                self._end(
                    singles[0],
                    {
                        "duration_s": round((singles[0] - self.open.started_ms) / 1000, 1),
                        "faces_max": self._max_faces,
                        "ended_by": "single_face",
                    },
                )
            ]
        return []

    def on_tick(self, now: int, camera_on: bool) -> list[RuleEvent]:
        if self.open is not None and not camera_on:
            last_t = self._recent[-1][0] if self._recent else now
            return [
                self._end(
                    last_t,
                    {
                        "duration_s": round((last_t - self.open.started_ms) / 1000, 1),
                        "faces_max": self._max_faces,
                        "ended_by": "camera_off",
                    },
                )
            ]
        return []


# ── baselines ───────────────────────────────────────────────────────────────


class Baseline:
    """The candidate's own median head pose and eye position over the first 90 s of single-face speech."""

    def __init__(self, min_eye_px: float = 20.0) -> None:
        self._yaw: list[float] = []
        self._pitch: list[float] = []
        self._eh: list[float] = []
        self._ev: list[float] = []
        self._collected_ms = 0
        self._last_t: int | None = None
        self._min_eye_px = min_eye_px
        self.frozen = False

    def collect(self, ts: TimedSample, speaking: bool) -> None:
        if self.frozen:
            return
        f = ts.sample.primary
        ok = speaking and ts.excluded is None and ts.faces_in_view == 1 and f is not None and f.yaw is not None and f.pitch is not None
        if not ok:
            self._last_t = None
            return
        assert f is not None and f.yaw is not None and f.pitch is not None
        if self._last_t is not None:
            self._collected_ms += min(MAX_SAMPLE_DT_MS, max(0, ts.t_ms - self._last_t))
        self._last_t = ts.t_ms
        self._yaw.append(f.yaw)
        self._pitch.append(f.pitch)
        if f.eye_h is not None and f.eye_v is not None and (f.ear or 0) >= EYE_BLINK_EAR and (f.eye_px or 0) >= self._min_eye_px:
            self._eh.append(f.eye_h)
            self._ev.append(f.eye_v)
        if self._collected_ms >= BASELINE_SPEECH_MS:
            self.frozen = True

    @property
    def status(self) -> str:
        if self.frozen:
            return "ready"
        return "provisional" if len(self._yaw) >= BASELINE_MIN_SAMPLES else "none"

    def pose(self) -> tuple[float, float]:
        if len(self._yaw) < BASELINE_MIN_SAMPLES:
            return 0.0, 0.0
        return statistics.median(self._yaw), statistics.median(self._pitch)

    def eyes(self) -> tuple[float, float]:
        if len(self._eh) < BASELINE_MIN_SAMPLES:
            return 0.0, 0.0
        return statistics.median(self._eh), statistics.median(self._ev)


def _answer_samples(answer: Answer, samples: list[TimedSample], max_dt_ms: int = MAX_SAMPLE_DT_MS) -> list[tuple[TimedSample, int]]:
    """The samples inside an answer with the time each stands for (to the next one, capped)."""
    sel = [s for s in samples if answer.start_ms <= s.t_ms <= answer.end_ms]
    sel.sort(key=lambda s: s.t_ms)
    out: list[tuple[TimedSample, int]] = []
    for i, s in enumerate(sel):
        nxt = sel[i + 1].t_ms if i + 1 < len(sel) else answer.end_ms
        out.append((s, min(max_dt_ms, max(0, nxt - s.t_ms))))
    return out


def _median_or_zero(values: list[float]) -> float:
    return round(statistics.median(values), 1) if values else 0.0


# ── head_turned_while_speaking ──────────────────────────────────────────────


class HeadTurnedRule(_RuleBase):
    rule_id = "head_turned_while_speaking"

    def on_answer(self, answer: Answer, samples: list[TimedSample], baseline: Baseline) -> list[RuleEvent]:
        if answer.duration_ms < self.t["min_speech_s"] * 1000:
            return []
        by, bp = baseline.pose()
        visible = turned = excluded = 0
        dys: list[float] = []
        dps: list[float] = []
        for ts, dt in _answer_samples(answer, samples):
            if ts.excluded is not None:
                excluded += dt
                continue
            f = ts.sample.primary
            if f is None or f.yaw is None or f.pitch is None:
                continue
            visible += dt
            dy, dp = abs(f.yaw - by), abs(f.pitch - bp)
            if dy > self.t["yaw_deg"] or dp > self.t["pitch_deg"]:
                turned += dt
                dys.append(dy)
                dps.append(dp)
        if visible <= 0 or turned < self.t["min_turned_s"] * 1000 or turned / visible < self.t["min_ratio"]:
            return []
        return [
            self._complete(
                answer.start_ms,
                answer.end_ms,
                {
                    "speech_s": round(answer.duration_ms / 1000, 1),
                    "visible_s": round(visible / 1000, 1),
                    "turned_s": round(turned / 1000, 1),
                    "turned_ratio": round(turned / visible, 3),
                    "yaw_delta_med_deg": _median_or_zero(dys),
                    "pitch_delta_med_deg": _median_or_zero(dps),
                    "excluded_s": round(excluded / 1000, 1),
                    "baseline": baseline.status,
                },
            )
        ]


# ── eyes_away_while_speaking ────────────────────────────────────────────────


class EyesAwayRule(_RuleBase):
    rule_id = "eyes_away_while_speaking"

    def on_answer(self, answer: Answer, samples: list[TimedSample], baseline: Baseline) -> list[RuleEvent]:
        if answer.duration_ms < self.t["min_away_s"] * 1000:
            return []
        by, bp = baseline.pose()
        bh, bv = baseline.eyes()
        measurable = away = excluded = 0
        small = blinks = head_out = 0
        eye_px: list[float] = []
        for ts, dt in _answer_samples(answer, samples):
            if ts.excluded is not None:
                excluded += dt
                continue
            f = ts.sample.primary
            if f is None or f.yaw is None or f.pitch is None or f.eye_h is None or f.eye_v is None:
                continue
            if abs(f.yaw - by) > self.t["max_head_deg"] or abs(f.pitch - bp) > self.t["max_head_deg"]:
                head_out += 1
                continue
            if (f.eye_px or 0) < self.t["min_eye_px"]:
                small += 1
                continue
            if (f.ear or 0) < EYE_BLINK_EAR:
                blinks += 1
                continue
            measurable += dt
            eye_px.append(f.eye_px or 0)
            if abs(f.eye_h - bh) > self.t["h_offset"] or abs(f.eye_v - bv) > self.t["v_offset"]:
                away += dt
        if measurable <= 0 or away < self.t["min_away_s"] * 1000 or away / measurable < self.t["min_ratio"]:
            return []
        return [
            self._complete(
                answer.start_ms,
                answer.end_ms,
                {
                    "speech_s": round(answer.duration_ms / 1000, 1),
                    "measurable_s": round(measurable / 1000, 1),
                    "away_s": round(away / 1000, 1),
                    "away_ratio": round(away / measurable, 3),
                    "small_eye_samples": small,
                    "blink_samples": blinks,
                    "head_out_samples": head_out,
                    "eye_px_med": _median_or_zero(eye_px),
                    "excluded_s": round(excluded / 1000, 1),
                    "baseline": baseline.status,
                },
            )
        ]


# ── speech_without_lip_movement (addendum A5) ───────────────────────────────


def _in_runs(t_ms: int, runs: list[VoicedRun]) -> bool:
    return any(r.start_ms <= t_ms <= r.end_ms for r in runs)


def lips_moving(t_ms: int, lip_open: float, prev: tuple[int, float] | None) -> bool:
    """One lip sample counts as movement: open wide on its own, or a big enough change from the
    previous measured sample within ``LIP_PAIR_MS`` (the after-call and live rules share this)."""
    if lip_open >= LIP_OPEN:
        return True
    return prev is not None and t_ms - prev[0] <= LIP_PAIR_MS and abs(lip_open - prev[1]) >= LIP_DELTA


class LipMovementRule(_RuleBase):
    """The candidate's own audio carries speech while one face is in view and the lips stay still."""

    rule_id = "speech_without_lip_movement"

    def on_answer(self, answer: Answer, samples: list[TimedSample], baseline: Baseline) -> list[RuleEvent]:
        voiced = answer.voiced_ms
        if voiced < self.t["min_speech_s"] * 1000:
            return []
        measured = moving = excluded = 0
        prev: tuple[int, float] | None = None
        for ts, dt in _answer_samples(answer, samples, LIP_MAX_DT_MS):
            if not _in_runs(ts.t_ms, answer.runs):
                continue
            if ts.excluded is not None:
                excluded += dt
                prev = None
                continue
            f = ts.sample.primary
            if ts.faces_in_view != 1 or f is None or f.lip_open is None or f.height_px < self.t["min_face_px"]:
                prev = None
                continue
            measured += dt
            if lips_moving(ts.t_ms, f.lip_open, prev):
                moving += dt
            prev = (ts.t_ms, f.lip_open)
        if measured < LIP_MIN_COVERAGE * voiced or measured <= 0:
            return []
        ratio = moving / measured
        if ratio >= self.t["max_lip_ratio"]:
            return []
        return [
            self._complete(
                answer.start_ms,
                answer.end_ms,
                {
                    "voiced_s": round(voiced / 1000, 1),
                    "measured_s": round(measured / 1000, 1),
                    "lip_moving_ratio": round(ratio, 3),
                    "excluded_s": round(excluded / 1000, 1),
                },
            )
        ]


# ── Lexy identity speaks (A1, W-L1): the live lip rule (no flag) ─────────────

LIVE_LIP_KEEP_MS = 60_000
LIVE_LIP_SECOND_MS = 1_000
#: A1 review M3 (watcher-side, not a bind value): an open live lip episode closes to ``unknown``
#: after this long without measurable voiced lips (silence, a face too small, no lip reading)
LIVE_LIP_STALE_MS = 10_000
#: measured voiced lip time below this over ``LIVE_LIP_STALE_MS`` counts as "not measurable"
LIVE_LIP_STALE_MEASURED_MS = 500


class LiveLipRule:
    """Speech on the candidate's own audio while the one visible face keeps its lips still, decided
    live over the last ``lip_window_s`` (no answer end needed). It never makes a flag: the
    answer-based ``LipMovementRule`` keeps recording the flag exactly as before. It only drives the
    ``lips`` word of the identity state and its counters.

    Inputs on Recall's clock: every candidate audio frame's voiced flag (``on_voiced``) and every
    candidate face sample (``on_sample``). ``evaluate(upto_ms, camera_on)`` looks only up to
    ``upto_ms`` = the earlier of the latest audio and the latest video, so late video never reads as
    still lips. A sample counts only when it falls in voiced audio, shows exactly one face with a
    known lip opening at least ``lip_min_face_px`` tall, and is not excluded (share, interviewer).
    """

    def __init__(self, rule: IdentityRule) -> None:
        self.window_ms = int(rule.lip_window_s * 1000)
        self.min_voiced_ms = int(rule.lip_min_voiced_s * 1000)
        self.max_ratio = float(rule.lip_max_ratio)
        self.min_coverage = float(rule.lip_min_coverage)
        self.min_face_px = float(rule.lip_min_face_px)
        self.clear_ms = int(rule.lip_clear_voiced_s * 1000)
        self.clear_ratio = float(rule.lip_clear_ratio)
        self._spans: deque[list[int]] = deque()
        self._samples: deque[TimedSample] = deque()
        self.audio_t: int | None = None
        self.open = False
        self.opened_ms: int | None = None
        self._closed_ms: int | None = None
        self._next_second: int | None = None
        #: episodes opened on this socket (the ``le`` number) and the open one's evidence (``ln``)
        self.episodes = 0
        self.evidence = 0
        self.total_ms = 0
        self.measurable = False

    # ── inputs ──────────────────────────────────────────────────────────

    def on_voiced(self, t_ms: int, voiced: bool, frame_ms: int = 32) -> None:
        self.audio_t = t_ms + frame_ms if self.audio_t is None else max(self.audio_t, t_ms + frame_ms)
        if not voiced:
            return
        if self._spans and t_ms - self._spans[-1][1] <= frame_ms:
            self._spans[-1][1] = t_ms + frame_ms
        else:
            self._spans.append([t_ms, t_ms + frame_ms])
        while self._spans and self._spans[0][1] < t_ms - LIVE_LIP_KEEP_MS:
            self._spans.popleft()

    def on_sample(self, ts: TimedSample) -> None:
        if self._samples and ts.t_ms < self._samples[-1].t_ms:
            return  # out of order: never rewrites what was already judged
        self._samples.append(ts)
        while self._samples and self._samples[0].t_ms < ts.t_ms - LIVE_LIP_KEEP_MS:
            self._samples.popleft()

    # ── measurement ─────────────────────────────────────────────────────

    def _voiced_in(self, a: int, b: int) -> int:
        return sum(max(0, min(e, b) - max(s, a)) for s, e in self._spans if e > a and s < b)

    def _in_voiced(self, t_ms: int) -> bool:
        return any(s <= t_ms <= e for s, e in self._spans)

    def measure(self, a: int, b: int) -> tuple[int, int, int]:
        """(voiced ms, measured voiced ms, moving ms) over [a, b]."""
        voiced = self._voiced_in(a, b)
        sel = [s for s in self._samples if a <= s.t_ms <= b]
        measured = moving = 0
        prev: tuple[int, float] | None = None
        for i, ts in enumerate(sel):
            nxt = sel[i + 1].t_ms if i + 1 < len(sel) else b
            dt = min(LIP_MAX_DT_MS, max(0, nxt - ts.t_ms))
            if not self._in_voiced(ts.t_ms):
                continue
            if ts.excluded is not None:
                prev = None
                continue
            f = ts.sample.primary
            if ts.faces_in_view != 1 or f is None or f.lip_open is None or f.height_px < self.min_face_px:
                prev = None
                continue
            measured += dt
            if lips_moving(ts.t_ms, f.lip_open, prev):
                moving += dt
            prev = (ts.t_ms, f.lip_open)
        return voiced, measured, moving

    def _recent_moving_ratio(self, since: int, upto: int) -> float | None:
        """The moving share of the most recent ``lip_clear_voiced_s`` of measured voiced time since
        ``since``, or None while less than that has been measured."""
        sel = [s for s in self._samples if since < s.t_ms <= upto]
        parts: list[tuple[int, bool]] = []
        prev: tuple[int, float] | None = None
        for i, ts in enumerate(sel):
            nxt = sel[i + 1].t_ms if i + 1 < len(sel) else upto
            dt = min(LIP_MAX_DT_MS, max(0, nxt - ts.t_ms))
            if not self._in_voiced(ts.t_ms):
                continue
            f = ts.sample.primary
            if ts.excluded is not None or ts.faces_in_view != 1 or f is None or f.lip_open is None or f.height_px < self.min_face_px:
                prev = None
                continue
            parts.append((dt, lips_moving(ts.t_ms, f.lip_open, prev)))
            prev = (ts.t_ms, f.lip_open)
        total = moving = 0
        for dt, mv in reversed(parts):
            total += dt
            moving += dt if mv else 0
            if total >= self.clear_ms:
                return moving / total
        return None

    def _face_gone(self, upto: int, camera_on: bool) -> bool:
        if not camera_on:
            return True
        recent = [s for s in self._samples if s.t_ms > upto - CAMERA_GAP_MS]
        return not recent or all(s.faces_in_view == 0 for s in recent)

    # ── decision ────────────────────────────────────────────────────────

    def evaluate(self, upto_ms: int, camera_on: bool) -> str | None:
        """One step up to ``upto_ms``: ``open``, ``close`` (lips moving again), ``gone`` (the face
        went: closed with no ack) or None."""
        if self.open:
            assert self.opened_ms is not None
            self._count_evidence(upto_ms)
            if self._face_gone(upto_ms, camera_on):
                return self._close(upto_ms, "gone")
            if upto_ms - self.opened_ms >= LIVE_LIP_STALE_MS:
                _voiced, measured, _moving = self.measure(upto_ms - LIVE_LIP_STALE_MS, upto_ms)
                if measured < LIVE_LIP_STALE_MEASURED_MS:
                    return self._close(upto_ms, "gone")  # nothing to judge any more: unknown, no ack
            ratio = self._recent_moving_ratio(self.opened_ms, upto_ms)
            if ratio is not None and ratio >= self.clear_ratio:
                return self._close(upto_ms, "close")
            return None
        a = upto_ms - self.window_ms
        if self._closed_ms is not None:
            a = max(a, self._closed_ms)
        voiced, measured, moving = self.measure(a, upto_ms)
        self.measurable = voiced >= LIVE_LIP_SECOND_MS and measured > 0 and measured >= self.min_coverage * voiced
        if voiced < self.min_voiced_ms or not self.measurable:
            return None
        if moving / measured > self.max_ratio:
            return None
        self.open = True
        self.opened_ms = upto_ms
        self._next_second = upto_ms
        self.episodes += 1
        self.evidence = 0
        return "open"

    def _count_evidence(self, upto_ms: int) -> None:
        """``ln``: one per voiced, measured second with still lips while the episode is open."""
        assert self._next_second is not None
        while self._next_second + LIVE_LIP_SECOND_MS <= upto_ms:
            a = self._next_second
            self._next_second = a + LIVE_LIP_SECOND_MS
            _voiced, measured, moving = self.measure(a, a + LIVE_LIP_SECOND_MS)
            if measured >= LIVE_LIP_SECOND_MS // 2 and moving / measured <= self.max_ratio:
                self.evidence += 1

    def _close(self, t_ms: int, edge: str) -> str:
        assert self.opened_ms is not None
        self.total_ms += max(0, t_ms - self.opened_ms)
        self.open = False
        self.opened_ms = None
        self._closed_ms = t_ms
        self._next_second = None
        self.measurable = edge == "close"
        return edge

    def reset(self, t_ms: int) -> str | None:
        """Review M4: the candidate participant was replaced. An open episode closes as ``gone``
        (returned, so the hub notes the close); what was heard and seen goes. The socket's episode
        numbers (``le``) and total time stay: an episode is named by (epoch, number)."""
        edge = self._close(t_ms, "gone") if self.open else None
        self._spans.clear()
        self._samples.clear()
        self.audio_t = None
        self._closed_ms = None
        self.measurable = False
        return edge

    @property
    def word(self) -> str:
        if self.open:
            return "still"
        return "ok" if self.measurable else "unknown"

    def open_ms(self, now_ms: int) -> int:
        """Total episode time so far, the open one included (numbers for health)."""
        return self.total_ms + (max(0, now_ms - self.opened_ms) if self.open and self.opened_ms is not None else 0)


# ── other_participant_speech ────────────────────────────────────────────────


class OtherSpeechRule(_RuleBase):
    rule_id = "other_participant_speech"

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._runs: deque[VoicedRun] = deque(maxlen=2048)
        self._last_voiced: int | None = None
        self._voiced_total = 0

    def on_run(self, run: VoicedRun) -> list[RuleEvent]:
        self._runs.append(run)
        self._last_voiced = run.end_ms
        window_ms = int(self.t["window_s"] * 1000)
        lo = run.end_ms - window_ms
        while self._runs and self._runs[0].end_ms < lo:
            self._runs.popleft()
        if self.open is not None:
            self._voiced_total += run.end_ms - run.start_ms
            return []
        in_window = [r for r in self._runs if r.end_ms > lo]
        voiced = sum(r.end_ms - max(r.start_ms, lo) for r in in_window)
        if voiced >= self.t["min_speech_s"] * 1000:
            self._voiced_total = voiced
            return [
                self._start(max(in_window[0].start_ms, lo), {"voiced_s": round(voiced / 1000, 1), "window_s": round(window_ms / 1000, 1)})
            ]
        return []

    def on_tick(self, now: int) -> list[RuleEvent]:
        if self.open is not None and self._last_voiced is not None and now - self._last_voiced >= self.t["quiet_s"] * 1000:
            end = self._last_voiced
            return [
                self._end(
                    end,
                    {
                        "duration_s": round((end - self.open.started_ms) / 1000, 1),
                        "voiced_s": round(self._voiced_total / 1000, 1),
                        "ended_by": "quiet",
                    },
                )
            ]
        return []
