"""Same-person checks: voice and face continuity, the rejoin decision and fusion (task B2).

Design sections 2, 3 and 5, addendum A7; thresholds of contracts section 7 arrive through bind.

``IdentityHub`` is the one object the pipeline talks to. It is synchronous and runs on the call's
worker thread. Inputs carry Recall's absolute clock; outputs are ``RuleEvent``s (``voice_mismatch``,
``face_mismatch``, ``identity_after_rejoin``) and ``RejoinDecision``s for the candidate map.

What it keeps, and where (biometric templates, MUST-level rule):
- voice: the speaker-embedding centroid of the candidate's first 45 s of net speech, the enrolment
  window embeddings until the centroid is made, a bank of the interviewer's own voice embeddings
  (echo filter), and per provisional id its last few window embeddings;
- face: a gallery of at most 8 face embeddings, and per watched person the best aligned 112x112
  crop of the current slot (pixels, until the slot closes and the crop is embedded and dropped);
- check timelines of (time, similarity, ok) numbers for fusion and the after-checks.
All of it is plain process memory owned by this object; nothing is written to disk, logs or the API
(only similarity numbers leave, inside ``measured``). It is dropped with the call (socket close).

Echo filter (design section 3): a candidate voice window is dropped when (1) half or more of its
voiced frames coincide with the interviewer's own audio stream being voiced (time overlap; no model
needed), or (2) its embedding is within cosine ``ECHO_SIM`` of any embedding in the bank built LIVE
from the bot's own audio stream during this call. No audio of any person is stored or shipped as a
reference: the references are this call's bot audio, embedded and kept in memory only. Without a bot
stream the filter reports ``echo_ref: none`` and only Meet's own echo cancellation applies.
"""

from __future__ import annotations

import bisect
import statistics
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal

import numpy as np

from .contracts import IdentityRule
from .media import DecodedFrame
from .observations import Face, FaceSample, is_present
from .rules import LIP_MAX_DT_MS, IdFactory, RuleEvent, TimedSample, _RuleBase, lips_moving

# ── constants (documented; thresholds that the API owns arrive through bind) ──

FRAME_MS = 32
VOICE_WINDOW_SAMPLES = 48_000  # 3 s at 16 kHz
VOICE_HOP_SAMPLES = 24_000  # 1.5 s
VOICE_ENROL_NET_MS = 45_000  # first 45 s of net speech
VOICE_ENROL_MIN_WINDOWS = 15
ENROL_DEADLINE_MS = 8 * 60_000  # `insufficient` by minute 8
ENROL_TRIM_BELOW_MEDIAN = 0.25  # drop enrolment members this far under the median similarity
WINDOW_SETTLE_MS = 1_000  # wait for the interviewer's frames of the same moment
ECHO_OVERLAP = 0.5
ECHO_SIM = 0.55
BOT_BANK_MAX = 24
BOT_BANK_DENSE = 8  # embed every bot window until the bank has this many, then every other one
INTERVIEWER_KEEP_MS = 60_000

FACE_SLOT_MS = 10_000  # one check every 10 s
FACE_SLOT_PROVISIONAL_MS = 2_000
FACE_SAMPLE_GAP_MS = 1_000  # at most one pixel crop a second per person (candidate)
FACE_SAMPLE_GAP_PROVISIONAL_MS = 500
FACE_GALLERY = 8
FACE_GALLERY_MIN = 4
FACE_ENROL_TARGET_MS = 3 * 60_000
# quality gates for an identity crop (design section 5 "good frontal crops")
ID_MIN_FACE_PX = 80.0
ID_MAX_YAW = 25.0
ID_MAX_PITCH = 20.0
ID_MIN_EAR = 0.18
ID_MIN_SHARPNESS = 25.0

# The live face rule's other two limits (owner call 2026-12-28). One limit (``face_sim`` 0.30) opened
# and closed the episode over and over for a candidate who had moved away from the light their gallery
# was made in (30 s medians 0.63-0.83, then 0.28-0.34), and each close was read as "back again". A real
# swap (18 December) had a median of 0.21 and a return at 0.707.
FACE_CLEAR_SIM = 0.45  # an open episode ends at this or more, never below ``face_sim``
FACE_AGAIN_SIM = 0.25  # once unclear, only checks below this are bad again, never above ``face_sim``

REJOIN_FACE_CROPS = 3
REJOIN_VOICE_DEADLINE_MS = 180_000
REJOIN_VOICE_MIN_WINDOWS = 3
TIMELINE_MAX = 4_000
MAX_PROVISIONAL = 8


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    if na == 0 or nb == 0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def _unit(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return v / n if n > 0 else v


def _r(x: float, nd: int = 3) -> float:
    return round(float(x), nd)


# ── timelines and fusion (addendum A7) ──────────────────────────────────────


@dataclass(frozen=True)
class Check:
    t_ms: int
    sim: float
    ok: bool
    pid: int
    #: A1 (live hub only): the voice window's wall-clock span (end - start); 0 elsewhere
    span_ms: int = 0


class Timeline:
    """Check results of one modality and its mismatch episodes, for fusion and after-checks.

    The live face rule keeps an episode open that is no longer bad (``FaceMismatchRule``): its spans
    here are the bad ones, so one flag can have several."""

    def __init__(self) -> None:
        self.checks: deque[Check] = deque(maxlen=TIMELINE_MAX)
        self.episodes: list[list[int | None]] = []  # [start, end or None]
        self.enrolled = False

    def add(self, check: Check) -> None:
        self.checks.append(check)

    def between(self, a: int, b: int, pid: int | None = None) -> list[Check]:
        return [c for c in self.checks if a <= c.t_ms <= b and (pid is None or c.pid == pid)]

    def open_episode(self, t: int) -> None:
        self.episodes.append([t, None])
        del self.episodes[:-64]

    def close_episode(self, t: int) -> None:
        for ep in reversed(self.episodes):
            if ep[1] is None:
                ep[1] = t
                return

    def close_all(self, t: int) -> None:
        """Every span still open ends at ``t`` (never before its start); nothing open, nothing done."""
        for ep in self.episodes:
            if ep[1] is None:
                assert ep[0] is not None
                ep[1] = max(t, ep[0])

    def episode_overlaps(self, a: int, b: int) -> bool:
        for s, e in self.episodes:
            assert s is not None
            if s <= b and (e is None or e >= a):
                return True
        return False


def fuse(other: Timeline, a: int, b: int) -> dict[str, object]:
    """``other_modality`` for an episode of one modality spanning [a, b] (addendum A7).

    ``differs``: the other modality has its own mismatch episode overlapping this one ("both
    differ"); ``matches``: the other modality was checked in this span and at least half its checks
    matched; ``unavailable``: no baseline, no checks, or mostly non-matching checks without an
    episode of its own (inconclusive). The raw counts travel with it.
    """
    checks = other.between(a, b)
    ok = sum(1 for c in checks if c.ok)
    ratio = ok / len(checks) if checks else 0.0
    if other.episode_overlaps(a, b):
        word = "differs"
    elif other.enrolled and checks and ratio >= 0.5:
        word = "matches"
    else:
        word = "unavailable"
    return {"other_modality": word, "other_checks": len(checks), "other_ok_ratio": _r(ratio)}


# ── voice windows ───────────────────────────────────────────────────────────


@dataclass
class VoiceWindow:
    samples: np.ndarray
    start_ms: int
    end_ms: int
    frame_times: tuple[int, ...]


class SpeechWindower:
    """Net speech (voiced frames only) of one stream -> 3 s windows every ``hop`` samples."""

    def __init__(self, window: int = VOICE_WINDOW_SAMPLES, hop: int = VOICE_HOP_SAMPLES) -> None:
        self._window = window
        self._hop = hop
        self._frames: deque[tuple[int, np.ndarray]] = deque()
        self._samples = 0
        self._since = 0
        self._emitted = False
        self.net_ms = 0

    def add(self, t_ms: int, frame: np.ndarray, voiced: bool) -> VoiceWindow | None:
        if not voiced:
            return None
        self._frames.append((t_ms, frame))
        self._samples += len(frame)
        self._since += len(frame)
        self.net_ms += FRAME_MS
        while self._frames and self._samples - len(self._frames[0][1]) >= self._window:
            self._samples -= len(self._frames.popleft()[1])
        if self._samples < self._window or (self._emitted and self._since < self._hop):
            return None
        self._emitted = True
        self._since = 0
        data = np.concatenate([f for _, f in self._frames])[-self._window :].astype(np.float32)
        times = tuple(t for t, _ in self._frames)
        return VoiceWindow(data, times[0], times[-1] + FRAME_MS, times)


class InterviewerActivity:
    """When the bot's own audio stream was voiced (frame resolution, last 60 s)."""

    def __init__(self) -> None:
        self._spans: deque[list[int]] = deque()
        self.seen = False

    def add(self, t_ms: int, voiced: bool) -> None:
        self.seen = True
        if not voiced:
            return
        if self._spans and t_ms - self._spans[-1][1] <= FRAME_MS * 2:
            self._spans[-1][1] = t_ms + FRAME_MS
        else:
            self._spans.append([t_ms, t_ms + FRAME_MS])
        while self._spans and self._spans[0][1] < t_ms - INTERVIEWER_KEEP_MS:
            self._spans.popleft()

    def overlap(self, frame_times: tuple[int, ...]) -> float:
        if not frame_times or not self._spans:
            return 0.0
        spans = list(self._spans)
        hit = 0
        for t in frame_times:
            for s, e in spans:
                if s <= t + FRAME_MS // 2 <= e:
                    hit += 1
                    break
        return hit / len(frame_times)


# ── rules ───────────────────────────────────────────────────────────────────


class VoiceMismatchRule(_RuleBase):
    """``bad`` of the last ``window`` checks below ``sim`` starts; ``clear`` of them matching ends."""

    rule_id = "voice_mismatch"

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._recent: deque[tuple[int, int, float]] = deque(maxlen=100)  # (start, end, sim)
        self._sims: list[float] = []

    def on_check(self, start_ms: int, end_ms: int, sim: float, pid: int, extra: dict[str, object]) -> list[RuleEvent]:
        window, bad, clear, thr = int(self.t["window"]), int(self.t["bad"]), int(self.t["clear"]), float(self.t["sim"])
        self._recent.append((start_ms, end_ms, sim))
        last = list(self._recent)[-window:]
        if self.open is None:
            bads = [w for w in last if w[2] < thr]
            if len(last) >= min(window, bad) and len(bads) >= bad:
                self.pid = pid
                self._sims = [w[2] for w in last]
                measured = {
                    "sim_med": _r(statistics.median(self._sims)),
                    "sim_min": _r(min(self._sims)),
                    "bad_windows": len(bads),
                    "windows": len(last),
                    **extra,
                }
                return [self._start(bads[0][0], measured)]
            return []
        self._sims.append(sim)
        goods = [w for w in last if w[2] >= thr]
        if len(goods) >= clear:
            return [
                self._end(
                    end_ms,
                    {
                        "duration_s": round((end_ms - self.open.started_ms) / 1000, 1),
                        "sim_med": _r(statistics.median(self._sims)),
                        "sim_min": _r(min(self._sims)),
                        "windows": len(self._sims),
                        "ended_by": "voice_matches",
                        **extra,
                    },
                )
            ]
        return []


class FaceMismatchRule(_RuleBase):
    """``bad`` consecutive checks below ``sim`` (best match over the gallery) start; a match ends.

    A1 (live hub only): ``clear`` = N makes the end need N consecutive matching checks (W-F1, 2); the
    default None is the single match of today and of the after-call pass.

    ``clear_sim`` and ``again_sim`` (live hub only): the end then needs checks at ``clear_sim``, and an
    open episode that has stopped being bad without being a clear match is IN BETWEEN: ``clear`` checks
    in a row at ``sim`` or more lead there, ``bad`` checks in a row below ``again_sim`` lead back.
    ``open`` is the flag (one, to a real match or the end); ``bad_now`` is what anything that would
    speak, hold or judge on the face must ask."""

    rule_id = "face_mismatch"

    def __init__(
        self,
        *args: object,
        clear: int | None = None,
        clear_sim: float | None = None,
        again_sim: float | None = None,
        **kwargs: object,
    ) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._run: list[tuple[int, float, float]] = []  # (t, sim, face_px)
        self._sims: list[float] = []
        self._clear = clear
        self._goods = 0
        thr = float(self.t["sim"])
        self._clear_sim = None if clear_sim is None else max(thr, clear_sim)
        self._again_sim = thr if again_sim is None else min(thr, again_sim)
        self._between = False
        self._turning: list[int] = []  # times of the checks in a row that say the state is changing
        #: start of the open episode's latest bad span
        self.bad_since = 0

    @property
    def bad_now(self) -> bool:
        return self.open is not None and not self._between

    def _turn(self, t_ms: int, sim: float) -> None:
        """Between bad and unclear while the episode stays open."""
        turning = sim < self._again_sim if self._between else sim >= float(self.t["sim"])
        self._turning = [*self._turning, t_ms] if turning else []
        if len(self._turning) >= (int(self.t["bad"]) if self._between else self._clear or 1):
            if self._between:
                self.bad_since = self._turning[0]
            self._between = not self._between
            self._turning = []

    def on_check(self, t_ms: int, sim: float, face_px: float, pid: int, extra: dict[str, object]) -> list[RuleEvent]:
        thr, bad = float(self.t["sim"]), int(self.t["bad"])
        if self.open is None:
            if sim >= thr:
                self._run = []
                return []
            self._run.append((t_ms, sim, face_px))
            if len(self._run) >= bad:
                self.pid = pid
                self._sims = [s for _, s, _ in self._run]
                measured = {
                    "sim_med": _r(statistics.median(self._sims)),
                    "sim_min": _r(min(self._sims)),
                    "bad_checks": len(self._run),
                    "face_px_med": round(statistics.median(px for _, _, px in self._run), 1),
                    **extra,
                }
                start = self._run[0][0]
                self._run = []
                self._between, self._turning, self.bad_since = False, [], start
                return [self._start(start, measured)]
            return []
        self._sims.append(sim)
        if self._clear_sim is not None:
            self._turn(t_ms, sim)
            thr = self._clear_sim
        if sim >= thr and self._clear is not None:
            self._goods += 1
            if self._goods < self._clear:
                return []
        elif self._clear is not None:
            self._goods = 0
        if sim >= thr:
            self._goods = 0
            return [
                self._end(
                    t_ms,
                    {
                        "duration_s": round((t_ms - self.open.started_ms) / 1000, 1),
                        "sim_med": _r(statistics.median(self._sims)),
                        "sim_min": _r(min(self._sims)),
                        "checks": len(self._sims),
                        "match_sim": _r(sim),
                        "face_px_last": round(face_px, 1),
                        "ended_by": "face_matches",
                        **extra,
                    },
                )
            ]
        return []


class RejoinRule(_RuleBase):
    rule_id = "identity_after_rejoin"

    def raise_for(self, pid: int, start_ms: int, end_ms: int, measured: dict[str, object]) -> RuleEvent:
        self.pid = pid
        return self._complete(start_ms, end_ms, measured)


# ── Lexy identity speaks (A1): the live hub's configuration and voice rule ───


@dataclass(frozen=True)
class IdentityCfg:
    """What the live hub runs: the bind's three modes (``off|log|say``), the A1 thresholds, and the
    watcher's ``R1_WATCH_VOICE_ENROL_GUARDED`` word (``off|log|on``)."""

    rule: IdentityRule = field(default_factory=IdentityRule)
    face: str = "off"
    voice: str = "off"
    lips: str = "off"
    enrol: str = "off"


#: the minimum-lock and fast-lock floor of kept windows (W-V2)
ENROL_LOCK_MIN_KEEP = 5
#: candidate silence after which the voice word is ``unknown`` (W-V3)
VOICE_UNKNOWN_SILENCE_MS = 30_000
#: a face check this close to a window's span counts for it (W-V1, 4)
GUARD_FACE_NEAR_MS = 3_000
#: candidate face samples the live hub keeps for its guards and corroboration
VISUAL_KEEP_MS = 120_000
#: recent checks the live voice rule keeps (with the window embedding only while re-adaptation runs)
LIVE_CHECKS_KEEP = 64
#: 30 s buckets of the check timeline in ``identity_stats`` (at most 40 are reported)
TIMELINE_BUCKET_MS = 30_000
TIMELINE_BUCKETS = 40
#: A1 review M5 (watcher-side, UNCALIBRATED): an adaptation buffer becomes a template, and an honest
#: run closes a voice episode (M6), only when the MEDIAN similarity of its windows to the LOCKED
#: (first) template is at least ``voice_sim`` minus this: 0.25 with the default 0.30. Other speakers
#: of the same sex and accent reach about 0.10-0.35 on 3 s windows; the same speaker on a new channel
#: usually stays at 0.25 or above. To be set from ``voice_check_sim_p10`` of shadow calls.
ADAPT_FLOOR_BELOW_SIM = 0.05
#: A1 review M6 (watcher-side): an open voice episode ends after this much net speech in a row
#: with one matched face, moving lips and no corroboration, when the run's median similarity to the
#: locked template is at least the adaptation floor
HONEST_CLOSE_NET_MS = 15_000
ENROL_REJECT_WORDS = ("echo", "faces", "lips", "face_other", "share", "episode", "span", "unknown")
#: the closed words ``identity_stats`` may carry (A0's strict schema, rule P8)
STATS_ENROL_MODES = ("fast", "min", "late", "unguarded")
STATS_ENGINE_WORDS = ("ecapa", "redimnet2")


@dataclass
class _Vis:
    """Numbers about the candidate's video over one voice window's span (never pixels)."""

    settled: bool
    n: int = 0
    one: int = 0
    multi: int = 0
    none: int = 0
    share: bool = False
    voiced_ms: int = 0
    measured_ms: int = 0
    moving_ms: int = 0
    face_ok: bool | None = None  # nearest face check within 3 s matched; None = no check

    @property
    def known(self) -> bool:
        return self.settled and self.n > 0

    @property
    def lip_coverage(self) -> float:
        return self.measured_ms / self.voiced_ms if self.voiced_ms > 0 else 0.0

    @property
    def lip_ratio(self) -> float:
        return self.moving_ms / self.measured_ms if self.measured_ms > 0 else 0.0


@dataclass
class _VCheck:
    start_ms: int
    end_ms: int
    net_ms: int
    sim: float
    vis: _Vis
    guard: str | None  # None = the window passed the W-V1 guards
    emb: np.ndarray | None = None  # memory only, while re-adaptation may still use it


class LiveVoiceRule(_RuleBase):
    """A1 W-V3: a time-based voice rule over the locked template set, opened only with visual
    corroboration. The hub classifies each low stretch; this object keeps the checks and the episode."""

    rule_id = "voice_mismatch"

    def __init__(self, *args: object, rule: IdentityRule, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.r = rule
        self.checks: deque[_VCheck] = deque(maxlen=LIVE_CHECKS_KEEP)
        #: an episode's open or close: checks up to here are never part of a later stretch
        self.consumed_end = -1
        #: the last stretch counted as drift or unclear (counted once per non-overlapping stretch)
        self.judged_end = -1
        self.open_after = -1
        self.evidence = 0
        self._sims: list[float] = []

    @property
    def thr(self) -> float:
        return float(self.r.voice_sim)

    def stretch(self) -> list[_VCheck] | None:
        """The most recent unjudged checks covering ``voice_min_net_s`` net and ``voice_min_checks``."""
        out: list[_VCheck] = []
        net = 0
        for c in reversed(self.checks):
            if c.end_ms <= self.consumed_end:
                break
            out.append(c)
            net += c.net_ms
            if net >= self.r.voice_min_net_s * 1000 and len(out) >= self.r.voice_min_checks:
                out.reverse()
                return out
        return None

    def bad_share(self, st: list[_VCheck]) -> float:
        total = sum(c.net_ms for c in st)
        return sum(c.net_ms for c in st if c.sim < self.thr) / total if total > 0 else 0.0

    def fast_path(self, face_open_ms: int) -> list[_VCheck] | None:
        n = int(self.r.voice_corr_checks)
        after = [c for c in self.checks if c.start_ms >= face_open_ms and c.end_ms > self.consumed_end][-n:]
        if len(after) >= n and sum(1 for c in after if c.sim < self.thr) >= self.r.voice_corr_bad:
            return after
        return None

    def start(self, st: list[_VCheck], corr: str, fast: bool, extra: dict[str, object]) -> RuleEvent:
        bads = [c for c in st if c.sim < self.thr]
        self._sims = [c.sim for c in st]
        self.consumed_end = self.open_after = st[-1].end_ms
        self.evidence = 0
        measured = {
            "sim_med": _r(statistics.median(self._sims)),
            "sim_min": _r(min(self._sims)),
            "bad_windows": len(bads),
            "windows": len(st),
            "net_s": round(sum(c.net_ms for c in st) / 1000, 1),
            "bad_share": _r(self.bad_share(st)),
            "corroborated": 1,
            "corr": corr,
            "fast": 1 if fast else 0,
            **extra,
        }
        return self._start(bads[0].start_ms if bads else st[0].start_ms, measured)

    def while_open(self, c: _VCheck, extra: dict[str, object]) -> list[RuleEvent]:
        assert self.open is not None
        self._sims.append(c.sim)
        if c.sim < self.thr:
            self.evidence += 1
        recent: list[_VCheck] = []
        net = 0
        for x in reversed(self.checks):
            if x.end_ms <= self.open_after:
                break
            recent.append(x)
            net += x.net_ms
            if net >= self.r.voice_clear_net_s * 1000:
                break
        if net < self.r.voice_clear_net_s * 1000:
            return []
        if sum(1 for x in recent if x.sim >= self.thr) / len(recent) < self.r.voice_clear_share:
            return []
        self.consumed_end = c.end_ms
        return [
            self._end(
                c.end_ms,
                {
                    "duration_s": round((c.end_ms - self.open.started_ms) / 1000, 1),
                    "sim_med": _r(statistics.median(self._sims)),
                    "sim_min": _r(min(self._sims)),
                    "windows": len(self._sims),
                    "ended_by": "voice_matches",
                    **extra,
                },
            )
        ]

    def end_honest(self, c: _VCheck, extra: dict[str, object]) -> list[RuleEvent]:
        """Review M6: the episode ends after a run of honest-only speech (``voice_matches``: the
        voice is the candidate's on another channel), marked ``honest_close``."""
        assert self.open is not None
        self.consumed_end = c.end_ms
        return [
            self._end(
                c.end_ms,
                {
                    "duration_s": round((c.end_ms - self.open.started_ms) / 1000, 1),
                    "sim_med": _r(statistics.median(self._sims)),
                    "sim_min": _r(min(self._sims)),
                    "windows": len(self._sims),
                    "ended_by": "voice_matches",
                    "honest_close": 1,
                    **extra,
                },
            )
        ]


def _split2(embs: list[np.ndarray]) -> tuple[float, float] | None:
    """A 2-means split of the enrolment embeddings (logged only, decision 9): (minor share, cosine
    of the two centres). Deterministic: seeded by the farthest points. None under 4 windows."""
    if len(embs) < 4:
        return None
    x = np.stack([_unit(e) for e in embs])
    mean = _unit(x.mean(axis=0))
    a = int(np.argmin(x @ mean))
    b = int(np.argmin(x @ x[a]))
    ca, cb = x[a].copy(), x[b].copy()
    side = np.zeros(len(x), dtype=bool)
    for _ in range(10):
        side = (x @ ca) >= (x @ cb)
        if side.all() or not side.any():
            break
        ca, cb = _unit(x[side].mean(axis=0)), _unit(x[~side].mean(axis=0))
    minor = min(int(side.sum()), int((~side).sum())) / len(x)
    return round(minor, 2), round(cosine(ca, cb), 2)


def _pct(values: list[float] | deque[float], q: float) -> float:
    return round(float(np.percentile(np.array(list(values)), q)), 2) if values else 0.0


class EmbedCache:
    """Review S1 (``log`` only): the call's hub and the shadow hub see the same windows and often
    the same face crop; whichever embeds first leaves the vector here for the other, which takes it
    (once). Bounded; vectors only, never audio or pixels; memory only."""

    def __init__(self, size: int = 256) -> None:
        self._size = size
        self._items: dict[tuple[object, ...], np.ndarray] = {}
        self.hits = 0

    def take(self, key: tuple[object, ...]) -> np.ndarray | None:
        emb = self._items.pop(key, None)
        if emb is not None:
            self.hits += 1
        return emb

    def clear(self) -> None:
        self._items.clear()

    def put(self, key: tuple[object, ...], emb: np.ndarray) -> None:
        self._items[key] = emb
        while len(self._items) > self._size:
            del self._items[next(iter(self._items))]


# ── per-person face slot ────────────────────────────────────────────────────


@dataclass
class _Slot:
    index: int
    best_sharp: float = -1.0
    crop: np.ndarray | None = None
    t_ms: int = 0
    face_px: float = 0.0


@dataclass
class _FaceState:
    anchor_ms: int
    slot_ms: int
    slot: _Slot | None = None
    last_crop_t: int | None = None


@dataclass
class _RejoinCase:
    pid: int
    arrived_ms: int
    face_sims: list[float] = field(default_factory=list)
    face_px: list[float] = field(default_factory=list)
    voice_sims: list[float] = field(default_factory=list)
    voice_net_ms: int = 0
    face_result: str | None = None  # match | differ | none
    voice_result: str | None = None
    decided: bool = False


@dataclass(frozen=True)
class RejoinDecision:
    participant_id: int
    decided_by: Literal["face", "voice"]
    t_ms: int


IdentityOut = RuleEvent | RejoinDecision


class IdentityHub:
    """Voice and face continuity of the candidate, plus the rejoin decision for provisional ids."""

    def __init__(
        self,
        rules: Mapping[str, Mapping[str, float] | None],
        ids: IdFactory,
        *,
        voice_embedder: object | None,
        face_embedder: object | None,
        face_cropper: object | None,
        restarted: bool,
        video: bool,
        engine_word: str = "none",
        face_slot_ms: int = FACE_SLOT_MS,
        face_enrol_slot_ms: int | None = None,
        live: bool = False,
        identity_cfg: IdentityCfg | None = None,
        embed_cache: EmbedCache | None = None,
    ) -> None:
        """``rules`` maps the three rule ids to their thresholds, or None when the rule is off.

        ``face_slot_ms`` is the face-check period (10 s live, 5 s after the call);
        ``face_enrol_slot_ms`` the period while the gallery is being enrolled (default: the same).

        A1 ``live``: set ONLY by the live pipeline when ``R1_WATCH_IDENTITY_LIVE`` is not off and the
        bind carries the ``identity`` block (``identity_cfg``). The default False (every other
        construction, the after-call pass included) is today's behaviour exactly."""
        self.live = bool(live)
        self._cfg = identity_cfg if identity_cfg is not None else IdentityCfg()
        r = self._cfg.rule
        self._live_face = self.live and self._cfg.face != "off"
        self._live_voice = self.live and self._cfg.voice != "off"
        #: W-V1: guarded enrolment needs video (the guards are visual); without it today's is used
        self._guarded = self.live and self._cfg.enrol == "on" and video
        self._guard_wanted = self.live and self._cfg.enrol != "off"
        self._face_slot_ms = int(face_slot_ms)
        self._face_enrol_slot_ms = int(face_enrol_slot_ms or face_slot_ms)
        self._voice = voice_embedder
        self._face = face_embedder
        self._cropper = face_cropper
        self.restarted = restarted
        self.video = video
        self.engine_word = engine_word if engine_word.isidentifier() else "none"
        self._ids = ids
        vt, ft, rt = rules.get("voice_mismatch"), rules.get("face_mismatch"), rules.get("identity_after_rejoin")
        prov = lambda: "provisional"  # noqa: E731
        self._vt, self._ft = vt, ft
        self.voice_rule = self._new_voice_rule() if vt is not None and voice_embedder is not None else None
        self.face_rule = self._new_face_rule() if ft is not None and face_embedder is not None and face_cropper and video else None
        self.rejoin_rule = RejoinRule(rt, None, prov, ids) if rt is not None else None
        self._voice_sim = float(r.voice_sim) if self._live_voice else (float(vt["sim"]) if vt is not None else 0.30)
        self._face_sim = float(r.face_sim) if self._live_face else (float(ft["sim"]) if ft is not None else 0.30)
        self._face_wait_ms = int(float(rt["face_wait_s"]) * 1000) if rt is not None else 30_000
        self._voice_need_ms = int(float(rt["voice_speech_s"]) * 1000) if rt is not None else 15_000
        # voice state
        self.voice_tl = Timeline()
        self.face_tl = Timeline()
        self._windowers: dict[int, SpeechWindower] = {}
        self._pending: deque[tuple[int, VoiceWindow]] = deque(maxlen=64)
        self._interviewer = InterviewerActivity()
        self._bot_windower = SpeechWindower(hop=VOICE_WINDOW_SAMPLES)
        self._bot_bank: deque[np.ndarray] = deque(maxlen=BOT_BANK_MAX)
        self._bot_windows = 0
        self._enrol: list[tuple[int, np.ndarray]] = []
        self._enrol_net_ms = 0
        self._centroid: np.ndarray | None = None
        self.voice_status = "collecting"
        self._voice_anchor: int | None = None
        self.enrol_sim_med = 0.0
        self.enrol_sim_p10 = 0.0
        self.enrol_windows = 0
        self.echo_overlap_dropped = 0
        self.echo_bank_dropped = 0
        self.voice_windows = 0
        # face state
        self._faces: dict[int, _FaceState] = {}
        self._gallery: list[np.ndarray] = []
        self.face_status = "collecting"
        self._face_anchor: int | None = None
        self.gallery_trimmed = 0
        self.face_checks = 0
        # identity
        self.candidate_id: int | None = None
        self._cases: dict[int, _RejoinCase] = {}
        self.busy_ms = 0
        #: review S1 (``log``): shared with the shadow hub so one embedding serves both
        self._cache = embed_cache
        # A1 live state (used only when ``live``; numbers only leave through ``stats``)
        self._templates: list[np.ndarray] = []
        self._admitted: list[tuple[np.ndarray, tuple[bool, bool, bool]]] = []
        self._admit_net_ms = 0
        self._first_admit_t: int | None = None
        self._enrol_seen: list[tuple[np.ndarray, tuple[bool, bool, bool]]] = []
        self.enrol_mode: str | None = None
        self.enrol_trimmed = 0
        self.enrol_admitted_n = 0
        self.enrol_rejected = dict.fromkeys(ENROL_REJECT_WORDS, 0)
        self.enrol_purity: tuple[float, float, float] | None = None
        self.enrol_split: tuple[float, float] | None = None
        self.enrol_started_t: int | None = None
        self.enrol_done_t: int | None = None
        self.voice_span_dropped = 0
        self.voice_checks = 0
        self.voice_checks_ok = 0
        self.voice_drift = 0
        self.voice_adapted = 0
        self.voice_low_unclear = 0
        self.face_eps = 0
        self.voice_eps = 0
        self._vsims: deque[float] = deque(maxlen=TIMELINE_MAX)
        self._fsims: deque[float] = deque(maxlen=TIMELINE_MAX)
        self._buckets: dict[str, dict[int, list[tuple[float, bool]]]] = {"voice": {}, "face": {}}
        self._visual: deque[TimedSample] = deque()
        #: the episode ends ``stop_live`` already produced: kept if it raises after them, so
        #: ``force_today`` returns them; emptied by every clean ``stop_live`` and by ``force_today``
        self._stop_closed: list[IdentityOut] = []
        #: open episodes ``force_today`` could neither close nor end by hand (the pipeline counts them)
        self.teardown_failures = 0
        self._video_t: int | None = None
        self._last_voiced_t: int | None = None
        self._last_check_frame: int | None = None
        self._ext: dict[str, list[list[int | None]]] = {"faces_multiple": [], "face_absent": [], "lips": []}
        self._ext_keys: dict[str, list[int | None]] = {}
        #: A1 review M6: net speech of the open voice episode's latest honest-only run
        self._honest_run_ms = 0
        self._honest_sims: list[float] = []
        self._adapt_buf: list[_VCheck] = []
        self._adapt_last_end = -1
        self.origin_ms: int | None = None

    def _new_voice_rule(self) -> VoiceMismatchRule | LiveVoiceRule:
        assert self._vt is not None
        cand = lambda: "candidate"  # noqa: E731
        if self._live_voice:
            return LiveVoiceRule(self._vt, None, cand, self._ids, rule=self._cfg.rule)
        return VoiceMismatchRule(self._vt, None, cand, self._ids)

    def _new_face_rule(self) -> FaceMismatchRule:
        assert self._ft is not None
        cand = lambda: "candidate"  # noqa: E731
        if self._live_face:
            r = self._cfg.rule
            limits = {"sim": float(r.face_sim), "bad": int(r.face_bad)}
            return FaceMismatchRule(
                limits, None, cand, self._ids, clear=int(r.face_clear), clear_sim=FACE_CLEAR_SIM, again_sim=FACE_AGAIN_SIM
            )
        return FaceMismatchRule(self._ft, None, cand, self._ids)

    # ── state words ─────────────────────────────────────────────────────

    def enrol_words(self) -> tuple[str, str]:
        """(face_enrol, voice_enrol) for health 3.7."""
        face = "off" if self.face_rule is None else self._word(self.face_status)
        voice = "off" if self.voice_rule is None else self._word(self.voice_status)
        return face, voice

    def _word(self, status: str) -> str:
        if self.restarted:
            return "restarted"
        return "done" if status == "done" else "insufficient"

    def baseline_ready(self, modality: str) -> bool:
        return (self._centroid is not None) if modality == "voice" else (self.face_status == "done")

    # ── identity events from the tracker ────────────────────────────────

    def set_candidate(self, pid: int, t_ms: int | None) -> None:
        """The candidate is established (``t_ms``) or loaded from the map after a restart (None:
        the enrolment clocks then start at the first usable window or crop)."""
        if self.candidate_id is None and t_ms is not None:
            self._voice_anchor = self._voice_anchor or t_ms
            self._face_anchor = self._face_anchor or t_ms
        self.candidate_id = pid
        self._cases.pop(pid, None)

    def add_provisional(self, pid: int, t_ms: int) -> None:
        if pid not in self._cases and len(self._cases) < MAX_PROVISIONAL:
            self._cases[pid] = _RejoinCase(pid, t_ms)

    def drop_provisional(self, pid: int) -> None:
        self._cases.pop(pid, None)

    # ── audio ───────────────────────────────────────────────────────────

    def on_bot_frame(self, t_ms: int, frame: np.ndarray, voiced: bool) -> None:
        self._interviewer.add(t_ms, voiced)
        if self._voice is None:
            return
        window = self._bot_windower.add(t_ms, frame, voiced)
        if window is None:
            return
        self._bot_windows += 1
        if len(self._bot_bank) >= BOT_BANK_DENSE and self._bot_windows % 2:
            return
        self._bot_bank.append(self._embed_voice(window.samples, ("bot", window.start_ms, window.end_ms, len(window.samples))))

    def on_audio_frame(self, pid: int, role: str | None, t_ms: int, frame: np.ndarray, voiced: bool) -> None:
        if self._voice is None or role not in ("candidate", "provisional"):
            return
        if self.live:
            self._origin(t_ms)
            if voiced and role == "candidate":
                self._last_voiced_t = t_ms
        if role == "candidate" and self.voice_rule is None and not self._cases:
            return
        w = self._windowers.get(pid)
        if w is None:
            if len(self._windowers) >= MAX_PROVISIONAL + 1:
                return
            w = self._windowers[pid] = SpeechWindower()
        window = w.add(t_ms, frame, voiced)
        if window is not None:
            self._pending.append((pid, window))

    def _embed_voice(self, samples: np.ndarray, key: tuple[object, ...] | None = None) -> np.ndarray:
        if self._cache is not None and key is not None:
            hit = self._cache.take(key)
            if hit is not None:
                return hit
        import time

        t0 = time.perf_counter()
        emb = np.asarray(self._voice.embed(samples), dtype=np.float32)  # type: ignore[union-attr]
        self.busy_ms += int((time.perf_counter() - t0) * 1000)
        if self._cache is not None and key is not None:
            self._cache.put(key, emb)
        return emb

    def _echo_by_bank(self, emb: np.ndarray) -> bool:
        if any(cosine(emb, ref) >= ECHO_SIM for ref in self._bot_bank):
            self.echo_bank_dropped += 1
            return True
        return False

    def _voice_extra(self) -> dict[str, object]:
        return {
            "engine": self.engine_word,
            "enrol": "restarted" if self.restarted else "done",
            "enrol_windows": self.enrol_windows,
            "enrol_sim_med": _r(self.enrol_sim_med),
            "enrol_sim_p10": _r(self.enrol_sim_p10),
            "echo_ref": "live" if self._bot_bank else "none",
            "echo_dropped": self.echo_overlap_dropped + self.echo_bank_dropped,
        }

    def _process_window(self, pid: int, window: VoiceWindow, now: int, settled: bool = False) -> list[IdentityOut]:
        if self.live:
            return self._process_window_live(pid, window, now, settled)
        if self._interviewer.overlap(window.frame_times) >= ECHO_OVERLAP:
            self.echo_overlap_dropped += 1
            return []
        emb = self._embed_voice(window.samples, ("voice", pid, window.start_ms, window.end_ms, len(window.samples)))
        if self._echo_by_bank(emb):
            return []
        self.voice_windows += 1
        out: list[IdentityOut] = []
        if pid == self.candidate_id:
            if self._centroid is None:
                self._enrol_voice(window, emb, now)
                return out
            sim = cosine(emb, self._centroid)
            ok = sim >= self._voice_sim
            self.voice_tl.add(Check(window.end_ms, sim, ok, pid))
            if self.voice_rule is not None:
                events = self.voice_rule.on_check(window.start_ms, window.end_ms, sim, pid, self._voice_extra())
                out += self._fuse_events(events, "voice", window.end_ms)
            return out
        case = self._cases.get(pid)
        if case is not None and self._centroid is not None:
            sim = cosine(emb, self._centroid)
            self.voice_tl.add(Check(window.end_ms, sim, sim >= self._voice_sim, pid))
            if not case.decided:
                case.voice_sims.append(sim)
                case.voice_net_ms += 3000 if len(case.voice_sims) == 1 else 1500
        return out

    def _enrol_voice(self, window: VoiceWindow, emb: np.ndarray, now: int) -> None:
        if self.voice_status != "collecting":
            return
        if self._voice_anchor is None:
            self._voice_anchor = window.start_ms
        self._enrol.append((window.end_ms, emb))
        self._enrol_net_ms += 3000 if len(self._enrol) == 1 else 1500
        if self._enrol_net_ms >= VOICE_ENROL_NET_MS and len(self._enrol) >= VOICE_ENROL_MIN_WINDOWS:
            embs = [e for _, e in self._enrol]
            centroid = _unit(np.mean(np.stack(embs), axis=0))
            sims = [cosine(e, centroid) for e in embs]
            med = statistics.median(sims)
            keep = [e for e, s in zip(embs, sims, strict=True) if s >= med - ENROL_TRIM_BELOW_MEDIAN]
            if len(keep) >= VOICE_ENROL_MIN_WINDOWS and len(keep) < len(embs):
                centroid = _unit(np.mean(np.stack(keep), axis=0))
                sims = [cosine(e, centroid) for e in keep]
            self._centroid = centroid.astype(np.float32)
            self.enrol_windows = len(sims)
            self.enrol_sim_med = statistics.median(sims)
            self.enrol_sim_p10 = float(np.percentile(np.array(sims), 10))
            self._enrol = []  # window embeddings are no longer needed: only the centroid stays
            self.voice_status = "done"
            self.voice_tl.enrolled = True

    # ── video ───────────────────────────────────────────────────────────

    def on_face_sample(self, pid: int, role: str | None, frame: DecodedFrame, sample: FaceSample, faces_in_view: int) -> list[IdentityOut]:
        if self._face is None or self._cropper is None or not self.video or role not in ("candidate", "provisional"):
            return []
        if role == "candidate" and self.face_rule is None and not self._cases:
            return []
        state = self._faces.get(pid)
        provisional = role == "provisional"
        if state is None:
            if len(self._faces) >= MAX_PROVISIONAL + 1:
                return []
            state = self._faces[pid] = _FaceState(sample.t_ms, FACE_SLOT_PROVISIONAL_MS if provisional else self._candidate_slot_ms())
        if not provisional and state.slot_ms != self._candidate_slot_ms():
            state.slot_ms, state.anchor_ms, state.slot = self._candidate_slot_ms(), sample.t_ms, None
        out = self._close_face_slot(pid, state, sample.t_ms)
        face = sample.primary
        if face is None or faces_in_view != 1 or not self._face_gates(face):
            return out
        gap = FACE_SAMPLE_GAP_PROVISIONAL_MS if provisional else FACE_SAMPLE_GAP_MS
        if state.last_crop_t is not None and sample.t_ms - state.last_crop_t < gap:
            return out
        state.last_crop_t = sample.t_ms
        got = self._cropper.crop(frame, face)  # type: ignore[union-attr]
        if got is None:
            return out
        crop, sharp = got
        if sharp < ID_MIN_SHARPNESS:
            return out
        index = (sample.t_ms - state.anchor_ms) // state.slot_ms
        if state.slot is None or state.slot.index != index:
            state.slot = _Slot(index)
        if sharp > state.slot.best_sharp:
            state.slot.best_sharp, state.slot.crop, state.slot.t_ms, state.slot.face_px = sharp, crop, sample.t_ms, face.height_px
        return out

    def _candidate_slot_ms(self) -> int:
        return self._face_slot_ms if self.face_status == "done" else self._face_enrol_slot_ms

    @staticmethod
    def _face_gates(face: Face) -> bool:
        return (
            is_present(face)
            and face.kps is not None
            and face.height_px >= ID_MIN_FACE_PX
            and face.yaw is not None
            and abs(face.yaw) <= ID_MAX_YAW
            and face.pitch is not None
            and abs(face.pitch) <= ID_MAX_PITCH
            and (face.ear is None or face.ear >= ID_MIN_EAR)
        )

    def _close_face_slot(self, pid: int, state: _FaceState, now: int) -> list[IdentityOut]:
        slot = state.slot
        if slot is None or slot.crop is None:
            return []
        if now < state.anchor_ms + (slot.index + 1) * state.slot_ms:
            return []
        state.slot = None
        crop, t, px = slot.crop, slot.t_ms, slot.face_px
        slot.crop = None  # pixels dropped here
        import time

        key = ("face", pid, t)
        hit = self._cache.take(key) if self._cache is not None else None
        if hit is not None:
            emb = hit
        else:
            t0 = time.perf_counter()
            emb = np.asarray(self._face.embed(crop), dtype=np.float32)  # type: ignore[union-attr]
            self.busy_ms += int((time.perf_counter() - t0) * 1000)
            if self._cache is not None:
                self._cache.put(key, emb)
        del crop
        return self._face_embedding(pid, t, emb, px)

    def _face_embedding(self, pid: int, t_ms: int, emb: np.ndarray, face_px: float) -> list[IdentityOut]:
        out: list[IdentityOut] = []
        if pid == self.candidate_id:
            if self.face_status != "done":
                self._enrol_face(t_ms, emb)
                return out
            sim = max(cosine(emb, g) for g in self._gallery)
            self.face_checks += 1
            ok = sim >= self._face_sim
            self.face_tl.add(Check(t_ms, sim, ok, pid))
            if self.live:
                self._fsims.append(sim)
                self._bucket("face", t_ms, sim, ok)
            if self.face_rule is not None:
                extra: dict[str, object] = {"gallery_n": len(self._gallery), "enrol": "restarted" if self.restarted else "done"}
                if self._live_face:
                    extra["live"] = 1
                was_bad = self.face_rule.bad_now
                events = self.face_rule.on_check(t_ms, sim, face_px, pid, extra)
                out += self._fuse_events(events, "face", t_ms)
                if not events and self.face_rule.bad_now != was_bad:
                    self._face_turned(t_ms)
            return out
        case = self._cases.get(pid)
        if case is not None and self.face_status == "done":
            sim = max(cosine(emb, g) for g in self._gallery)
            self.face_tl.add(Check(t_ms, sim, sim >= self._face_sim, pid))
            if not case.decided and t_ms - case.arrived_ms <= self._face_wait_ms:
                case.face_sims.append(sim)
                case.face_px.append(face_px)
        return out

    def _face_turned(self, t_ms: int) -> None:
        """Live rule: the open face episode went in between, or is bad again (as at its start)."""
        if not self._face_bad_now():
            self.face_tl.close_episode(t_ms)
            return
        assert self.face_rule is not None
        self._adapt_buf = []
        self._honest_reset()
        self.face_tl.open_episode(self.face_rule.bad_since)

    def _face_bad_now(self) -> bool:
        """The face is a mismatch now; an open episode alone is only the flag."""
        return self.face_rule is not None and self.face_rule.bad_now

    def _enrol_face(self, t_ms: int, emb: np.ndarray) -> None:
        if self.face_status != "collecting":
            return
        if self._face_anchor is None:
            self._face_anchor = t_ms
        self._gallery.append(emb)
        elapsed = t_ms - self._face_anchor
        if len(self._gallery) >= FACE_GALLERY or (elapsed >= FACE_ENROL_TARGET_MS and len(self._gallery) >= FACE_GALLERY_MIN):
            self._finish_gallery()

    def _finish_gallery(self) -> None:
        g = self._gallery
        if len(g) > FACE_GALLERY_MIN:
            meds = []
            for i, e in enumerate(g):
                meds.append(statistics.median(cosine(e, o) for j, o in enumerate(g) if j != i))
            overall = statistics.median(meds)
            keep = [e for e, m in zip(g, meds, strict=True) if m >= overall - ENROL_TRIM_BELOW_MEDIAN]
            if len(keep) >= FACE_GALLERY_MIN:
                self.gallery_trimmed = len(g) - len(keep)
                self._gallery = keep
        self.face_status = "done"
        self.face_tl.enrolled = True

    # ── fusion ──────────────────────────────────────────────────────────

    def _fuse_events(self, events: list[RuleEvent], modality: str, t_now: int) -> list[IdentityOut]:
        mine = self.voice_tl if modality == "voice" else self.face_tl
        other = self.face_tl if modality == "voice" else self.voice_tl
        for ev in events:
            ep = ev.episode
            if ev.kind == "start":
                if modality == "voice":
                    self.voice_eps += 1
                else:
                    self.face_eps += 1
                self._adapt_buf = []
                self._honest_reset()
                mine.open_episode(ep.started_ms)
                ep.measured.update(fuse(other, ep.started_ms, max(t_now, ep.started_ms)))
            elif ev.kind == "end":
                assert ep.ended_ms is not None
                mine.close_episode(ep.ended_ms)
                ep.measured.update(fuse(other, ep.started_ms, ep.ended_ms))
        return list(events)

    # ── ticks ───────────────────────────────────────────────────────────

    def tick(self, now: int, video_t: int | None = None) -> list[IdentityOut]:
        """``video_t`` (A1, live hub only): the candidate's latest analysed video time, so a voice
        window is decided once the video has caught up with it (W-S1)."""
        out: list[IdentityOut] = []
        if self.live:
            out += self._settle_live(now, video_t)
        while self._pending and now - self._pending[0][1].end_ms >= WINDOW_SETTLE_MS and not self.live:
            pid, window = self._pending.popleft()
            out += self._process_window(pid, window, now)
        if self.live and self.voice_status == "collecting":
            self._try_lock(now)
        if self._voice_anchor is not None and self.voice_status == "collecting" and now - self._voice_anchor >= ENROL_DEADLINE_MS:
            self.voice_status = "insufficient"
            self._enrol = []
            if self.live:
                self._admitted = []
                self._enrol_seen = []
                self.enrol_mode = "late" if self._guarded else "unguarded"
        if self._face_anchor is not None and self.face_status == "collecting" and now - self._face_anchor >= ENROL_DEADLINE_MS:
            if len(self._gallery) >= FACE_GALLERY_MIN:
                self._finish_gallery()
            else:
                self.face_status = "insufficient"
                self._gallery = []
        for pid, state in list(self._faces.items()):
            out += self._close_face_slot(pid, state, now)
        out += self._decide_rejoins(now)
        return out

    def _decide_rejoins(self, now: int) -> list[IdentityOut]:
        out: list[IdentityOut] = []
        for case in list(self._cases.values()):
            if case.decided:
                continue
            if self.restarted:
                continue  # no trustworthy live baseline: the decision stays open (post-call decides)
            face_possible = self.face_status == "done" and self.video and self._face is not None
            voice_possible = self._centroid is not None
            if case.face_result is None:
                if not face_possible:
                    case.face_result = "none" if self.face_status != "collecting" or now - case.arrived_ms >= self._face_wait_ms else None
                elif len(case.face_sims) >= REJOIN_FACE_CROPS or (now - case.arrived_ms >= self._face_wait_ms and case.face_sims):
                    case.face_result = "match" if max(case.face_sims) >= self._face_sim else "differ"
                elif now - case.arrived_ms >= self._face_wait_ms:
                    case.face_result = "none"
            if case.voice_result is None:
                if not voice_possible:
                    if self.voice_status != "collecting" or now - case.arrived_ms >= REJOIN_VOICE_DEADLINE_MS:
                        case.voice_result = "none"
                elif case.voice_net_ms >= self._voice_need_ms:
                    case.voice_result = "match" if statistics.median(case.voice_sims) >= self._voice_sim else "differ"
                elif now - case.arrived_ms >= REJOIN_VOICE_DEADLINE_MS:
                    if len(case.voice_sims) >= REJOIN_VOICE_MIN_WINDOWS:
                        case.voice_result = "match" if statistics.median(case.voice_sims) >= self._voice_sim else "differ"
                    else:
                        case.voice_result = "none"
            results = (case.face_result, case.voice_result)
            if "match" in results and "differ" not in results:
                case.decided = True
                by: Literal["face", "voice"] = "face" if case.face_result == "match" else "voice"
                out.append(RejoinDecision(case.pid, by, now))
                continue
            if "differ" in results and None not in results:
                case.decided = True
                if self.rejoin_rule is not None:
                    out.append(self.rejoin_rule.raise_for(case.pid, case.arrived_ms, now, self._rejoin_measured(case)))
                continue
            if results == ("none", "none"):
                case.decided = True  # no evidence either way: stays provisional, post-call decides
        return out

    def _rejoin_measured(self, case: _RejoinCase) -> dict[str, object]:
        f, v = case.face_result or "none", case.voice_result or "none"
        both = [f, v]
        if both.count("differ") == 2:
            fused = "differs"
        elif "match" in both:
            fused = "matches"
        else:
            fused = "unavailable"
        m: dict[str, object] = {
            "face_result": f,
            "voice_result": v,
            "face_checks": len(case.face_sims),
            "voice_windows": len(case.voice_sims),
            "other_modality": fused,
        }
        if case.face_sims:
            m["face_sim_max"] = _r(max(case.face_sims))
            m["face_px_med"] = round(statistics.median(case.face_px), 1)
        if case.voice_sims:
            m["voice_sim_med"] = _r(statistics.median(case.voice_sims))
        return m

    def _close_open(self, now: int, reason: str) -> list[IdentityOut]:
        out: list[IdentityOut] = []
        for rule, tl, other in ((self.voice_rule, self.voice_tl, self.face_tl), (self.face_rule, self.face_tl, self.voice_tl)):
            if rule is not None and rule.open is not None:
                start = rule.open.started_ms
                for ev in rule.close(now, reason):
                    tl.close_episode(now)
                    ev.episode.measured.update(fuse(other, start, now))
                    out.append(ev)
        return out

    def finish(self, now: int, reason: str = "call_end") -> list[IdentityOut]:
        out = self.tick(now)
        out += self._close_open(now, reason)
        self.drop_templates()
        return out

    def reset_candidate(self, now: int) -> list[IdentityOut]:
        """The established candidate was the bot (H2): end its same-person episodes, forget every
        template made from it and enrol again from the next candidate."""
        out = self._close_open(now, "not_candidate")
        old = self.candidate_id
        self.candidate_id = None
        self._centroid = None
        self._enrol = []
        self._enrol_net_ms = 0
        self.voice_status = "collecting"
        self._voice_anchor = None
        self.enrol_windows = 0
        self.enrol_sim_med = self.enrol_sim_p10 = 0.0
        self._gallery = []
        self.face_status = "collecting"
        self._face_anchor = None
        self.voice_tl = Timeline()
        self.face_tl = Timeline()
        if old is not None:
            self._windowers.pop(old, None)
            self._faces.pop(old, None)
            self._pending = deque(((p, w) for p, w in self._pending if p != old), maxlen=self._pending.maxlen)
        if self.voice_rule is not None and self._vt is not None:
            self.voice_rule = self._new_voice_rule()
        if self.face_rule is not None and self._ft is not None:
            self.face_rule = self._new_face_rule()
        if self.live:
            self._reset_live_enrolment()
            self.forget_visual()
        return out

    def drop_templates(self) -> None:
        """Forget every template and pixel (called at the end of the call)."""
        self._centroid = None
        self._enrol = []
        self._gallery = []
        self._bot_bank.clear()
        self._pending.clear()
        self._windowers.clear()
        for state in self._faces.values():
            state.slot = None
        self._faces.clear()
        if self.live:
            self._templates = []
            self._admitted = []
            self._enrol_seen = []
            self._adapt_buf = []
            self._visual.clear()
            if isinstance(self.voice_rule, LiveVoiceRule):
                self.voice_rule.checks.clear()

    def has_templates(self) -> bool:
        live = bool(self._templates or self._admitted or self._enrol_seen or self._adapt_buf)
        return bool(self._centroid is not None or self._enrol or self._gallery or self._bot_bank or live)

    # ── A1: the live hub (``live`` only; never reached by the after-call pass) ──

    def _origin(self, t_ms: int) -> None:
        if self.origin_ms is None:
            self.origin_ms = t_ms

    def _hand_out_kept(self) -> list[IdentityOut]:
        """The ends ``stop_live`` kept, handed out once: the list is emptied in place, never replaced."""
        out: list[IdentityOut] = list(self._stop_closed)
        self._stop_closed.clear()
        return out

    def _fuse_end_again(self, ev: IdentityOut) -> None:
        """The cross-modality numbers of a hard-closed end, computed for its whole span (the same
        values ``_fuse_events`` gives). If they cannot be computed, the end carries none (never the
        stale ones its start was fused with)."""
        try:
            assert isinstance(ev, RuleEvent)
            ep = ev.episode
            other = self.face_tl if ep.rule_id == "voice_mismatch" else self.voice_tl
            ep.measured.update(fuse(other, ep.started_ms, ep.ended_ms if ep.ended_ms is not None else ep.started_ms))
        except Exception:  # noqa: BLE001 - numbers only; the end itself still goes out
            try:
                for key in ("other_modality", "other_checks", "other_ok_ratio"):
                    ev.episode.measured.pop(key, None)  # type: ignore[union-attr]
            except Exception:  # noqa: BLE001
                pass

    def _close_spans(self, now: int) -> None:
        """No span stays open in either identity timeline (a no-op when none is)."""
        for tl in (self.voice_tl, self.face_tl):
            try:
                tl.close_all(now)
            except Exception:  # noqa: BLE001 - the next timeline and the fallback must still run
                pass

    def _end_by_hand(self, rule: object, now: int) -> list[IdentityOut]:
        """Best effort when a rule's own close raised: its open episode is dropped from the rule and
        ended ``superseded`` from what is known (id, start, ``now``), with no ``other_*`` or ``vc_*``
        numbers from its start. If even that fails, it is counted in ``teardown_failures``."""
        try:
            ep = rule.open  # type: ignore[attr-defined]
            if ep is None:
                return []
            rule.open = None  # type: ignore[attr-defined]
            ep.ended_ms = max(now, ep.started_ms)
            kept = {k: v for k, v in ep.measured.items() if not k.startswith(("other_", "vc_"))}
            ep.measured = {**kept, "duration_s": round(max((now - ep.started_ms) / 1000, 0.0), 1), "ended_by": "superseded"}
            return [RuleEvent("end", ep)]
        except Exception:  # noqa: BLE001 - see the docstring
            self.teardown_failures += 1
            return []

    def force_today(self, now: int) -> list[IdentityOut]:
        """Review R2: the last resort when ``stop_live`` itself failed: a hard, idempotent close that
        assumes nothing about how far ``stop_live`` got. In order, no step able to stop the next:
        (a) the ends ``stop_live`` kept (lost with its exception otherwise); (b) every episode still
        open ends ``superseded``, and every end is fused again for its whole span (or carries no
        cross-modality numbers); (c) every span still open in the identity timelines ends at ``now``;
        (d) every live switch off and today's rules rebuilt, or, if that fails, no voice and face
        rules for the call. Returns those ends, each once, for the caller to emit; a second call
        returns nothing."""
        out: list[IdentityOut] = []
        try:
            out += self._hand_out_kept()
        except Exception:  # noqa: BLE001 - see the docstring
            pass
        for rule in (self.voice_rule, self.face_rule):
            try:
                if rule is not None and rule.open is not None:
                    out += rule.close(now, "superseded")
            except Exception:  # noqa: BLE001 - see the docstring
                out += self._end_by_hand(rule, now)
        for ev in out:
            self._fuse_end_again(ev)
        self._close_spans(now)
        self.live = False
        self._live_voice = self._live_face = self._guarded = self._guard_wanted = False
        self._cache = None
        try:
            self._voice_sim = float(self._vt["sim"]) if self._vt is not None else 0.30
            self._face_sim = float(self._ft["sim"]) if self._ft is not None else 0.30
            self.voice_rule = self._new_voice_rule() if self.voice_rule is not None else None
            self.face_rule = self._new_face_rule() if self.face_rule is not None else None
            self._face_slot_ms = self._face_enrol_slot_ms = FACE_SLOT_MS
            self._templates = []
            self._admitted = []
            self._adapt_buf = []
        except Exception:  # noqa: BLE001 - see the docstring
            self.voice_rule = None
            self.face_rule = None
        return out

    def stop_live(self, now: int) -> list[IdentityOut]:
        """A1 rollback (a re-bind without the identity block): this hub carries on as today's.

        An open live episode ends (``superseded``); today's voice and face rules start fresh with the
        bind's thresholds; the face checks return to today's 10 s; the voice template stays (the
        first one only: any re-adapted template is dropped). Guarded enrolment still collecting
        hands its admitted windows to today's 45 s enrolment. Ends an earlier attempt kept (it
        raised after closing) come out of this call too, each once, even when ``live`` is already off."""
        kept = self._stop_closed  # review: a later step that raises cannot lose these ends
        before = len(kept)  # ends of an earlier attempt that raised, never handed out
        if not self.live:
            return self._settle_kept(now, before)
        for modality, rule in (("voice", self.voice_rule), ("face", self.face_rule)):
            if rule is not None and rule.open is not None:
                events = rule.close(now, "superseded")
                kept += events  # kept before fusing; ``_fuse_events`` completes the same objects
                self._fuse_events(events, modality, now)
        self.live = False
        self._live_voice = self._live_face = self._guarded = self._guard_wanted = False
        self._voice_sim = float(self._vt["sim"]) if self._vt is not None else 0.30
        self._face_sim = float(self._ft["sim"]) if self._ft is not None else 0.30
        if self.voice_rule is not None:
            self.voice_rule = self._new_voice_rule()
        if self.face_rule is not None:
            self.face_rule = self._new_face_rule()
        self._face_slot_ms = FACE_SLOT_MS
        self._face_enrol_slot_ms = FACE_SLOT_MS
        self._templates = []
        if self.voice_status == "collecting" and self._centroid is None and self._admitted:
            self._enrol = [(now, emb) for emb, _ in self._admitted]
            self._enrol_net_ms = self._admit_net_ms
        self._admitted = []
        self._enrol_seen = []
        self._adapt_buf = []
        self._visual.clear()
        return self._settle_kept(now, before)  # a clean stop leaves nothing for a later ``force_today``

    def _settle_kept(self, now: int, earlier: int) -> list[IdentityOut]:
        """Hand out every kept end. The first ``earlier`` come from an attempt that raised after
        closing: they may be unfused and their spans open, so they are fused again and every span
        closed first (nothing to do when ``earlier`` is 0, the clean case)."""
        if earlier:
            for ev in self._stop_closed[:earlier]:
                self._fuse_end_again(ev)
            self._close_spans(now)
        return self._hand_out_kept()

    def on_visual(self, ts: TimedSample) -> None:
        """A1: every analysed face sample of the candidate (full and crop), for the guards (W-V1),
        the corroboration (W-V3) and the face word. Numbers only; kept 2 minutes."""
        if not self.live:
            return
        self._origin(ts.t_ms)
        if self._visual and ts.t_ms < self._visual[-1].t_ms:
            return
        self._visual.append(ts)
        self._video_t = ts.t_ms if self._video_t is None else max(self._video_t, ts.t_ms)
        while self._visual and self._visual[0].t_ms < ts.t_ms - VISUAL_KEEP_MS:
            self._visual.popleft()

    def note_episode(self, kind: str, t_ms: int, opening: bool, key: str | None = None) -> None:
        """A1: an episode of a rule outside the hub opened or closed (``faces_multiple``,
        ``face_absent`` of the candidate, or the live lip rule ``lips``). ``key`` (the flag's
        detection id) closes exactly the span it opened; without it the latest open span closes."""
        spans = self._ext.get(kind)
        if spans is None or not self.live:
            return
        if opening:
            span: list[int | None] = [t_ms, None]
            spans.append(span)
            del spans[:-64]
            if key is not None:
                self._ext_keys[key] = span
                while len(self._ext_keys) > 64:
                    del self._ext_keys[next(iter(self._ext_keys))]
            self._adapt_buf = []
            return
        if key is not None:
            span = self._ext_keys.pop(key, None)
            if span is not None and span[1] is None:
                span[1] = t_ms
            return
        for sp in reversed(spans):
            if sp[1] is None:
                sp[1] = t_ms
                return

    def forget_visual(self) -> None:
        """A1 review M4: the candidate changed (a bot correction, a new participant): the noted
        episodes and video of the previous person no longer say anything about this one."""
        self._ext = {k: [] for k in self._ext}
        self._ext_keys.clear()
        self._visual.clear()
        self._adapt_buf = []

    @property
    def lips_open(self) -> bool:
        return any(e is None for _, e in self._ext["lips"])

    def _lips_over(self, checks: list[_VCheck]) -> bool:
        """A1 review M3: a live lip episode whose time span overlaps one of these checks."""
        for s, e in self._ext["lips"]:
            assert s is not None
            if any(s <= c.end_ms and (e is None or e >= c.start_ms) for c in checks):
                return True
        return False

    def _episode_in(self, a: int, b: int) -> bool:
        if self.face_tl.episode_overlaps(a, b):
            return True
        for spans in self._ext.values():
            for s, e in spans:
                assert s is not None
                if s <= b and (e is None or e >= a):
                    return True
        return False

    def _any_open(self) -> bool:
        rules_open = self._face_bad_now() or (self.voice_rule is not None and self.voice_rule.open is not None)
        return rules_open or any(e is None for spans in self._ext.values() for _, e in spans)

    def _settle_live(self, now: int, video_t: int | None) -> list[IdentityOut]:
        """W-S1: a window is decided once the video has caught up with its end, or ``settle_cap_ms``
        after its end (its visual guard is then ``unknown``); never before the 1 s the echo filter
        needs for the interviewer's frames of the same moment."""
        if video_t is not None:
            self._video_t = video_t if self._video_t is None else max(self._video_t, video_t)
        cap = int(self._cfg.rule.settle_cap_ms)
        out: list[IdentityOut] = []
        while self._pending:
            pid, window = self._pending[0]
            age = now - window.end_ms
            settled = self._video_t is not None and self._video_t >= window.end_ms
            if age < WINDOW_SETTLE_MS or (self.video and not settled and age < cap):
                break
            self._pending.popleft()
            out += self._process_window(pid, window, now, settled)
        return out

    def _collecting(self) -> bool:
        return self.voice_status == "collecting" and self._centroid is None

    def _process_window_live(self, pid: int, window: VoiceWindow, now: int, settled: bool) -> list[IdentityOut]:
        cand = pid == self.candidate_id
        if self._interviewer.overlap(window.frame_times) >= ECHO_OVERLAP:
            self.echo_overlap_dropped += 1
            if cand and self._collecting():
                self.enrol_rejected["echo"] += 1
            return []
        if cand and window.end_ms - window.start_ms > int(self._cfg.rule.max_window_span_ms):
            # W-S2: a window stitched across pauses is not "speech at time t": not enrolled, not checked
            self.voice_span_dropped += 1
            if self._collecting():
                self.enrol_rejected["span"] += 1
            return []
        emb = self._embed_voice(window.samples, ("voice", pid, window.start_ms, window.end_ms, len(window.samples)))
        if self._echo_by_bank(emb):
            if cand and self._collecting():
                self.enrol_rejected["echo"] += 1
            return []
        self.voice_windows += 1
        out: list[IdentityOut] = []
        if cand:
            vis = self._window_visual(window, settled)
            guard = self._guard(window, vis) if self._guard_wanted else None
            if self._centroid is None:
                self._enrol_live(window, emb, now, vis, guard)
                return out
            return self._check_live(pid, window, emb, vis, guard)
        case = self._cases.get(pid)
        if case is not None and self._centroid is not None:
            sim = self._match(emb)
            self.voice_tl.add(Check(window.end_ms, sim, sim >= self._voice_sim, pid, window.end_ms - window.start_ms))
            if not case.decided:
                case.voice_sims.append(sim)
                case.voice_net_ms += 3000 if len(case.voice_sims) == 1 else 1500
        return out

    def _window_visual(self, window: VoiceWindow, settled: bool) -> _Vis:
        vis = _Vis(settled)
        if not settled:
            return vis
        a, b = window.start_ms, window.end_ms
        frames = window.frame_times
        vis.voiced_ms = len(frames) * FRAME_MS
        min_px = float(self._cfg.rule.lip_min_face_px)
        sel = [ts for ts in self._visual if a <= ts.t_ms <= b]
        prev: tuple[int, float] | None = None
        for i, ts in enumerate(sel):
            vis.n += 1
            if ts.faces_in_view == 1:
                vis.one += 1
            elif ts.faces_in_view > 1:
                vis.multi += 1
            else:
                vis.none += 1
            if ts.excluded == "share":
                vis.share = True
            nxt = sel[i + 1].t_ms if i + 1 < len(sel) else b
            dt = min(LIP_MAX_DT_MS, max(0, nxt - ts.t_ms))
            k = bisect.bisect_right(frames, ts.t_ms) - 1
            if k < 0 or ts.t_ms - frames[k] >= FRAME_MS * 2:
                continue  # not in voiced audio
            if ts.excluded is not None:
                prev = None
                continue
            f = ts.sample.primary
            if ts.faces_in_view != 1 or f is None or f.lip_open is None or f.height_px < min_px:
                prev = None
                continue
            vis.measured_ms += dt
            if lips_moving(ts.t_ms, f.lip_open, prev):
                vis.moving_ms += dt
            prev = (ts.t_ms, f.lip_open)
        vis.face_ok = self._face_near(a, b)
        return vis

    def _face_near(self, a: int, b: int) -> bool | None:
        """The nearest face check of the candidate within 3 s of [a, b] matched (None: no check)."""
        best: Check | None = None
        best_d = GUARD_FACE_NEAR_MS + 1
        for c in self.face_tl.between(a - GUARD_FACE_NEAR_MS, b + GUARD_FACE_NEAR_MS, self.candidate_id):
            d = 0 if a <= c.t_ms <= b else min(abs(c.t_ms - a), abs(c.t_ms - b))
            if d < best_d:
                best, best_d = c, d
        return None if best is None else best.ok

    def _guard(self, window: VoiceWindow, vis: _Vis) -> str | None:
        """W-V1: None when the window may enter the template, else the first failed guard's word."""
        r = self._cfg.rule
        if not vis.known:
            return "unknown"
        if vis.share:
            return "share"
        if vis.one != vis.n:
            return "faces"
        if self._episode_in(window.start_ms, window.end_ms):
            return "episode"
        if vis.lip_coverage < r.enrol_lip_coverage or vis.lip_ratio < r.enrol_lip_ratio:
            return "lips"
        if self.face_status == "done":
            if vis.face_ok is None:
                return "unknown"
            if not vis.face_ok:
                return "face_other"
        return None

    def _purity(self, vis: _Vis) -> tuple[bool, bool, bool]:
        r = self._cfg.rule
        one = vis.known and vis.one == vis.n
        lips = vis.known and vis.lip_coverage >= r.enrol_lip_coverage and vis.lip_ratio >= r.enrol_lip_ratio
        return one, lips, vis.face_ok is True

    def _enrol_live(self, window: VoiceWindow, emb: np.ndarray, now: int, vis: _Vis, guard: str | None) -> None:
        if self.voice_status != "collecting":
            return
        if self._guard_wanted and guard is not None:
            self.enrol_rejected[guard] += 1
        if not self._guarded:
            # today's 45 s enrolment (``off`` and ``log``); in ``log`` the verdicts above sit beside it
            if self.enrol_started_t is None:
                self.enrol_started_t = window.end_ms
            self._enrol_seen.append((emb, self._purity(vis)))
            self._enrol_voice(window, emb, now)
            if self.voice_status == "done":
                seen, self._enrol_seen = self._enrol_seen, []
                self._after_lock("unguarded", [e for e, _ in seen], [f for _, f in seen], window.end_ms)
            return
        if self._voice_anchor is None:
            self._voice_anchor = window.start_ms
        if guard is not None:
            return
        if self._first_admit_t is None:
            self._first_admit_t = window.end_ms
            self.enrol_started_t = window.end_ms
        self._admitted.append((emb, self._purity(vis)))
        self._admit_net_ms += 3000 if len(self._admitted) == 1 else 1500
        self._try_lock(now)

    def _try_lock(self, now: int) -> None:
        """W-V2: the fast lock (``enrol_lock_s`` net, ``enrol_min_windows``) or, ``enrol_late_s``
        after the first admitted window, the minimum lock (``enrol_min_s`` net, 5 windows); both
        trim below median - ``enrol_trim`` and need 5 windows left. The split is logged only."""
        if not self._guarded or not self._collecting() or not self._admitted:
            return
        r = self._cfg.rule
        n, net = len(self._admitted), self._admit_net_ms
        if net >= r.enrol_lock_s * 1000 and n >= r.enrol_min_windows:
            mode = "fast"
        elif (
            self._first_admit_t is not None
            and now - self._first_admit_t >= r.enrol_late_s * 1000
            and net >= r.enrol_min_s * 1000
            and n >= ENROL_LOCK_MIN_KEEP
        ):
            mode = "min"
        else:
            return
        embs = [e for e, _ in self._admitted]
        centroid = _unit(np.mean(np.stack(embs), axis=0))
        sims = [cosine(e, centroid) for e in embs]
        med = statistics.median(sims)
        keep = [e for e, s in zip(embs, sims, strict=True) if s >= med - float(r.enrol_trim)]
        if len(keep) < ENROL_LOCK_MIN_KEEP:
            return
        centroid = _unit(np.mean(np.stack(keep), axis=0))
        sims = [cosine(e, centroid) for e in keep]
        self._centroid = centroid.astype(np.float32)
        self.enrol_windows = len(keep)
        self.enrol_sim_med = statistics.median(sims)
        self.enrol_sim_p10 = float(np.percentile(np.array(sims), 10))
        self.voice_status = "done"
        self.voice_tl.enrolled = True
        flags = [f for _, f in self._admitted]
        self._admitted = []
        self._after_lock(mode, embs, flags, now)

    def _after_lock(self, mode: str, embs: list[np.ndarray], flags: list[tuple[bool, bool, bool]], t_ms: int) -> None:
        assert self._centroid is not None
        self._templates = [self._centroid]
        self.enrol_mode = mode
        self.enrol_done_t = t_ms
        self.enrol_admitted_n = len(embs)
        self.enrol_trimmed = max(0, len(embs) - self.enrol_windows)
        if flags:
            self.enrol_purity = tuple(round(sum(1 for f in flags if f[i]) / len(flags), 2) for i in range(3))  # type: ignore[assignment]
        self.enrol_split = _split2(embs)

    def _reset_live_enrolment(self) -> None:
        self._templates = []
        self._admitted = []
        self._admit_net_ms = 0
        self._first_admit_t = None
        self._enrol_seen = []
        self._adapt_buf = []
        self._adapt_last_end = -1
        self._last_check_frame = None
        self.enrol_mode = None
        self.enrol_trimmed = self.enrol_admitted_n = 0
        self.enrol_purity = self.enrol_split = None
        self.enrol_started_t = self.enrol_done_t = None
        self.enrol_rejected = dict.fromkeys(ENROL_REJECT_WORDS, 0)

    def _match(self, emb: np.ndarray) -> float:
        if self._templates:
            return max(cosine(emb, t) for t in self._templates)
        assert self._centroid is not None
        return cosine(emb, self._centroid)

    def _net_ms(self, window: VoiceWindow) -> int:
        """Net speech a check adds: its voiced frames after the previous check's last one."""
        frames = window.frame_times
        last = self._last_check_frame
        new = len(frames) if last is None else sum(1 for t in frames if t > last)
        self._last_check_frame = frames[-1] if frames else last
        return min(3000, new * FRAME_MS)

    def _bucket(self, kind: str, t_ms: int, sim: float, ok: bool) -> None:
        if self.origin_ms is None:
            return
        idx = max(0, (t_ms - self.origin_ms) // TIMELINE_BUCKET_MS)
        buckets = self._buckets[kind]
        buckets.setdefault(int(idx), []).append((sim, ok))
        while len(buckets) > TIMELINE_BUCKETS:
            del buckets[min(buckets)]

    def _check_live(self, pid: int, window: VoiceWindow, emb: np.ndarray, vis: _Vis, guard: str | None) -> list[IdentityOut]:
        sim = self._match(emb)
        ok = sim >= self._voice_sim
        self.voice_tl.add(Check(window.end_ms, sim, ok, pid, window.end_ms - window.start_ms))
        self.voice_checks += 1
        self.voice_checks_ok += int(ok)
        self._vsims.append(sim)
        self._bucket("voice", window.end_ms, sim, ok)
        net = self._net_ms(window)
        rule = self.voice_rule
        events: list[RuleEvent] = []
        if isinstance(rule, LiveVoiceRule):
            check = _VCheck(window.start_ms, window.end_ms, net, sim, vis, guard, emb if self._guarded else None)
            events = self._live_voice_step(rule, check)
        elif rule is not None:
            events = rule.on_check(window.start_ms, window.end_ms, sim, pid, self._voice_extra())
        return self._fuse_events(events, "voice", window.end_ms)

    def _live_voice_step(self, rule: LiveVoiceRule, c: _VCheck) -> list[RuleEvent]:
        """W-V3 for one check: the episode's close, the fast corroborated path, or a low stretch
        that opens (corroborated), drifts (one matched face with moving lips) or stays unclear."""
        r = self._cfg.rule
        rule.checks.append(c)
        extra = {**self._voice_extra(), "live": 1}
        if rule.open is not None:
            return self._while_open_live(rule, c, extra)
        if self.face_rule is not None and self.face_rule.bad_now:
            st = rule.fast_path(self.face_rule.bad_since)
            if st is not None:
                return [rule.start(st, "face_mismatch", True, extra)]
        st = rule.stretch()
        if st is None or rule.bad_share(st) < r.voice_bad_share:
            return []
        bad = [x for x in st if x.sim < rule.thr]
        corr = self._corroboration(bad)
        if corr is not None:
            return [rule.start(st, corr, False, extra)]
        # The stretch slides (it is not consumed): a stretch that straddles the candidate's own
        # answer and a second voice is judged again as the second voice goes on. Drift and unclear
        # are counted at most once per stretch that shares no check with the last one counted.
        if st[0].end_ms <= rule.judged_end:
            return []
        if self._honest(bad):
            rule.judged_end = st[-1].end_ms
            self.voice_drift += 1
            self._adapt(st)
        else:  # the video is unknown, or neither corroborated nor honest
            rule.judged_end = st[-1].end_ms
            self.voice_low_unclear += 1
        return []

    def _locked(self) -> np.ndarray | None:
        """The LOCKED (first) template: guarded enrolment's first template, else today's centroid
        (the live hub with the enrolment switch off or log)."""
        return self._templates[0] if self._templates else self._centroid

    def _locked_sim(self, c: _VCheck) -> float:
        """A check's similarity to the locked template. Without guarded enrolment the check keeps
        no embedding, and its ``sim`` is already against the only (locked) template."""
        locked = self._locked()
        if c.emb is None or locked is None:
            return float(c.sim)
        return cosine(c.emb, locked)

    def _adapt_floor(self) -> float:
        return float(self._cfg.rule.voice_sim) - ADAPT_FLOOR_BELOW_SIM

    def _while_open_live(self, rule: LiveVoiceRule, c: _VCheck, extra: dict[str, object]) -> list[RuleEvent]:
        """A1 review M6: besides the 80 % close, an open episode re-adapts from honest checks and
        ends after ``HONEST_CLOSE_NET_MS`` of honest-only speech in a row (a lasting channel change
        after one corroborating moment). Any corroborating check restarts the run."""
        events = rule.while_open(c, extra)
        if events:
            self._honest_reset()
            return events
        if self._check_corroborates(c):
            self._honest_reset()
            return []
        if not self._check_honest(c):
            return []
        self._honest_run_ms += c.net_ms
        self._honest_sims.append(self._locked_sim(c))
        self._adapt([c], in_episode=True)
        if self._honest_run_ms < HONEST_CLOSE_NET_MS:
            return []
        median = statistics.median(self._honest_sims)
        self._honest_reset()
        if median < self._adapt_floor():
            return []  # moving lips over a voice that is not the candidate's: the episode stays
        return rule.end_honest(c, extra)

    def _honest_reset(self) -> None:
        self._honest_run_ms = 0
        self._honest_sims = []

    def _ext_over(self, c: _VCheck) -> bool:
        for spans in self._ext.values():
            for s, e in spans:
                assert s is not None
                if s <= c.end_ms and (e is None or e >= c.start_ms):
                    return True
        return False

    def _check_corroborates(self, c: _VCheck) -> bool:
        """One check shows what opens an episode: a face episode, no face or two faces in view, a
        live lip episode over it, or still lips during its speech."""
        r = self._cfg.rule
        if self._face_bad_now():
            return True
        if self._lips_over([c]):
            return True
        v = c.vis
        if not v.known:
            return False
        if v.none >= 0.5 * v.n or v.multi >= 0.3 * v.n:
            return True
        return v.voiced_ms > 0 and v.measured_ms > 0 and v.lip_coverage >= r.lip_min_coverage and v.lip_ratio <= r.lip_max_ratio

    def _check_honest(self, c: _VCheck) -> bool:
        """One check of the candidate on another channel: one matched face alone, lips moving with
        the speech and no episode of another rule over it (the voice floor is applied to the run's
        median, review M5)."""
        r = self._cfg.rule
        v = c.vis
        if self._locked() is None or not v.known or v.one != v.n or v.face_ok is not True:
            return False
        if self._face_bad_now():
            return False
        if self._ext_over(c):
            return False
        return v.lip_coverage >= r.lip_min_coverage and v.lip_ratio >= r.lip_clear_ratio

    def _bad_visual(self, bad: list[_VCheck]) -> tuple[list[TimedSample], int, int, int] | None:
        """(samples, voiced, measured, moving) over the MISMATCHING checks of a stretch only (so the
        candidate's own earlier speech never dilutes them), or None when their video is unknown."""
        settled = [c for c in bad if c.vis.settled]
        if not bad or len(settled) * 2 < len(bad):
            return None
        spans = [(c.start_ms, c.end_ms) for c in bad]
        samples = [x for x in self._visual if any(a <= x.t_ms <= b for a, b in spans)]
        if not samples:
            return None
        voiced = sum(c.vis.voiced_ms for c in settled)
        measured = sum(c.vis.measured_ms for c in settled)
        moving = sum(c.vis.moving_ms for c in settled)
        return samples, voiced, measured, moving

    def _corroboration(self, bad: list[_VCheck]) -> str | None:
        """W-V3 (a)-(d) over the stretch's mismatching checks: the first that holds, or None."""
        r = self._cfg.rule
        if self._face_bad_now():
            return "face_mismatch"
        seen = self._bad_visual(bad)
        if seen is not None:
            samples = seen[0]
            n = len(samples)
            if sum(1 for x in samples if x.faces_in_view == 0) >= 0.5 * n:
                return "face_missing"
            if sum(1 for x in samples if x.faces_in_view > 1) >= 0.3 * n:
                return "faces_multiple"
        if self._lips_over(bad):
            return "lips"
        if seen is not None:
            _, voiced, measured, moving = seen
            if voiced > 0 and measured > 0 and measured >= r.lip_min_coverage * voiced and moving / measured <= r.lip_max_ratio:
                return "lips"
        return None

    def _honest(self, bad: list[_VCheck]) -> bool:
        """The mismatching checks themselves show exactly one matched face with its lips moving with
        the speech (the headset-change shape). A stretch straddling two speakers never passes: the
        second voice's checks carry the visible face's still lips."""
        r = self._cfg.rule
        seen = self._bad_visual(bad)
        a, b = bad[0].start_ms, bad[-1].end_ms
        if seen is None or self.face_status != "done" or self.face_tl.episode_overlaps(a, b):
            return False
        samples, voiced, measured, moving = seen
        if sum(1 for x in samples if x.faces_in_view == 1) < 0.9 * len(samples):
            return False
        if voiced <= 0 or measured < r.lip_min_coverage * voiced or measured <= 0 or moving / measured < r.lip_clear_ratio:
            return False
        checks = self.face_tl.between(a - GUARD_FACE_NEAR_MS, b + GUARD_FACE_NEAR_MS, self.candidate_id)
        return bool(checks) and sum(1 for c in checks if c.ok) * 2 >= len(checks)

    def _adapt(self, st: list[_VCheck], in_episode: bool = False) -> None:
        """W-V4: guarded windows of drift stretches become one extra template per ``adapt_net_s``;
        at most ``adapt_max`` per call, never while a face or other rule's episode is open (the
        voice episode itself only for honest checks, review M6). Only windows at least the floor
        similar to the LOCKED template count (review M5): another person's voice never does."""
        r = self._cfg.rule
        if not self._guarded or self.voice_adapted >= r.adapt_max or not self._templates:
            return
        blocked = (
            self._any_open()
            if not in_episode
            else (
                self._face_bad_now()
                or any(e is None for spans in self._ext.values() for _, e in spans)
            )
        )
        if blocked:
            self._adapt_buf = []
            return
        for c in st:
            if c.guard is None and c.emb is not None and c.end_ms > self._adapt_last_end:
                self._adapt_buf.append(c)
                self._adapt_last_end = c.end_ms
        if sum(c.net_ms for c in self._adapt_buf) < r.adapt_net_s * 1000:
            return
        embs = [c.emb for c in self._adapt_buf if c.emb is not None]
        if statistics.median(cosine(e, self._templates[0]) for e in embs) < self._adapt_floor():
            self._adapt_buf = []  # review M5: the buffer as a whole is not the locked speaker's voice
            return
        centre = _unit(np.mean(np.stack(embs), axis=0))
        sims = [cosine(e, centre) for e in embs]
        med = statistics.median(sims)
        keep = [e for e, s in zip(embs, sims, strict=True) if s >= med - float(r.enrol_trim)] or embs
        self._templates.append(_unit(np.mean(np.stack(keep), axis=0)).astype(np.float32))
        self.voice_adapted += 1
        self._adapt_buf = []

    # ── A1: the identity words (closed words for the presence post) ─────

    def face_word(self) -> str:
        if self.face_rule is not None and self.face_rule.open is not None:
            return "mismatch" if self.face_rule.bad_now else "unknown"
        if self.face_status != "done" or self._video_t is None:
            return "unknown"
        for ts in reversed(self._visual):
            if ts.t_ms < self._video_t - GUARD_FACE_NEAR_MS:
                break
            f = ts.sample.primary
            if ts.faces_in_view == 1 and f is not None and self._face_gates(f):
                return "ok"
        return "unknown"

    def voice_word(self, now: int) -> str:
        """SECTION 0.1: 30 s without candidate speech reads ``unknown`` even while a voice episode is
        open (the episode itself stays open: silence never closes it)."""
        silent = self._last_voiced_t is None or now - self._last_voiced_t >= VOICE_UNKNOWN_SILENCE_MS
        if self.voice_rule is not None and self.voice_rule.open is not None:
            return "unknown" if silent else "mismatch"
        if self.voice_status == "collecting":
            return "enrolling"
        if self.voice_status != "done" or silent:
            return "unknown"
        return "ok"

    def tmpl_word(self, now: int) -> str:
        if not self._guarded:
            return "off"
        if self.voice_status == "done":
            return "locked"
        if self.voice_status != "collecting":
            return "late"
        if self._first_admit_t is not None and now - self._first_admit_t >= self._cfg.rule.enrol_late_s * 1000:
            return "late"
        return "collecting"

    def voice_evidence(self) -> int:
        rule = self.voice_rule
        return rule.evidence if isinstance(rule, LiveVoiceRule) and rule.open is not None else 0

    # ── A1: numbers for health (``identity_stats``) and the summary line ─

    def _offset_s(self, t_ms: int | None) -> int | None:
        if t_ms is None or self.origin_ms is None:
            return None
        return max(0, int((t_ms - self.origin_ms) // 1000))

    def _timeline(self, kind: str) -> list[list[float | None]]:
        """At most 40 buckets of 30 s from the first media time: ``[n, ok, min, med]`` (min and med
        None in an empty bucket), the latest 40 when the call is longer."""
        buckets = self._buckets[kind]
        if not buckets:
            return []
        last = max(buckets)
        first = max(min(buckets), last - TIMELINE_BUCKETS + 1)
        rows: list[list[float | None]] = []
        for i in range(first, last + 1):
            got = buckets.get(i, [])
            if not got:
                rows.append([0, 0, None, None])
                continue
            sims = [sim for sim, _ in got]
            rows.append([len(sims), sum(1 for _, ok in got if ok), round(min(sims), 2), round(statistics.median(sims), 2)])
        return rows

    @staticmethod
    def _episode_s(tl: Timeline, now: int) -> float:
        total = 0
        for s, e in tl.episodes:
            assert s is not None
            total += max(0, (e if e is not None else now) - s)
        return round(total / 1000, 1)

    def stats(self, now: int) -> dict[str, object]:
        """W-N1: closed words and rounded numbers only (no embedding, crop or per-window value)."""
        out: dict[str, object] = {
            "enrol_windows": self.enrol_windows,
            "enrol_trimmed": self.enrol_trimmed,
            "enrol_admitted_n": self.enrol_admitted_n,
            "enrol_net_s": round((self._admit_net_ms if self._guarded else self._enrol_net_ms) / 1000, 1),
            "voice_windows": self.voice_windows,
            "voice_checks": self.voice_checks,
            "voice_checks_ok": self.voice_checks_ok,
            "echo_overlap_dropped": self.echo_overlap_dropped,
            "echo_bank_dropped": self.echo_bank_dropped,
            "voice_span_dropped": self.voice_span_dropped,
            "voice_drift": self.voice_drift,
            "voice_adapted": self.voice_adapted,
            "voice_low_unclear": self.voice_low_unclear,
            "ep_face_n": self.face_eps,
            "ep_face_s": self._episode_s(self.face_tl, now),
            "ep_voice_n": self.voice_eps,
            "ep_voice_s": self._episode_s(self.voice_tl, now),
        }
        if self.engine_word in STATS_ENGINE_WORDS:
            out["voice_engine"] = self.engine_word
        for word in ENROL_REJECT_WORDS:
            out[f"enrol_rejected_{word}"] = self.enrol_rejected[word]
        started, done = self._offset_s(self.enrol_started_t), self._offset_s(self.enrol_done_t)
        if started is not None:
            out["voice_enrol_started_at"] = started
        if done is not None:
            out["voice_enrol_done_at"] = done
        mode = self.enrol_mode or ("unguarded" if not self._guarded else ("late" if self.tmpl_word(now) == "late" else None))
        if mode in STATS_ENROL_MODES:
            out["enrol_mode"] = mode
        if self.voice_status == "done":
            out["enrol_sim_med"] = round(float(self.enrol_sim_med), 2)
            out["enrol_sim_p10"] = round(float(self.enrol_sim_p10), 2)
        if self.enrol_purity is not None:
            out["enrol_purity_one_face"], out["enrol_purity_lips"], out["enrol_purity_face_ok"] = self.enrol_purity
        if self.enrol_split is not None:
            out["enrol_split_minor_share"], out["enrol_split_cos"] = self.enrol_split
        if self._vsims:
            for q in (10, 50, 90):
                out[f"voice_check_sim_p{q}"] = _pct(self._vsims, q)
        if self._fsims:
            for q in (10, 50, 90):
                out[f"face_check_sim_p{q}"] = _pct(self._fsims, q)
        for kind in ("voice", "face"):
            rows = self._timeline(kind)
            if rows:
                out[f"timeline_{kind}"] = rows
        return out

    def voice_checks_in(self, a: int, b: int) -> dict[str, object]:
        """W-N1: the voice checks whose window ends in [a, b], as numbers for a flag's ``measured``."""
        checks = [c for c in self.voice_tl.between(a, b) if c.pid == self.candidate_id]
        if not checks:
            return {"vc_n": 0}
        sims = [c.sim for c in checks]
        return {
            "vc_n": len(checks),
            "vc_ok_ratio": round(sum(1 for c in checks if c.ok) / len(checks), 2),
            "vc_min": round(min(sims), 2),
            "vc_med": round(statistics.median(sims), 2),
            "vc_span_max_ms": max(c.span_ms for c in checks),
        }

    # ── after-check helpers ─────────────────────────────────────────────

    def checks(self, modality: str, pid: int | None, a: int, b: int) -> list[Check]:
        tl = self.voice_tl if modality == "voice" else self.face_tl
        return tl.between(a, b, pid)


def threshold_map(settings: Mapping[str, object]) -> dict[str, Mapping[str, float] | None]:
    """Rule id -> thresholds for the enabled same-person rules (None when disabled).

    A vision AI never judges identity (design 12.6): an engine of ``vlm`` or ``pb_vlm_confirm`` on
    these rules runs the purpose-built engine (the pipeline counts the fallback)."""
    out: dict[str, Mapping[str, float] | None] = {}
    for rule_id in ("voice_mismatch", "face_mismatch", "identity_after_rejoin"):
        s = settings.get(rule_id)
        enabled = s is not None and getattr(s, "enabled", False)
        out[rule_id] = dict(s.thresholds) if enabled else None  # type: ignore[union-attr]
    return out
