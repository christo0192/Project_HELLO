"""The face-missing check as production runs it, driven by a camera instead of a Meet call.

Pure: no camera, no clock, no I/O. ``PresenceLab`` takes two streams of face counts:

- ``on_truth(t_ms, faces)``: the analyser on EVERY camera frame (raw picture). This is the
  ground truth for "the first frame with no face" and "the first frame with the face back".
- ``on_rule_sample(t_ms, faces)``: the analyser on the picture the rule sees (meet-like or raw),
  at ``fps`` samples a second, fed to the REAL ``FaceAbsentRule`` from ``r1_watch.rules``.

and ``tick(t_ms)`` for the timed parts: her first line is said at the trigger plus ``legs_ms`` plus
100 ms (the estimated delay to her voice in production: the data packet's path, then a prepared
clip), in the past tense when the ground truth already has the face back by then; then a repeat
every ``repeat_s`` after the previous line while the rule stays open. Each call returns
``Action``s for the caller to print, beep and log.

Times are milliseconds on one clock (the lab's monotonic clock).
"""

from __future__ import annotations

import itertools
from dataclasses import dataclass, field
from typing import Any

from r1_watch.observations import Face, FaceSample, is_present, sort_faces
from r1_watch.rules import FaceAbsentRule, TimedSample

from .common import fmt_s, median, pct

CLIP_MS = 100  # a prepared clip starts about 100 ms after it is asked for (design-v2 C, step e)
TARGET_VOICE_MS = 2_500  # owner target: median from leaving to her voice at most 2.5 s
FLICKER_MS = 3_000
#: the ground truth ends an absent stretch only after this many face frames in a row, so one false
#: face on a single raw frame (a poster, a detector glitch) does not move the "left" time
TRUTH_DEBOUNCE_FRAMES = 3


def presence_state(rule_open: bool, faces: int) -> str:
    """The camera fact for answers: ``absent`` while the rule is open, ``present`` only with a face
    in the newest sample, else ``unknown`` (no face yet, but the rule has not decided)."""
    if rule_open:
        return "absent"
    return "present" if faces > 0 else "unknown"


PRESENT_LINES = (
    "I can't see you on camera right now. Could you move back into view?",
    "I've lost you on camera. Could you come back into the frame?",
    "Your face isn't in view at the moment. Could you move back in front of the camera?",
    "I still can't see you. Please move back into view when you can.",
)
PAST_LINES = (
    "You were out of view for a moment there. Thanks for coming back.",
    "I lost you on camera for a second. All good now.",
)
BACK_LINE = "There you are, thanks."


@dataclass(frozen=True)
class LabConfig:
    absent_s: float = 1.4
    fps: float = 5.0
    coverage: float = 0.75
    ratio: float = 1.0
    repeat_s: float = 10.0
    legs_ms: int = 400

    @property
    def interval_ms(self) -> int:
        return max(20, int(round(1000 / self.fps)))

    @property
    def voice_extra_ms(self) -> int:
        return self.legs_ms + CLIP_MS

    def thresholds(self) -> dict[str, float]:
        return {"absent_s": self.absent_s, "absent_ratio": self.ratio, "min_frame_coverage": self.coverage}

    @property
    def miss_ms(self) -> int:
        """A ground-truth absence this long with no trigger counts as a possible miss."""
        return int(self.absent_s * 1000) + 2 * self.interval_ms + 200


@dataclass
class LabEpisode:
    n: int
    gt_leave_ms: int | None
    rule_start_ms: int
    trigger_ms: int
    first_line_due_ms: int
    lines: list[dict[str, Any]] = field(default_factory=list)
    next_repeat_ms: int | None = None
    gt_back_ms: int | None = None
    end_fire_ms: int | None = None
    rule_end_ms: int | None = None
    ended_by: str | None = None
    false_mark: bool = False
    #: the raw picture never had a face before this episode: nobody left, so nothing is measured
    no_face_yet: bool = False

    @property
    def truth_saw_face(self) -> bool:
        """The raw-picture analyser still had a face when the rule fired: a likely false trigger."""
        return self.gt_leave_ms is None and not self.no_face_yet

    @property
    def delay_ms(self) -> int | None:
        return None if self.gt_leave_ms is None else self.trigger_ms - self.gt_leave_ms

    def voice_ms(self, extra_ms: int) -> int | None:
        d = self.delay_ms
        return None if d is None else d + extra_ms

    @property
    def end_delay_ms(self) -> int | None:
        if self.end_fire_ms is None or self.gt_back_ms is None:
            return None
        return self.end_fire_ms - self.gt_back_ms

    def as_dict(self, extra_ms: int) -> dict[str, Any]:
        return {
            "n": self.n,
            "gt_leave_ms": self.gt_leave_ms,
            "rule_start_ms": self.rule_start_ms,
            "trigger_ms": self.trigger_ms,
            "delay_ms": self.delay_ms,
            "voice_est_ms": self.voice_ms(extra_ms),
            "lines": self.lines,
            "gt_back_ms": self.gt_back_ms,
            "end_fire_ms": self.end_fire_ms,
            "rule_end_ms": self.rule_end_ms,
            "end_delay_ms": self.end_delay_ms,
            "ended_by": self.ended_by,
            "truth_saw_face": self.truth_saw_face,
            "no_face_yet": self.no_face_yet,
            "false_mark": self.false_mark,
        }


@dataclass(frozen=True)
class Action:
    kind: str  # trigger | line | back | auto_miss | mark_false | mark_miss
    t_ms: int
    text: str = ""
    episode: int | None = None
    data: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {"kind": self.kind, "t_ms": self.t_ms, "text": self.text, "episode": self.episode, **self.data}


def present_count(faces: tuple[Face, ...] | list[Face]) -> int:
    return sum(1 for f in faces if is_present(f))


class PresenceLab:
    def __init__(self, cfg: LabConfig) -> None:
        self.cfg = cfg
        counter = itertools.count(1)
        self.rule = FaceAbsentRule(cfg.thresholds(), None, lambda: "candidate", lambda: f"lab-{next(counter)}", interval_ms=cfg.interval_ms)
        self.episodes: list[LabEpisode] = []
        self.open: LabEpisode | None = None
        self.truth_present: bool | None = None
        self.truth_absent_since: int | None = None
        self._seen_face = False
        self._stretch_covered = False
        self.auto_misses: list[dict[str, int]] = []
        self.manual_misses: list[int] = []
        self.false_marks = 0
        self._next_rule_t: int | None = None
        self._line_i = 0
        self._past_i = 0
        self.rule_samples = 0
        self.truth_frames = 0
        self._present_run = 0
        self._present_run_start: int | None = None

    # ── inputs ──────────────────────────────────────────────────────────────

    def rule_due(self, t_ms: int) -> bool:
        """True when a rule sample is due at this frame (a fixed grid of ``interval_ms``)."""
        if self._next_rule_t is None or t_ms >= self._next_rule_t:
            nxt = (self._next_rule_t or t_ms) + self.cfg.interval_ms
            self._next_rule_t = nxt if nxt > t_ms else t_ms + self.cfg.interval_ms
            return True
        return False

    def on_truth(self, t_ms: int, faces: int) -> list[Action]:
        self.truth_frames += 1
        actions: list[Action] = []
        present = faces > 0
        if present:
            self._seen_face = True
            if self.truth_absent_since is None:
                if self.open is not None and self.open.gt_back_ms is None:
                    self.open.gt_back_ms = t_ms
                self.truth_present = True
                return actions
            # inside an absent stretch: the face is back only after a few face frames in a row
            if self._present_run_start is None:
                self._present_run_start = t_ms
            self._present_run += 1
            if self._present_run >= TRUTH_DEBOUNCE_FRAMES:
                back = self._present_run_start
                actions += self._close_stretch(back)
                if self.open is not None and self.open.gt_back_ms is None:
                    self.open.gt_back_ms = back
                self._present_run, self._present_run_start = 0, None
                self.truth_present = True
            return actions
        self._present_run, self._present_run_start = 0, None
        if self.truth_absent_since is None:
            self.truth_absent_since = t_ms
            self._stretch_covered = self.open is not None
        if self.open is not None:
            self.open.gt_back_ms = None
        self.truth_present = False
        return actions

    @property
    def truth_face_now(self) -> bool:
        """The raw picture shows a face now (the debounce still running counts as a face)."""
        return bool(self.truth_present) or self._present_run > 0

    def on_rule_sample(self, t_ms: int, faces: tuple[Face, ...] | list[Face], src_w: int = 640, src_h: int = 360) -> list[Action]:
        self.rule_samples += 1
        sample = FaceSample(t_ms, sort_faces(list(faces)), True, src_w, src_h)
        actions: list[Action] = []
        for ev in self.rule.on_sample(TimedSample(sample, present_count(sample.faces))):
            if ev.kind == "start":
                ep = LabEpisode(
                    n=len(self.episodes) + 1,
                    gt_leave_ms=self.truth_absent_since if self._seen_face else None,
                    rule_start_ms=ev.episode.started_ms,
                    trigger_ms=t_ms,
                    first_line_due_ms=t_ms + self.cfg.voice_extra_ms,
                    no_face_yet=not self._seen_face,
                )
                self._stretch_covered = True
                self.open = ep
                self.episodes.append(ep)
                actions.append(Action("trigger", t_ms, "", ep.n, {"delay_ms": ep.delay_ms, "truth_saw_face": ep.truth_saw_face}))
            elif ev.kind == "end" and self.open is not None:
                ep = self.open
                ep.end_fire_ms = t_ms
                ep.rule_end_ms = ev.episode.ended_ms
                ep.ended_by = str(ev.episode.measured.get("ended_by", ""))
                if ep.gt_back_ms is None and self.truth_present:
                    ep.gt_back_ms = t_ms
                self.open = None
                # thanks only after a present-tense line; a past-tense line already closed it
                said = any(line["tense"] == "present" for line in ep.lines)
                actions.append(Action("back", t_ms, BACK_LINE if said else "", ep.n, {"end_delay_ms": ep.end_delay_ms}))
        return actions

    def tick(self, t_ms: int) -> list[Action]:
        actions: list[Action] = []
        for ep in self.episodes[-2:]:
            if not ep.lines and t_ms >= ep.first_line_due_ms:
                present_tense = ep is self.open and not self.truth_face_now
                actions.append(self._say(ep, t_ms, "first", present_tense))
        ep = self.open
        if ep is not None and ep.next_repeat_ms is not None and t_ms >= ep.next_repeat_ms:
            actions.append(self._say(ep, t_ms, "repeat", True))
        return actions

    def mark_false(self, t_ms: int) -> list[Action]:
        """The owner says the last trigger was false (he was in view)."""
        for ep in reversed(self.episodes):
            if not ep.false_mark:
                ep.false_mark = True
                self.false_marks += 1
                return [Action("mark_false", t_ms, "", ep.n)]
        return []

    def mark_miss(self, t_ms: int) -> list[Action]:
        """The owner says he was out of view and nothing fired."""
        self.manual_misses.append(t_ms)
        return [Action("mark_miss", t_ms)]

    def finish(self, t_ms: int) -> list[Action]:
        actions: list[Action] = []
        if self.truth_absent_since is not None:
            actions += self._close_stretch(t_ms)
        return actions

    # ── internals ───────────────────────────────────────────────────────────

    def _close_stretch(self, t_ms: int) -> list[Action]:
        since = self.truth_absent_since
        self.truth_absent_since = None
        if since is None or self._stretch_covered or t_ms - since < self.cfg.miss_ms:
            return []
        miss = {"from_ms": since, "to_ms": t_ms}
        self.auto_misses.append(miss)
        return [Action("auto_miss", t_ms, "", None, miss)]

    def _say(self, ep: LabEpisode, t_ms: int, kind: str, present_tense: bool) -> Action:
        if present_tense:
            text = PRESENT_LINES[self._line_i % len(PRESENT_LINES)]
            self._line_i += 1
            ep.next_repeat_ms = t_ms + int(self.cfg.repeat_s * 1000)
        else:
            text = PAST_LINES[self._past_i % len(PAST_LINES)]
            self._past_i += 1
            ep.next_repeat_ms = None
        line = {"t_ms": t_ms, "kind": kind, "tense": "present" if present_tense else "past", "text": text}
        ep.lines.append(line)
        return Action("line", t_ms, text, ep.n, {"line_kind": kind, "tense": line["tense"]})

    # ── results ─────────────────────────────────────────────────────────────

    def flicker_count(self) -> int:
        n = 0
        for prev, cur in itertools.pairwise(self.episodes):
            if prev.end_fire_ms is not None and cur.rule_start_ms - prev.end_fire_ms <= FLICKER_MS:
                n += 1
        return n

    def summary(self) -> dict[str, Any]:
        extra = self.cfg.voice_extra_ms
        real = [e for e in self.episodes if not e.false_mark]
        delays = [float(e.delay_ms) for e in real if e.delay_ms is not None]
        voice = [d + extra for d in delays]
        misses = len(self.manual_misses) + len(self.auto_misses)
        false_truth = sum(1 for e in self.episodes if e.truth_saw_face)
        flicker = self.flicker_count()
        med_voice = median(voice)
        if not voice:
            verdict = "NO DATA: no measured episodes. Leave the camera view a few times for 3 to 5 seconds."
        elif med_voice is not None and med_voice <= TARGET_VOICE_MS and misses == 0 and self.false_marks == 0 and false_truth == 0:
            verdict = (
                f"PASS: median time to her voice {fmt_s(med_voice)} (target at most 2.50 s), no misses, no false triggers, "
                f"flicker {flicker}. Recall and Meet video lag are not included."
            )
        else:
            why = []
            if med_voice is not None and med_voice > TARGET_VOICE_MS:
                why.append(f"median time to her voice {fmt_s(med_voice)} is over 2.50 s")
            if misses:
                why.append(f"{misses} miss(es)")
            if self.false_marks or false_truth:
                why.append(f"{self.false_marks + false_truth} false trigger(s)")
            verdict = "FAIL: " + " and ".join(why) + f" (flicker {flicker})."
        end_delays = [float(e.end_delay_ms) for e in self.episodes if e.end_delay_ms is not None]
        return {
            "episodes": len(self.episodes),
            "delay_median_ms": median(delays),
            "delay_p95_ms": pct(delays, 0.95),
            "voice_median_ms": med_voice,
            "voice_p95_ms": pct(voice, 0.95),
            "end_median_ms": median(end_delays),
            "false_triggers_marked": self.false_marks,
            "false_triggers_truth": false_truth,
            "misses_marked": len(self.manual_misses),
            "misses_truth": len(self.auto_misses),
            "flicker": flicker,
            "lines_said": sum(len(e.lines) for e in self.episodes),
            "rule_samples": self.rule_samples,
            "truth_frames": self.truth_frames,
            "verdict": verdict,
        }


def summary_markdown(lab: PresenceLab, info: dict[str, Any]) -> str:
    s = lab.summary()
    cfg = lab.cfg
    out = [
        "# Lexy lab: face-missing calibration",
        "",
        f"- Settings: absent_s {cfg.absent_s}, fps {cfg.fps}, coverage {cfg.coverage}, ratio {cfg.ratio}, "
        f"repeat every {cfg.repeat_s} s, legs {cfg.legs_ms} ms + clip {CLIP_MS} ms",
    ]
    for k, v in info.items():
        out.append(f"- {k}: {v}")
    out += [
        "",
        "| Measure | Value |",
        "|---|---|",
        f"| Episodes | {s['episodes']} |",
        f"| Detection delay, median / p95 | {fmt_s(s['delay_median_ms'])} / {fmt_s(s['delay_p95_ms'])} |",
        f"| Estimated time to her voice, median / p95 | {fmt_s(s['voice_median_ms'])} / {fmt_s(s['voice_p95_ms'])} |",
        f"| Rule end after the face is back, median | {fmt_s(s['end_median_ms'])} |",
        f"| False triggers (you pressed f) | {s['false_triggers_marked']} |",
        f"| Triggers while the raw picture still had a face | {s['false_triggers_truth']} |",
        f"| Misses (you pressed m) | {s['misses_marked']} |",
        f"| Possible misses (raw picture empty for {cfg.miss_ms / 1000:.1f} s, nothing fired) | {s['misses_truth']} |",
        f"| Flicker (ended and restarted within 3 s) | {s['flicker']} |",
        f"| Lines she would have said | {s['lines_said']} |",
        "",
        f"**{s['verdict']}**",
        "",
        "## Episodes",
        "",
        "| # | Left (s) | Fired (s) | Delay | Voice est. | Lines | Back (s) | Rule end after back | Flags |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for e in lab.episodes:
        flags = ", ".join(
            x for x, on in (("false (f)", e.false_mark), ("raw had face", e.truth_saw_face), ("no face since start", e.no_face_yet)) if on
        )
        out.append(
            f"| {e.n} | {_sec(e.gt_leave_ms)} | {_sec(e.trigger_ms)} | {fmt_s(e.delay_ms)} | {fmt_s(e.voice_ms(cfg.voice_extra_ms))} | "
            f"{len(e.lines)} | {_sec(e.gt_back_ms)} | {fmt_s(e.end_delay_ms)} | {flags} |"
        )
    return "\n".join(out) + "\n"


def _sec(ms: int | None) -> str:
    return "-" if ms is None else f"{ms / 1000:.2f}"
