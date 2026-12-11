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

import statistics
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal

import numpy as np

from .media import DecodedFrame
from .observations import Face, FaceSample, is_present
from .rules import IdFactory, RuleEvent, _RuleBase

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


class Timeline:
    """Check results of one modality and its mismatch episodes, for fusion and after-checks."""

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
    """``bad`` consecutive checks below ``sim`` (best match over the gallery) start; a match ends."""

    rule_id = "face_mismatch"

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._run: list[tuple[int, float, float]] = []  # (t, sim, face_px)
        self._sims: list[float] = []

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
                return [self._start(start, measured)]
            return []
        self._sims.append(sim)
        if sim >= thr:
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
    ) -> None:
        """``rules`` maps the three rule ids to their thresholds, or None when the rule is off.

        ``face_slot_ms`` is the face-check period (10 s live, 5 s after the call);
        ``face_enrol_slot_ms`` the period while the gallery is being enrolled (default: the same)."""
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
        cand = lambda: "candidate"  # noqa: E731
        prov = lambda: "provisional"  # noqa: E731
        self.voice_rule = VoiceMismatchRule(vt, None, cand, ids) if vt is not None and voice_embedder is not None else None
        self.face_rule = (
            FaceMismatchRule(ft, None, cand, ids) if ft is not None and face_embedder is not None and face_cropper and video else None
        )
        self.rejoin_rule = RejoinRule(rt, None, prov, ids) if rt is not None else None
        self._vt, self._ft = vt, ft
        self._voice_sim = float(vt["sim"]) if vt is not None else 0.30
        self._face_sim = float(ft["sim"]) if ft is not None else 0.30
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
        self._bot_bank.append(self._embed_voice(window.samples))

    def on_audio_frame(self, pid: int, role: str | None, t_ms: int, frame: np.ndarray, voiced: bool) -> None:
        if self._voice is None or role not in ("candidate", "provisional"):
            return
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

    def _embed_voice(self, samples: np.ndarray) -> np.ndarray:
        import time

        t0 = time.perf_counter()
        emb = np.asarray(self._voice.embed(samples), dtype=np.float32)  # type: ignore[union-attr]
        self.busy_ms += int((time.perf_counter() - t0) * 1000)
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

    def _process_window(self, pid: int, window: VoiceWindow, now: int) -> list[IdentityOut]:
        if self._interviewer.overlap(window.frame_times) >= ECHO_OVERLAP:
            self.echo_overlap_dropped += 1
            return []
        emb = self._embed_voice(window.samples)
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

        t0 = time.perf_counter()
        emb = np.asarray(self._face.embed(crop), dtype=np.float32)  # type: ignore[union-attr]
        self.busy_ms += int((time.perf_counter() - t0) * 1000)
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
            if self.face_rule is not None:
                extra = {"gallery_n": len(self._gallery), "enrol": "restarted" if self.restarted else "done"}
                out += self._fuse_events(self.face_rule.on_check(t_ms, sim, face_px, pid, extra), "face", t_ms)
            return out
        case = self._cases.get(pid)
        if case is not None and self.face_status == "done":
            sim = max(cosine(emb, g) for g in self._gallery)
            self.face_tl.add(Check(t_ms, sim, sim >= self._face_sim, pid))
            if not case.decided and t_ms - case.arrived_ms <= self._face_wait_ms:
                case.face_sims.append(sim)
                case.face_px.append(face_px)
        return out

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
                mine.open_episode(ep.started_ms)
                ep.measured.update(fuse(other, ep.started_ms, max(t_now, ep.started_ms)))
            elif ev.kind == "end":
                assert ep.ended_ms is not None
                mine.close_episode(ep.ended_ms)
                ep.measured.update(fuse(other, ep.started_ms, ep.ended_ms))
        return list(events)

    # ── ticks ───────────────────────────────────────────────────────────

    def tick(self, now: int) -> list[IdentityOut]:
        out: list[IdentityOut] = []
        while self._pending and now - self._pending[0][1].end_ms >= WINDOW_SETTLE_MS:
            pid, window = self._pending.popleft()
            out += self._process_window(pid, window, now)
        if self._voice_anchor is not None and self.voice_status == "collecting" and now - self._voice_anchor >= ENROL_DEADLINE_MS:
            self.voice_status = "insufficient"
            self._enrol = []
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
        cand = lambda: "candidate"  # noqa: E731
        if self.voice_rule is not None and self._vt is not None:
            self.voice_rule = VoiceMismatchRule(self._vt, None, cand, self._ids)
        if self.face_rule is not None and self._ft is not None:
            self.face_rule = FaceMismatchRule(self._ft, None, cand, self._ids)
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

    def has_templates(self) -> bool:
        return bool(self._centroid is not None or self._enrol or self._gallery or self._bot_bank)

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
