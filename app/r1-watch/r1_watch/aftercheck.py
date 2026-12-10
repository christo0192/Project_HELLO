"""After Lexy speaks: the after-check and the liveness response (design 6.2, addendum A6, contracts 3.5).

The watcher is never told directly when Lexy speaks. It learns it through an ``InterventionFeed``
(the B2 contract PROPOSAL: a ``interventions`` list in the bind answer, polled by the 30 s re-bind),
and matches each spoken ``flag8`` to the episode it opened (the ``flag8`` comes back in the answer to
``POST /flags``). Everything is then judged retroactively from what the pipeline already buffers
(face samples for 15 minutes, voiced runs, the interviewer's runs, identity check timelines), so the
signal's polling delay does not matter as long as it arrives within 15 minutes.

Timing: ``spoken_at`` is when the line started playing (the worker's clock, NTP-synced UTC, same as
Recall's absolute clock within a few hundred ms). The line's END is read from the bot's own audio
stream (the interviewer's voiced runs starting within 2 s before to 3 s after ``spoken_at``, merged
over gaps under 1.5 s, at most 20 s); without that stream it is estimated as ``spoken_at + 9 s``.

Checks (closed words only leave this module):
- liveness (routine-check line: the same-person rules and ``speech_without_lip_movement``): within
  15 s after the line ends, the head yaw moved 20 degrees or more from where it was and came back
  within 10 degrees, one face throughout, and the candidate's own audio carried at least 1 s of
  speech -> ``done``; data enough to judge but a part missing -> ``not_done``; fewer than 6 yaw
  samples or no full-frame samples -> ``unknown``.
- after_check per rule:
  ``face_absent``: a face (3 whole-frame samples in a row) back within 20 s of the line's end.
  ``faces_multiple`` / ``still_face_in_view``: one face (or none) for 10 s within 60 s.
  ``head_turned_while_speaking`` / ``eyes_away_while_speaking`` / ``speech_without_lip_movement``:
  the candidate's next answer long enough for the rule (within 3 minutes) does not trigger it.
  ``voice_mismatch`` / ``face_mismatch`` / ``identity_after_rejoin``: the identity checks of the
  60 s after the line mostly match the baseline ("matched after Lexy's check") or not.
  ``other_participant_speech``: the other participants are voiced less than ``min_speech_s`` in 60 s.
  No data -> ``unknown``.
"""

from __future__ import annotations

import statistics
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Protocol

from .contracts import ROUTINE_CHECK_RULE_IDS, BindInfo, SpokenIntervention
from .observations import is_present
from .rules import Baseline, EyesAwayRule, HeadTurnedRule, LipMovementRule, TimedSample
from .vad import Answer, VoicedRun

LINE_SEARCH_BEFORE_MS = 2_000
LINE_SEARCH_AFTER_MS = 3_000
LINE_MERGE_GAP_MS = 1_500
LINE_MAX_MS = 20_000
LINE_ESTIMATE_MS = 9_000
LIVENESS_WINDOW_MS = 15_000
LIVENESS_YAW_DEG = 20.0
LIVENESS_RETURN_DEG = 10.0
LIVENESS_MIN_YAW_SAMPLES = 6
LIVENESS_MIN_VOICE_MS = 1_000
FACE_BACK_MS = 20_000
FACE_BACK_RUN = 3
ONE_FACE_MS = 10_000
ONE_FACE_WITHIN_MS = 60_000
NEXT_ANSWER_WITHIN_MS = 180_000
IDENTITY_WITHIN_MS = 60_000
OTHER_QUIET_WITHIN_MS = 60_000
MAX_TRACKED = 512


class InterventionFeed(Protocol):
    """Where the watcher learns that Lexy spoke a line (lane A supplies the data)."""

    def extract(self, bind: BindInfo) -> tuple[SpokenIntervention, ...]: ...


class BindInterventionFeed:
    """PROPOSED contract 3.1 addition: ``interventions`` in the (re-)bind answer."""

    def extract(self, bind: BindInfo) -> tuple[SpokenIntervention, ...]:
        return bind.interventions


@dataclass
class TrackedFlag:
    detection_id: str
    rule_id: str
    participant_id: int | None
    started_ms: int
    flag8: str | None = None


@dataclass(frozen=True)
class AfterCheckResult:
    flag8: str
    after_check: str
    liveness_response: str | None


@dataclass
class CallView:
    """Read-only access to the pipeline's buffers for one participant (filled by the pipeline)."""

    samples: Callable[[int], Sequence[TimedSample]]
    runs: Callable[[int], Sequence[VoicedRun]]
    answers: Callable[[int], Sequence[Answer]]
    interviewer_runs: Callable[[], Sequence[VoicedRun]]
    others_runs: Callable[[int], Sequence[VoicedRun]]
    baseline: Callable[[int], Baseline]
    identity_checks: Callable[[str, int | None, int, int], Sequence[object]]
    candidate_id: Callable[[], int | None]
    thresholds: Callable[[str], Mapping[str, float] | None]
    count_faces: Callable[[TimedSample], int] = field(default=lambda ts: ts.faces_in_view)


def line_end(spoken_ms: int, interviewer: Sequence[VoicedRun]) -> tuple[int, bool]:
    """(end of Lexy's line, measured?) from the bot's own voiced runs, else an estimate."""
    runs = sorted((r for r in interviewer if r.end_ms >= spoken_ms - LINE_SEARCH_BEFORE_MS), key=lambda r: r.start_ms)
    first = next((r for r in runs if spoken_ms - LINE_SEARCH_BEFORE_MS <= r.start_ms <= spoken_ms + LINE_SEARCH_AFTER_MS), None)
    if first is None:
        first = next((r for r in runs if r.start_ms <= spoken_ms <= r.end_ms), None)
    if first is None:
        return spoken_ms + LINE_ESTIMATE_MS, False
    end = first.end_ms
    for r in runs:
        if r.start_ms <= first.start_ms:
            continue
        if r.start_ms - end > LINE_MERGE_GAP_MS:
            break
        end = max(end, r.end_ms)
    return min(end, spoken_ms + LINE_MAX_MS), True


def voiced_ms(runs: Iterable[VoicedRun], a: int, b: int) -> int:
    return sum(max(0, min(r.end_ms, b) - max(r.start_ms, a)) for r in runs)


def liveness(samples: Sequence[TimedSample], runs: Sequence[VoicedRun], spoken_ms: int, end_ms: int) -> str:
    stop = end_ms + LIVENESS_WINDOW_MS
    window = [s for s in samples if spoken_ms <= s.t_ms <= stop]
    full = [s for s in window if s.sample.full_frame]
    yaws = [(s.t_ms, s.sample.primary.yaw) for s in window if s.sample.primary is not None and s.sample.primary.yaw is not None]
    if len(yaws) < LIVENESS_MIN_YAW_SAMPLES or not full:
        return "unknown"
    ref = statistics.median(y for _, y in yaws[:5])
    peak_i = max(range(len(yaws)), key=lambda i: abs(yaws[i][1] - ref))
    moved = abs(yaws[peak_i][1] - ref) >= LIVENESS_YAW_DEG
    returned = any(abs(y - ref) <= LIVENESS_RETURN_DEG for _, y in yaws[peak_i + 1 :])
    one_face = all(s.faces_in_view <= 1 for s in full) and sum(1 for s in full if any(is_present(f) for f in s.sample.faces)) >= 0.7 * len(
        full
    )
    voice = voiced_ms(runs, end_ms, stop) >= LIVENESS_MIN_VOICE_MS
    return "done" if moved and returned and one_face and voice else "not_done"


def _face_back(samples: Sequence[TimedSample], a: int, b: int) -> str:
    full = [s for s in samples if a <= s.t_ms <= b and s.sample.full_frame]
    if not full:
        return "unknown"
    run = 0
    for s in full:
        run = run + 1 if any(is_present(f) for f in s.sample.faces) else 0
        if run >= FACE_BACK_RUN:
            return "resolved"
    return "persisted"


def _one_face_for(samples: Sequence[TimedSample], a: int, b: int, count: Callable[[TimedSample], int]) -> str:
    full = [s for s in samples if a <= s.t_ms <= b and s.sample.full_frame]
    if not full:
        return "unknown"
    since: int | None = None
    for s in full:
        if count(s) <= 1:
            since = s.t_ms if since is None else since
            if s.t_ms - since >= ONE_FACE_MS:
                return "resolved"
        else:
            since = None
    return "persisted"


def _next_answer(answers: Sequence[Answer], after_ms: int, min_ms: float) -> Answer | None:
    for a in sorted(answers, key=lambda x: x.start_ms):
        if a.start_ms >= after_ms and a.start_ms <= after_ms + NEXT_ANSWER_WITHIN_MS and a.duration_ms >= min_ms:
            return a
    return None


def _answer_rule(rule_id: str, view: CallView, pid: int, after_ms: int) -> str:
    t = view.thresholds(rule_id)
    if t is None:
        return "unknown"
    cls = {"head_turned_while_speaking": HeadTurnedRule, "eyes_away_while_speaking": EyesAwayRule}.get(rule_id, LipMovementRule)
    key = {"head_turned_while_speaking": "min_speech_s", "eyes_away_while_speaking": "min_away_s"}.get(rule_id, "min_speech_s")
    answer = _next_answer(view.answers(pid), after_ms, t[key] * 1000)
    if answer is None:
        return "unknown"
    samples = [s for s in view.samples(pid) if answer.start_ms <= s.t_ms <= answer.end_ms]
    usable = [s for s in samples if s.excluded is None and s.sample.primary is not None]
    if rule_id == "head_turned_while_speaking":
        usable = [s for s in usable if s.sample.primary.yaw is not None]  # type: ignore[union-attr]
    elif rule_id == "eyes_away_while_speaking":
        usable = [s for s in usable if s.sample.primary.eye_h is not None]  # type: ignore[union-attr]
    else:
        usable = [s for s in usable if s.sample.primary.lip_open is not None]  # type: ignore[union-attr]
    if len(usable) < 3:
        return "unknown"
    rule = cls(t, pid, lambda: "candidate", lambda: "aftercheck")
    return "persisted" if rule.on_answer(answer, list(samples), view.baseline(pid)) else "resolved"


def _identity(rule_id: str, view: CallView, pid: int | None, a: int, b: int) -> str:
    modalities = {"voice_mismatch": ("voice",), "face_mismatch": ("face",)}.get(rule_id, ("face", "voice"))
    verdicts: list[str] = []
    for m in modalities:
        checks = list(view.identity_checks(m, pid, a, b))
        if not checks:
            continue
        ok = sum(1 for c in checks if getattr(c, "ok", False))
        verdicts.append("resolved" if ok * 2 > len(checks) else "persisted")
    if not verdicts:
        return "unknown"
    return "persisted" if "persisted" in verdicts else "resolved"


def evaluate(flag: TrackedFlag, spoken: SpokenIntervention, view: CallView) -> AfterCheckResult:
    assert flag.flag8 is not None
    end, _measured = line_end(spoken.spoken_at_ms, view.interviewer_runs())
    pid = flag.participant_id if flag.participant_id is not None else view.candidate_id()
    rule = flag.rule_id
    live: str | None = None
    if pid is None:
        return AfterCheckResult(flag.flag8, "unknown", "unknown" if rule in ROUTINE_CHECK_RULE_IDS else None)
    samples = view.samples(pid)
    if rule in ROUTINE_CHECK_RULE_IDS:
        live = liveness(samples, view.runs(pid), spoken.spoken_at_ms, end)
    if rule == "face_absent":
        check = _face_back(samples, spoken.spoken_at_ms, end + FACE_BACK_MS)
    elif rule in ("faces_multiple", "still_face_in_view"):
        check = _one_face_for(samples, spoken.spoken_at_ms, end + ONE_FACE_WITHIN_MS, view.count_faces)
    elif rule in ("head_turned_while_speaking", "eyes_away_while_speaking", "speech_without_lip_movement"):
        check = _answer_rule(rule, view, pid, end)
    elif rule in ("voice_mismatch", "face_mismatch", "identity_after_rejoin"):
        check = _identity(rule, view, pid, end, end + IDENTITY_WITHIN_MS)
    elif rule == "other_participant_speech":
        t = view.thresholds(rule)
        voiced = voiced_ms(view.others_runs(pid), end, end + OTHER_QUIET_WITHIN_MS)
        check = "unknown" if t is None else ("resolved" if voiced < t["min_speech_s"] * 1000 else "persisted")
    else:
        check = "unknown"
    return AfterCheckResult(flag.flag8, check, live)


def due_at(rule_id: str, spoken_ms: int) -> int:
    """When an after-check can be judged (media time): the longest window after the longest line."""
    base = spoken_ms + LINE_MAX_MS
    if rule_id == "face_absent":
        return base + max(FACE_BACK_MS, LIVENESS_WINDOW_MS)
    if rule_id in ("head_turned_while_speaking", "eyes_away_while_speaking", "speech_without_lip_movement"):
        return base + NEXT_ANSWER_WITHIN_MS
    return base + ONE_FACE_WITHIN_MS


class AfterChecks:
    """Flags the watcher opened, their flag8 once acknowledged, and the spoken lines to judge."""

    def __init__(self) -> None:
        self._by_detection: dict[str, TrackedFlag] = {}
        self._by_flag8: dict[str, TrackedFlag] = {}
        self._waiting: dict[str, tuple[TrackedFlag, SpokenIntervention]] = {}
        self._done: set[str] = set()
        self.results = 0

    def track(self, detection_id: str, rule_id: str, participant_id: int | None, started_ms: int) -> None:
        if detection_id in self._by_detection:
            return
        if len(self._by_detection) >= MAX_TRACKED:
            oldest = next(iter(self._by_detection))
            self._by_detection.pop(oldest)
        self._by_detection[detection_id] = TrackedFlag(detection_id, rule_id, participant_id, started_ms)

    def ack(self, detection_id: str, flag8: str) -> None:
        flag = self._by_detection.get(detection_id)
        if flag is not None and flag.flag8 is None:
            flag.flag8 = flag8
            self._by_flag8[flag8] = flag

    def spoken(self, items: Iterable[SpokenIntervention]) -> None:
        for item in items:
            if item.flag8 in self._done or item.flag8 in self._waiting:
                continue
            flag = self._by_flag8.get(item.flag8)
            if flag is None:
                continue  # not one of this watcher's flags (an API-made flag, or another epoch)
            self._waiting[item.flag8] = (flag, item)

    def due(self, now_ms: int, view: CallView, *, final: bool = False) -> list[AfterCheckResult]:
        out: list[AfterCheckResult] = []
        for flag8, (flag, spoken) in list(self._waiting.items()):
            if final or now_ms >= due_at(flag.rule_id, spoken.spoken_at_ms):
                out.append(evaluate(flag, spoken, view))
                del self._waiting[flag8]
                self._done.add(flag8)
                self.results += 1
        return out

    @property
    def waiting(self) -> int:
        return len(self._waiting)
