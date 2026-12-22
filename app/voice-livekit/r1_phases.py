"""Deterministic, forward-only timing state for an R1 role-play interview.

The machine owns phase legality and the paused role-play clock.  It does not
perform I/O: ``r1_session`` owns wakeable waits and the required exit ordering.
"""
from __future__ import annotations

import time
from enum import Enum
from r1_stages import LEGACY_TIMING, TimingProfile


class R1Phase(str, Enum):
    """The ordered interview phases, including explicit temporary pause/abort states."""

    PRE_JOIN = "pre_join"
    OPENING = "opening"
    ICEBREAKER = "icebreaker"
    TRANSITION = "transition"
    ROLEPLAY = "roleplay"
    ASIDE = "aside"
    ROLEPLAY_EXIT = "roleplay_exit"
    WRAPUP = "wrapup"
    CLOSING = "closing"
    FINISHING = "finishing"
    PAUSED_DISCONNECTED = "paused_disconnected"
    ABORTED = "aborted"
    # Microphone and camera required (``R1_MEET_MEDIA_REQUIRED=on``, Meet only, ``r1_meet_media``):
    # the interviewer paused the interview until the candidate's camera and microphone are on.
    PAUSED_MEDIA = "paused_media"
    # Structured interviews only (a Lexy bot with the TA's questions): warm-up topics, must-have
    # checks, then the main interview.  A role-play session never enters any of them.
    INTRO = "intro"
    QUALIFY = "qualify"
    CORE = "core"


# S-clock hard caps (plan section 5.1): icebreaker S=4:30, role-play S=26:00, forced close S=30:00.
# Owner decision 2026-11-03 (M1): the role-play starts only when the candidate agrees, after any
# questions they ask Christy first, so the role-play's S cap is counted from the pickup: R=20:00
# plus ``ROLEPLAY_PAUSE_ALLOWANCE_SEC`` of S for asides and mute pauses (R stops in them, S does
# not), never earlier than the old S=26:00 and never later than the ceiling S=29:15.  A pickup by
# S=7:45 therefore still gets the whole twenty minutes.  The forced close moves to S=32:00, so the
# longest normal path (S=29:15 + 0:15 closing + 0:12 exit + 2:00 wrap + 0:15 close = 31:57) still
# ends before it and two participants stay inside the 65-minute admission hold.  The residency cap
# (2160 s, the usage ledger's 2190 s bound) is unchanged: the 2:00 no-show wait + 32:00 + the 0:15
# close + the 1:30 rejoin grace is 35:45.
# M2 (same decisions): the role-play's end is never abrupt, so its closing (a hold for a candidate
# who is mid-turn, then the learner's L-TIME-UP; ``r1_session``) gets
# ``ROLEPLAY_CLOSE_ALLOWANCE_SEC`` after the cap.  The ceiling is S=29:15 (it was 29:30) so that the
# closing still ends by S=29:30.
ICEBREAKER_HARD_SEC = 270.0
ROLEPLAY_RESUME_CAP_SEC = 1560.0
ROLEPLAY_PAUSE_ALLOWANCE_SEC = 90.0
ROLEPLAY_CAP_CEILING_SEC = 1755.0
ROLEPLAY_CLOSE_ALLOWANCE_SEC = 15.0
FORCED_CLOSE_SEC = 1920.0
NORMAL_PATH_MAX_SEC = (
    int(ROLEPLAY_CAP_CEILING_SEC) + int(ROLEPLAY_CLOSE_ALLOWANCE_SEC) + 12 + 120 + 15
)
MAX_AGENT_RESIDENCY_SEC = 120 + int(FORCED_CLOSE_SEC) + 15 + 90
# R-clock role-play budgets: a 20:00 hard end (L-TRANSITION announces "up to twenty minutes"), and a
# soft end at 19:00 once the commitment is resolved.
ROLEPLAY_HARD_R_SEC = 1200.0
ROLEPLAY_SOFT_R_SEC = 1140.0

# The ``transcript_turns.phase`` CHECK set (chk_transcript_turns_phase: migration 0116, widened by
# the structured phases migration with the three structured labels).
TRANSCRIPT_PHASES = frozenset(
    {
        "opening",
        "icebreaker",
        "transition",
        "roleplay",
        "aside",
        "roleplay_exit",
        "wrapup",
        "closing",
        "intro",
        "qualify",
        "core",
    }
)
# The phases a structured interview adds; none is ever entered by a role-play session.
STRUCTURED_PHASES = frozenset({R1Phase.INTRO, R1Phase.QUALIFY, R1Phase.CORE})
# The one live-phase set (design B1): the candidate is in the interview and Lexy may speak.  A
# disconnect or a media pause may interrupt any of them.  The phase machine below reads this set
# today; the session, the media gate (with the face and identity episodes it gates) still hold
# their own seven-member copies and take this set in the voice engine slice, together with the
# test that pins them to it.  The structured members never occur in a role-play session, so for
# the role-play it is exactly the old seven.
LIVE_PHASES = frozenset(
    {
        R1Phase.OPENING,
        R1Phase.ICEBREAKER,
        R1Phase.TRANSITION,
        R1Phase.ROLEPLAY,
        R1Phase.ASIDE,
        R1Phase.ROLEPLAY_EXIT,
        R1Phase.WRAPUP,
    }
    | STRUCTURED_PHASES
)
# The phases where an integrity line may be spoken in addition to ``r1_meet_integrity.SPEAK_PHASES``'
# role-play entries (that module maps each to its spoken rules).
INTEGRITY_SPEAK_EXTRA = STRUCTURED_PHASES
# The phases where a scene note or a crowd ask may be spoken (``r1_lexy_scene``).
SCENE_PHASES = frozenset(
    {R1Phase.OPENING, R1Phase.ICEBREAKER, R1Phase.TRANSITION, R1Phase.WRAPUP} | STRUCTURED_PHASES
)
# Phases without a row label of their own borrow the nearest labelled one.
_TRANSCRIPT_PHASE_ALIASES = {
    R1Phase.PRE_JOIN: "opening",
    R1Phase.FINISHING: "closing",
    R1Phase.ABORTED: "closing",
}
# R is paused while role-play is in any of these (one continuous paused span).
_PAUSED_PHASES = frozenset({R1Phase.ASIDE, R1Phase.PAUSED_DISCONNECTED, R1Phase.PAUSED_MEDIA})
# The two pauses that resume the phase they interrupted (``_resume_phase``).
_RESUMING_PAUSES = frozenset({R1Phase.PAUSED_DISCONNECTED, R1Phase.PAUSED_MEDIA})
# The phases a media pause may interrupt (the live phases, as for a disconnect).
_MEDIA_PAUSABLE = LIVE_PHASES
# Entering any of these means the role-play is over, however it ended: R stops counting.
_AFTER_ROLEPLAY = frozenset(
    {R1Phase.ROLEPLAY_EXIT, R1Phase.WRAPUP, R1Phase.CLOSING, R1Phase.FINISHING, R1Phase.ABORTED}
)


class R1PhaseMachine:
    """Reject skipped/backward transitions and pause only the role-play clock when required."""

    _FORWARD = {
        R1Phase.PRE_JOIN: {R1Phase.OPENING, R1Phase.FINISHING},
        R1Phase.OPENING: {
            R1Phase.ICEBREAKER,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
            # Structured interviews only.
            R1Phase.INTRO,
            R1Phase.QUALIFY,
            R1Phase.CORE,
        },
        R1Phase.ICEBREAKER: {
            R1Phase.TRANSITION,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.TRANSITION: {
            R1Phase.ROLEPLAY,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.ROLEPLAY: {
            R1Phase.ASIDE,
            R1Phase.ROLEPLAY_EXIT,
            R1Phase.CLOSING,
            R1Phase.PAUSED_DISCONNECTED,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
        },
        R1Phase.ASIDE: {
            R1Phase.ROLEPLAY,
            R1Phase.ROLEPLAY_EXIT,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.ROLEPLAY_EXIT: {
            R1Phase.WRAPUP,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.WRAPUP: {
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        # Structured interviews only: warm-up, must-have checks, main interview, in that order; any
        # of them may be skipped forward (no warm-up topics, no checks, a failed check).
        R1Phase.INTRO: {
            R1Phase.QUALIFY,
            R1Phase.CORE,
            R1Phase.WRAPUP,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.QUALIFY: {
            R1Phase.CORE,
            R1Phase.WRAPUP,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.CORE: {
            R1Phase.WRAPUP,
            R1Phase.CLOSING,
            R1Phase.FINISHING,
            R1Phase.ABORTED,
            R1Phase.PAUSED_DISCONNECTED,
        },
        R1Phase.CLOSING: {R1Phase.FINISHING},
        R1Phase.PAUSED_DISCONNECTED: {
            R1Phase.FINISHING,
            R1Phase.OPENING,
            R1Phase.ICEBREAKER,
            R1Phase.TRANSITION,
            R1Phase.ROLEPLAY,
            R1Phase.ASIDE,
            R1Phase.ROLEPLAY_EXIT,
            R1Phase.WRAPUP,
            R1Phase.CLOSING,
            R1Phase.INTRO,
            R1Phase.QUALIFY,
            R1Phase.CORE,
        },
        R1Phase.ABORTED: {R1Phase.FINISHING},
        R1Phase.FINISHING: set(),
        # Microphone and camera required: back to the interrupted phase, or out of the interview.
        # A disconnect during it first resumes that phase (``r1_meet_media``), so no edge to it.
        R1Phase.PAUSED_MEDIA: {
            R1Phase.FINISHING,
            R1Phase.OPENING,
            R1Phase.ICEBREAKER,
            R1Phase.TRANSITION,
            R1Phase.ROLEPLAY,
            R1Phase.ASIDE,
            R1Phase.ROLEPLAY_EXIT,
            R1Phase.WRAPUP,
            R1Phase.CLOSING,
            R1Phase.ABORTED,
            R1Phase.INTRO,
            R1Phase.QUALIFY,
            R1Phase.CORE,
        },
    }
    for _pausable in _MEDIA_PAUSABLE:
        _FORWARD[_pausable] = _FORWARD[_pausable] | {R1Phase.PAUSED_MEDIA}
    del _pausable

    def __init__(self, clock=time.monotonic, *, timing_profile: TimingProfile = LEGACY_TIMING) -> None:
        self.timing_profile = timing_profile
        self._clock = clock
        self.started_at = clock()
        self.phase = R1Phase.PRE_JOIN
        self._roleplay_started: float | None = None
        self._roleplay_ended: float | None = None
        self._roleplay_paused_at: float | None = None
        self._roleplay_pause_total = 0.0
        self._resume_phase: R1Phase | None = None
        self._phase_entered: dict[R1Phase, float] = {R1Phase.PRE_JOIN: self.started_at}
        # S (plan section 5.1) runs from activation, which is the first entry to OPENING.
        self._activated_at: float | None = None
        # Committed candidate answers in OPENING/ICEBREAKER (the session counts the SDK's turns of
        # three words or more, not STT finals): the soft exit needs four of them.
        self.candidate_turns = 0
        # M032 diagnosis 4 (D4-ICE-SKIP1, R1_IB_SKIP_V2): a second request to skip ahead ended the
        # icebreaker's plan; the answer to her next question is its last.
        self.icebreaker_capped = False
        # Microphone and camera required: S stops while the interview is paused for them (every S
        # budget then waits with it), and so does the clock of the phase it interrupted.
        self._s_paused_at: float | None = None
        self._s_pause_total = 0.0
        self._s_pause_at_roleplay = 0.0
        # Design v2 O10: S credited for the opening's small talk and read-aloud.  A sibling of the
        # media-pause total (``_integrity_media_mark`` reads ``media_paused_seconds`` as media-only).
        self._s_credit_total = 0.0

    def transition(self, target: R1Phase) -> None:
        """Move only along an allowed edge and accurately maintain the paused role-play clock.

        ASIDE and PAUSED_DISCONNECTED form ONE paused span: R stops when role-play
        enters either and resumes only when the machine reaches a non-paused phase.
        ASIDE -> PAUSED_DISCONNECTED -> ASIDE therefore never lets R run while the
        learner is still in an aside.
        """
        if target not in self._FORWARD[self.phase]:
            raise RuntimeError(f"r1_invalid_transition:{self.phase.value}->{target.value}")
        now = self._clock()
        if self.phase is R1Phase.ROLEPLAY and target in _PAUSED_PHASES:
            self._roleplay_paused_at = now
        if target not in _PAUSED_PHASES and self._roleplay_paused_at is not None:
            self._roleplay_pause_total += now - self._roleplay_paused_at
            self._roleplay_paused_at = None
        if self.phase in _RESUMING_PAUSES and target is not self.phase:
            self._resume_phase = None
        s_paused_at = getattr(self, "_s_paused_at", None)
        if target is R1Phase.PAUSED_MEDIA and s_paused_at is None:
            self._s_paused_at = now
        elif target is not R1Phase.PAUSED_MEDIA and s_paused_at is not None:
            span = max(0.0, now - s_paused_at)
            self._s_pause_total = getattr(self, "_s_pause_total", 0.0) + span
            self._s_paused_at = None
            entered = getattr(self, "_phase_entered", {}).get(target)
            if entered is not None:
                # The interrupted phase's own budget (the wrap-up's 2:00) does not run in the pause.
                self._phase_entered[target] = entered + span
        if (
            self._roleplay_started is not None
            and self._roleplay_ended is None
            and target in _AFTER_ROLEPLAY
        ):
            self._roleplay_ended = now  # R is final: the wrap-up is not role-play time
        self.phase = target
        # First entry wins: a rejoin must not restart a phase budget such as wrap-up's 2:00.
        self._phase_entered.setdefault(target, now)
        if target is R1Phase.OPENING and self._activated_at is None:
            self._activated_at = now
        if target is R1Phase.ROLEPLAY and self._roleplay_started is None:
            self._roleplay_started = now
            self._s_pause_at_roleplay = getattr(self, "_s_pause_total", 0.0) + getattr(
                self, "_s_credit_total", 0.0
            )

    def begin_disconnect(self) -> None:
        """Enter the reconnect pause from a live phase and retain exactly one resume target."""
        if self.phase not in LIVE_PHASES:
            raise RuntimeError("r1_invalid_disconnect_transition")
        self._resume_phase = self.phase
        self.transition(R1Phase.PAUSED_DISCONNECTED)

    def rejoin(self) -> R1Phase:
        """Return from a valid reconnect pause to the exact phase which was interrupted."""
        if self.phase is not R1Phase.PAUSED_DISCONNECTED or self._resume_phase is None:
            raise RuntimeError("r1_invalid_rejoin_transition")
        target = self._resume_phase
        self.transition(target)
        return target

    def begin_media_pause(self) -> None:
        """Pause for the candidate's microphone or camera (Meet): R and S stop, one resume target."""
        if self.phase not in _MEDIA_PAUSABLE:
            raise RuntimeError("r1_invalid_media_pause_transition")
        self._resume_phase = self.phase
        self.transition(R1Phase.PAUSED_MEDIA)

    def end_media_pause(self) -> R1Phase:
        """Return from a media pause to the exact phase it interrupted."""
        if self.phase is not R1Phase.PAUSED_MEDIA or self._resume_phase is None:
            raise RuntimeError("r1_invalid_media_resume_transition")
        target = self._resume_phase
        self.transition(target)
        return target

    @property
    def resume_phase(self) -> R1Phase | None:
        """The phase a reconnect (or media) pause will return to (None outside the pause)."""
        return self._resume_phase if self.phase in _RESUMING_PAUSES else None

    @property
    def media_paused_seconds(self) -> float:
        """S time spent in media pauses so far, the current one included."""
        paused = getattr(self, "_s_pause_total", 0.0)
        paused_at = getattr(self, "_s_paused_at", None)
        if paused_at is not None:
            paused += max(0.0, self._clock() - paused_at)
        return paused

    def credit_session_seconds(self, span: float) -> None:
        """Design v2 O10: ``span`` seconds of the opening's small talk and read-aloud do not count
        toward S (every S budget, the icebreaker's included, keeps them)."""
        if span > 0:
            self._s_credit_total = getattr(self, "_s_credit_total", 0.0) + float(span)

    def session_credit_mark(self) -> tuple[float, float]:
        """The start of a span to credit: the clock and the S already paused (``media_paused``)."""
        return self._clock(), self.media_paused_seconds

    def credit_session_since(self, mark: tuple[float, float]) -> float:
        """Credit S with the wall time since ``mark`` that no pause has removed already (every
        second at most once: a media, face or identity pause inside the span is not credited
        again).  Returns the seconds credited."""
        at, paused = mark
        overlap = max(0.0, self.media_paused_seconds - paused)
        span = max(0.0, self._clock() - at - overlap)
        self.credit_session_seconds(span)
        return span

    @property
    def session_elapsed(self) -> float:
        """Return total wall time; the residency cap intentionally includes all pauses."""
        return self._clock() - self.started_at

    @property
    def session_clock(self) -> float:
        """Return S: wall time since activation (the first OPENING), or since start before it."""
        origin = self.started_at if self._activated_at is None else self._activated_at
        credit = getattr(self, "_s_credit_total", 0.0)
        return max(0.0, self._clock() - origin - self.media_paused_seconds - credit)

    @property
    def roleplay_elapsed(self) -> float:
        """Return role-play time excluding disconnect and mute/aside pauses.

        R stops when the role-play ends (the exit line, the wrap-up or an abort is entered),
        so the value read at the end of the session is the role-play's own length, not the
        role-play plus the wrap-up: the trusted administration record and the plan 6.4 gate
        (``R >= 10:00``) measure the role-play, not the session.
        """
        if self._roleplay_started is None:
            return 0.0
        end = self._clock() if self._roleplay_ended is None else self._roleplay_ended
        paused = self._roleplay_pause_total
        if self._roleplay_paused_at is not None:
            paused += end - self._roleplay_paused_at
        return max(0.0, end - self._roleplay_started - paused)

    @property
    def roleplay_entered(self) -> bool:
        """True once the role-play phase was ever entered."""
        return self._roleplay_started is not None

    @property
    def roleplay_finished(self) -> bool:
        """True once the role-play ended normally (the exit line was reached), at any later point.

        Only ``ROLEPLAY_EXIT`` proves it: a role-play cut short by a stop goes straight to
        ``CLOSING`` and never enters it.
        """
        return R1Phase.ROLEPLAY_EXIT in getattr(self, "_phase_entered", {})

    def icebreaker_should_end(self) -> bool:
        """Apply the soft four-turn exit and absolute 4:30 icebreaker deadline (both on S)."""
        return (
            self.icebreaker_capped
            or self.session_clock >= ICEBREAKER_HARD_SEC
            or (self.session_clock >= 210 and self.candidate_turns >= 4)
        )

    def remaining_icebreaker_seconds(self) -> float:
        """Return the hard icebreaker budget; driver waits may never exceed it."""
        return max(0.0, ICEBREAKER_HARD_SEC - self.session_clock)

    @property
    def roleplay_cap_sec(self) -> float:
        """The S value at which the role-play must end (M1: counted from the pickup).

        R=20:00 plus the pause allowance after the S at which the role-play began (before the
        pickup: as if it began now), never below the old S=26:00 and never above S=29:15.
        """
        if self._roleplay_started is None:
            origin = self.session_clock
        else:
            base = self.started_at if self._activated_at is None else self._activated_at
            origin = max(0.0, self._roleplay_started - base - getattr(self, "_s_pause_at_roleplay", 0.0))
        profile = self.timing_profile
        span = origin + profile.roleplay_hard_sec + profile.pause_allowance_sec
        return min(float(profile.cap_ceiling_sec), max(float(profile.cap_floor_sec), span))

    def remaining_roleplay_cap_seconds(self) -> float:
        """Return the time to the role-play's S cap (``roleplay_cap_sec``); S never pauses."""
        return max(0.0, self.roleplay_cap_sec - self.session_clock)

    def remaining_roleplay_seconds(self) -> float:
        """Return min(R budget, S cap); R excludes deliberate pauses, S never pauses."""
        return max(
            0.0,
            min(self.timing_profile.roleplay_hard_sec - self.roleplay_elapsed, self.remaining_roleplay_cap_seconds()),
        )

    def remaining_forced_close_seconds(self) -> float:
        """Return the time left until the S=30:00 forced close."""
        return max(0.0, float(self.timing_profile.forced_close_sec) - self.session_clock)

    def remaining_wrapup_seconds(self) -> float:
        """Return wrap-up's fixed hard budget from its phase entry."""
        return max(0.0, 120.0 - self.phase_elapsed(R1Phase.WRAPUP))

    def phase_elapsed(self, phase: R1Phase) -> float:
        """Return elapsed wall time in the current phase, or zero before entry."""
        entered = getattr(self, "_phase_entered", {}).get(phase)
        return 0.0 if entered is None else max(0.0, self._clock() - entered)

    def roleplay_should_end(self, commitment_resolved: bool = False) -> bool:
        """Apply role-play's soft, earned-early, and hard phase exits."""
        return (
            self.session_clock >= self.roleplay_cap_sec
            or self.roleplay_elapsed >= self.timing_profile.roleplay_hard_sec
            or (self.roleplay_elapsed >= self.timing_profile.roleplay_soft_sec and commitment_resolved)
        )

    def forced_close_due(self, residency_cap_sec: float | None = None) -> bool:
        """Retain the pure predicate for tests; production uses a scheduled deadline instead."""
        if residency_cap_sec is None:
            residency_cap_sec = self.timing_profile.residency_sec
        return self.session_clock >= min(self.timing_profile.forced_close_sec, residency_cap_sec)

    def transcript_phase(self) -> str:
        """Return the ``transcript_turns.phase`` label for the current moment.

        Every value is inside the CHECK set (``TRANSCRIPT_PHASES``): an unlabelled phase borrows its
        neighbour's label, and a reconnect pause reports the phase it will resume.
        """
        phase = self.phase
        if phase is R1Phase.PAUSED_MEDIA and self._resume_phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE):
            # The interviewer steps out of the mock call to ask for the camera or microphone.
            return "aside"
        if phase in _RESUMING_PAUSES and self._resume_phase is not None:
            phase = self._resume_phase
        label = _TRANSCRIPT_PHASE_ALIASES.get(phase, phase.value)
        return label if label in TRANSCRIPT_PHASES else "closing"
