"""``talk``: when Lexy speaks about the face, as a pure state machine (no clock, no I/O).

Built on the REAL ``FaceAbsentRule`` (``r1_watch.rules``) at ``fps`` samples a second with
``absent_s`` 1.4, with the challenge's M-E hysteresis on top:

- an episode STARTS when the rule starts;
- it ENDS (the watcher's end) only when the rule has ended AND 5 of the last 6 samples have a face
  (the rule's own end is 4 of 5, so this is the stricter of the two);
- she ACKNOWLEDGES only after the face has been back for 1.0 s without a gap;
- a face lost again within 3 s of the end CONTINUES the same episode: no new first line, and the
  repeat timer continues from her previous line.

Her lines (design-v2 B, the brief's point 6):

- the first line when the rule fires; then a DIFFERENT line every ``repeat_s`` from the END of her
  previous line while the face stays away;
- a line that comes due after the face is already back is said in the past tense and closes the
  episode (no acknowledgement then);
- on the face's return: one acknowledgement, then the caller's re-entry (repeat her question, or
  "you were saying ..., please go on");
- cutting in: while SHE is talking a due line waits up to ``cut_wait_ms`` for her to stop, then
  cuts her (``cut_lexy``); while HE is talking it waits up to ``cut_wait_ms`` for a pause, then is
  said over him (``over_candidate``). Face lines cannot be interrupted by his voice;
- a question he asks during the episode gets a short true answer that repeats the request
  (``answer_slot`` / ``say_answer``); nothing else he says is answered;
- video stalled during an episode: repeats pause; after ``stalled_line_ms`` she says once that his
  video has stopped reaching her; after ``stalled_close_ms`` the episode closes ("Let's carry on.").

Times are milliseconds on one clock.
"""

from __future__ import annotations

import itertools
from collections import deque
from dataclasses import dataclass, field
from typing import Any

from r1_watch.observations import Face, FaceSample, sort_faces
from r1_watch.rules import FaceAbsentRule, TimedSample

from .presence import presence_state, present_count
from .talk_llm import LinePool

CLOSE_LINE = "Let's carry on."


@dataclass(frozen=True)
class TalkFaceConfig:
    absent_s: float = 1.4
    fps: float = 5.0
    coverage: float = 0.75
    ratio: float = 1.0
    repeat_s: float = 10.0
    end_window: int = 6
    end_hits: int = 5
    ack_hold_ms: int = 1_000
    merge_ms: int = 3_000
    cut_wait_ms: int = 1_000
    stalled_line_ms: int = 10_000
    stalled_close_ms: int = 20_000

    @property
    def interval_ms(self) -> int:
        return max(20, int(round(1000 / self.fps)))

    @property
    def repeat_ms(self) -> int:
        return int(self.repeat_s * 1000)

    def thresholds(self) -> dict[str, float]:
        return {"absent_s": self.absent_s, "absent_ratio": self.ratio, "min_frame_coverage": self.coverage}


@dataclass
class Say:
    """A line for her to say now."""

    kind: str  # first | repeat | past | ack | stalled | close | answer
    text: str
    source: str  # generated | fixed | model | rule
    episode: int
    t_ms: int
    cut_lexy: bool = False
    over_candidate: bool = False
    waited_ms: int = 0
    reentry: bool = False  # the caller adds the re-entry after this line

    def as_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "text": self.text,
            "source": self.source,
            "episode": self.episode,
            "t_ms": self.t_ms,
            "cut_lexy": self.cut_lexy,
            "over_candidate": self.over_candidate,
            "waited_ms": self.waited_ms,
            "reentry": self.reentry,
        }


@dataclass
class TalkEpisode:
    n: int
    left_ms: int  # the rule's episode start: the first face-less sample
    trigger_ms: int
    state: str = "absent"  # absent | back | closed
    pending: str | None = "first"  # the kind of line that is due next
    due_ms: int | None = None
    wait_since: int | None = None
    in_flight: bool = False
    answer_pending: bool = False
    queued_answer: str | None = None  # an answer that waits for her current line to end
    lines: list[dict[str, Any]] = field(default_factory=list)
    used: set[str] = field(default_factory=set)
    last_line_end_ms: int | None = None
    back_ms: int | None = None
    end_ms: int | None = None
    ack_ms: int | None = None
    merges: int = 0
    mid_answer: bool = False
    lexy_cut: bool = False
    stalled_since: int | None = None
    stalled_said: bool = False
    first_voice_ms: int | None = None  # set by the caller when the first line starts playing
    ack_voice_ms: int | None = None
    false_mark: bool = False

    @property
    def leave_to_voice_ms(self) -> int | None:
        return None if self.first_voice_ms is None else self.first_voice_ms - self.left_ms

    @property
    def back_to_ack_ms(self) -> int | None:
        return None if self.ack_voice_ms is None or self.back_ms is None else self.ack_voice_ms - self.back_ms

    def as_dict(self) -> dict[str, Any]:
        return {
            "n": self.n,
            "left_ms": self.left_ms,
            "trigger_ms": self.trigger_ms,
            "back_ms": self.back_ms,
            "end_ms": self.end_ms,
            "lines": self.lines,
            "merges": self.merges,
            "mid_answer": self.mid_answer,
            "lexy_cut": self.lexy_cut,
            "leave_to_voice_ms": self.leave_to_voice_ms,
            "back_to_ack_ms": self.back_to_ack_ms,
            "false_mark": self.false_mark,
        }


class FaceTalk:
    def __init__(self, cfg: TalkFaceConfig, pool: LinePool) -> None:
        self.cfg = cfg
        self.pool = pool
        counter = itertools.count(1)
        self.rule = FaceAbsentRule(
            cfg.thresholds(), None, lambda: "candidate", lambda: f"talk-{next(counter)}", interval_ms=cfg.interval_ms
        )
        self.recent: deque[tuple[int, bool]] = deque(maxlen=cfg.end_window)  # (t, a face in the sample)
        self.episodes: list[TalkEpisode] = []
        self.current: TalkEpisode | None = None
        self.rule_open = False
        self.present_since: int | None = None
        self.last_faces = 0
        self._next_rule_t: int | None = None
        self.manual_misses: list[int] = []

    # ── inputs ──────────────────────────────────────────────────────────────

    def rule_due(self, t_ms: int) -> bool:
        """True when a rule sample is due (a fixed grid of ``interval_ms``)."""
        if self._next_rule_t is None or t_ms >= self._next_rule_t:
            nxt = (self._next_rule_t or t_ms) + self.cfg.interval_ms
            self._next_rule_t = nxt if nxt > t_ms else t_ms + self.cfg.interval_ms
            return True
        return False

    @property
    def active(self) -> bool:
        """An episode is open with the face still away: his speech is held, not answered."""
        return self.current is not None and self.current.state == "absent"

    def presence(self) -> str:
        """``absent`` while an episode is open with the face away, ``present`` only with a face in
        the newest sample, else ``unknown`` (``presence.presence_state``)."""
        return presence_state(self.active, self.last_faces)

    def on_sample(self, t_ms: int, faces: list[Face] | tuple[Face, ...], src_w: int = 640, src_h: int = 360) -> None:
        sample = FaceSample(t_ms, sort_faces(list(faces)), True, src_w, src_h)
        n = present_count(sample.faces)
        self.last_faces = n
        has = n > 0
        if has:
            if self.present_since is None:
                self.present_since = t_ms
        else:
            self.present_since = None
        self.recent.append((t_ms, has))
        for ev in self.rule.on_sample(TimedSample(sample, n)):
            if ev.kind == "start":
                self._on_rule_start(ev.episode.started_ms, t_ms)
            elif ev.kind == "end":
                self.rule_open = False
        ep = self.current
        if (
            ep is not None
            and ep.state == "absent"
            and not self.rule_open
            and len(self.recent) == self.cfg.end_window
            and sum(1 for _t, h in self.recent if h) >= self.cfg.end_hits
        ):
            ep.state = "back"
            ep.end_ms = t_ms
            # the first face of the stretch that ended it (a one-sample gap does not restart it)
            ep.back_ms = next(t for t, h in self.recent if h)
            ep.wait_since = None
            ep.answer_pending = False
            ep.stalled_since = None
            spoken = bool(ep.lines) or ep.in_flight
            ep.pending = "ack" if spoken else "past"
            ep.due_ms = None

    def _on_rule_start(self, started_ms: int, t_ms: int) -> None:
        self.rule_open = True
        if self.current is not None and self.current.state == "absent":
            return  # the rule ended (4 of 5) and restarted inside one open episode
        last = self.episodes[-1] if self.episodes else None
        closed_by_stall = last is not None and bool(last.lines) and last.lines[-1]["kind"] == "close"
        if last is not None and last.end_ms is not None and started_ms < last.end_ms:
            # the rule counts the face-less samples from before a stall; this episode starts now
            started_ms = last.end_ms if closed_by_stall else started_ms
        if (
            last is not None
            and last.end_ms is not None
            and not closed_by_stall  # after the stall closed it, the video came back: a new episode
            and started_ms - last.end_ms <= self.cfg.merge_ms
        ):
            # lost again within 3 s of the end: the same episode goes on
            last.state = "absent"
            last.merges += 1
            last.wait_since = None
            last.back_ms = None
            last.end_ms = None
            self.current = last
            if last.lines or last.in_flight:
                last.pending = "repeat"
                if last.lines and last.lines[-1]["kind"] in ("ack", "past"):
                    # it closed with her thank-you (or the past-tense line): he is gone again, say so now
                    last.due_ms = t_ms
                else:
                    base = last.last_line_end_ms if last.last_line_end_ms is not None else t_ms
                    last.due_ms = max(t_ms, base + self.cfg.repeat_ms)
            else:
                last.pending, last.due_ms = "first", t_ms
            return
        ep = TalkEpisode(n=len(self.episodes) + 1, left_ms=started_ms, trigger_ms=t_ms, due_ms=t_ms)
        self.episodes.append(ep)
        self.current = ep

    # ── her lines ───────────────────────────────────────────────────────────

    def tick(self, t_ms: int, lexy_speaking: bool, candidate_speaking: bool, video_ok: bool = True) -> list[Say]:
        if not video_ok and self.rule_open:
            # as production does: a stalled camera ends the rule's episode, so when the video comes
            # back with the face still away the rule starts again and she speaks again
            for ev in self.rule.on_tick(t_ms, camera_on=False):
                if ev.kind == "end":
                    self.rule_open = False
        ep = self.current
        if ep is None or ep.in_flight:
            return []
        kind: str | None = None
        if ep.state == "absent":
            if not video_ok:
                ep.stalled_since = ep.stalled_since if ep.stalled_since is not None else t_ms
                stalled_for = t_ms - ep.stalled_since
                if stalled_for >= self.cfg.stalled_close_ms:
                    kind = "close"
                elif stalled_for >= self.cfg.stalled_line_ms and not ep.stalled_said:
                    kind = "stalled"
                else:
                    return []  # repeats pause: she cannot know the face is still away
            else:
                ep.stalled_since = None
                if ep.queued_answer is not None:
                    text, ep.queued_answer = ep.queued_answer, None
                    if text:
                        return [self._answer(ep, t_ms, text)]
                if ep.answer_pending or ep.due_ms is None or t_ms < ep.due_ms:
                    return []
                kind = ep.pending or "repeat"
        elif ep.state == "back":
            if ep.pending == "past":
                kind = "past"
            elif ep.pending == "ack" and self.present_since is not None and t_ms - self.present_since >= self.cfg.ack_hold_ms:
                kind = "ack"
            else:
                return []
        else:
            return []
        if lexy_speaking or candidate_speaking:
            if ep.wait_since is None:
                ep.wait_since = t_ms
            if t_ms - ep.wait_since < self.cfg.cut_wait_ms:
                return []
        waited = 0 if ep.wait_since is None else t_ms - ep.wait_since
        ep.wait_since = None
        return [self._emit(ep, kind, t_ms, lexy_speaking, candidate_speaking, waited)]

    def _emit(self, ep: TalkEpisode, kind: str, t_ms: int, lexy: bool, cand: bool, waited: int) -> Say:
        if kind == "close":
            text, source = CLOSE_LINE, "rule"
        else:
            text, source = self.pool.take(kind, ep.used)
        ep.used.add(text)
        say = Say(kind, text, source, ep.n, t_ms, cut_lexy=lexy, over_candidate=cand, waited_ms=waited)
        ep.lexy_cut |= lexy
        ep.mid_answer |= cand
        if kind == "stalled":
            ep.stalled_said = True
        if kind in ("ack", "close", "past"):
            say.reentry = True
            ep.state = "closed"
            ep.pending = None
            self.current = None
            if kind == "ack":
                ep.ack_ms = t_ms
            if kind == "close":
                ep.end_ms = t_ms
        ep.in_flight = True
        ep.lines.append(say.as_dict())
        return say

    def answer_slot(self) -> bool:
        """He asked something during the episode: she will answer (the repeats wait for it)."""
        ep = self.current
        if ep is None or ep.state != "absent":
            return False
        ep.answer_pending = True
        return True

    def say_answer(self, t_ms: int, text: str | None) -> list[Say]:
        """Her short answer (or, without one in time, the next repeat); if a line is playing, the
        answer follows it (``tick``). The 10 s timer restarts after it."""
        ep = self.current
        if ep is None or ep.state != "absent":
            if ep is not None:
                ep.answer_pending = False
            return []
        ep.answer_pending = False
        if ep.in_flight:
            ep.queued_answer = text or ""
            return []
        if text:
            return [self._answer(ep, t_ms, text)]
        return [self._emit(ep, "repeat", t_ms, False, False, 0)]

    def _answer(self, ep: TalkEpisode, t_ms: int, text: str) -> Say:
        say = Say("answer", text, "model", ep.n, t_ms)
        ep.in_flight = True
        ep.lines.append(say.as_dict())
        return say

    def on_line_started(self, episode: int, kind: str, t_ms: int) -> None:
        ep = self.episodes[episode - 1]
        if ep.first_voice_ms is None and kind in ("first", "past"):
            ep.first_voice_ms = t_ms
        if kind == "ack" and ep.ack_voice_ms is None:
            ep.ack_voice_ms = t_ms

    def on_line_done(self, episode: int, t_ms: int) -> None:
        ep = self.episodes[episode - 1]
        ep.in_flight = False
        ep.last_line_end_ms = t_ms
        if ep.state == "absent":
            ep.pending = "repeat"
            # the line that just ended was her thank-you and he went away again meanwhile: no 10 s wait
            closing = bool(ep.lines) and ep.lines[-1]["kind"] in ("ack", "past")
            ep.due_ms = t_ms if closing else t_ms + self.cfg.repeat_ms

    def release_answer(self) -> None:
        """The answer to his question never came (an error or a stop): the repeats go on."""
        for ep in self.episodes:
            ep.answer_pending = False

    # ── marks and results ───────────────────────────────────────────────────

    def mark_false(self) -> int | None:
        for ep in reversed(self.episodes):
            if not ep.false_mark:
                ep.false_mark = True
                return ep.n
        return None

    def mark_miss(self, t_ms: int) -> None:
        self.manual_misses.append(t_ms)


class SecondPerson:
    """Two or more faces for ``hold_ms``, and the newest scene note (taken during the appearance)
    says other people are in view: she asks once per appearance. An appearance ends after the
    detector has counted fewer than two faces for ``clear_ms``."""

    def __init__(self, hold_ms: int = 2_000, clear_ms: int = 3_000) -> None:
        self.hold_ms = hold_ms
        self.clear_ms = clear_ms
        self.since: int | None = None
        self.below_since: int | None = None
        self.asked = False
        self.note_requested = False
        self.appearances = 0
        self.asks = 0

    def on_sample(self, t_ms: int, faces: int) -> bool:
        """True when a fresh scene note should be taken now (the 2 s hold was just met)."""
        if faces >= 2:
            self.below_since = None
            if self.since is None:
                self.since = t_ms
                self.appearances += 1
            if not self.note_requested and t_ms - self.since >= self.hold_ms:
                self.note_requested = True
                return True
            return False
        if self.since is not None:
            self.below_since = self.below_since if self.below_since is not None else t_ms
            if t_ms - self.below_since >= self.clear_ms:
                self.since = self.below_since = None
                self.asked = self.note_requested = False
        return False

    def should_ask(self, t_ms: int, note: dict[str, Any] | None, note_t_ms: int | None) -> bool:
        if self.asked or self.since is None or self.below_since is not None or t_ms - self.since < self.hold_ms:
            return False
        if note is None or note_t_ms is None or note_t_ms < self.since:
            return False
        return note.get("other_people") == "yes"

    def mark_asked(self) -> None:
        self.asked = True
        self.asks += 1
