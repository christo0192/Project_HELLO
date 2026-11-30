"""Pure staged contracts. S02 defines profiles; S03 owns the stage director.

No environment, session or content-engine imports. Selecting a profile here does
not change admission, phase clocks or production residency.
"""
from dataclasses import asdict, dataclass
import re
from typing import Literal

RoleplayMode = Literal['legacy', 'staged_v1']
StageId = Literal['discovery', 'time', 'value', 'pricing', 'decision_close', 'finish']


@dataclass(frozen=True)
class TimingProfile:
    mode: RoleplayMode
    roleplay_hard_sec: int
    roleplay_soft_sec: int
    cap_floor_sec: int
    cap_ceiling_sec: int
    forced_close_sec: int
    residency_sec: int
    usage_bound_sec: int
    reservation_minutes: int
    orphan_idle_sec: int
    interview_minutes: int
    pause_allowance_sec: int = 90
    close_allowance_sec: int = 15

    @property
    def normal_path_max_sec(self) -> int:
        return self.cap_ceiling_sec + self.close_allowance_sec + 12 + 120 + 15


LEGACY_TIMING = TimingProfile('legacy', 1200, 1140, 1560, 1755, 1920, 2160, 2190, 65, 3000, 30)
STAGED_TIMING = TimingProfile('staged_v1', 1500, 1440, 1860, 2055, 2220, 2460, 2490, 85, 3300, 35)


@dataclass(frozen=True)
class StageSpec:
    stage_id: StageId
    family_id: str | None
    latest_exit_r: int
    move_deadlines: tuple[tuple[str, int], ...] = ()


STAGES = (
    StageSpec('discovery', None, 360),
    StageSpec('time', 'F2', 600, (('F2-PRIMARY', 480), ('F2-PUSH', 540))),
    StageSpec('value', 'F3', 840, (('F3-PRIMARY', 720), ('F3-PUSH', 780))),
    StageSpec('pricing', 'F1', 1140, (('F1-ANCHOR', 1020), ('F1-COUNTER', 1080))),
    StageSpec('decision_close', 'F4', 1440, (('F4-PRIMARY', 1320), ('F4-PUSH', 1380))),
    StageSpec('finish', None, 1500),
)

CALL_MAP_SCHEMA = 1
CALL_MAP_MAX_EVENTS = 160
CALL_MAP_MAX_BYTES = 24 * 1024
CALL_MAP_EVENT_KINDS = (
    'stage_entered', 'stage_exited', 'fact_probed', 'fact_revealed', 'hint_delivered',
    'objection_surface', 'objection_test', 'answer_classified', 'objection_resolved',
    'pricing_branch_selected', 'price_parked', 'red_flag', 'enrol_asked', 'enrolment_outcome',
)
DEPTH_LIMITS = {'F2': (2, 6), 'F3': (2, 6), 'F1': (3, 7), 'F4': (2, 7)}
# D4: no learner line is said verbatim twice within this many consecutive learner turns.
REPEAT_WINDOW = 4
# D4: the director's waiting lines (said while nothing is owed) and its exit lines.
WAITING_LINE_IDS = ('ST-INVITE', 'ST-CONTINUE', 'ST-FINISH')
EXIT_LINE_IDS = ('ST-ACK', 'ST-UNRESOLVED')
# D4: consecutive non-answers (backchannels, repairs) after which a stage whose moves are all
# heard moves on instead of nudging again.
UNANSWERED_LIMIT = 3


def base_line_id(line_id: str | None) -> str | None:
    """The authored line a variant id speaks for (``ST-INVITE-V2`` -> ``ST-INVITE``)."""
    if line_id and re.search(r'-V\d+$', line_id):
        return line_id.rsplit('-V', 1)[0]
    return line_id


_COURSE_PRICE = (
    r"\b(?:tuition|fees?|costs?|pric(?:e|es|ing)|discount\w*|emi|payments?|pay|paying|paid|"
    r"afford\w*|budget|instal+ments?|financ(?:e|ing)|refund\w*|expensive|cheap\w*|"
    r"upfront|scholarship\w*|waiver\w*|loan\w*)\b"
    r"|\b(?:for free|free (?:online |video |coding )?(?:courses?|lessons?|videos?|tutorials?|trial)|"
    r"(?:is it|it is|it's|is this|is that) free|free resources?)\b"
    r"|\bspend(?:ing)?\b.{0,30}\bmoney\b"
    r"|\bspend(?:ing)?\s+(?:(?:so|that|this|too)\s+)?much\s+on\b"
)
_PRICE = re.compile(
    _COURSE_PRICE +
    r"|[$£₹€]|\b(?:dollars?|rupees?)\b"
    r"|\b(?:\d+|hundred|thousand)\b.{0,20}\b(?:a|per|each) month\b", re.I)
_SALARY = re.compile(r"\b(?:salary|earn\w*|income|compensation)\b", re.I)


def price_talk(text: str) -> bool:
    """Course money, with a narrow exception for a salary/background question."""
    if _SALARY.search(text) and not re.search(
        _COURSE_PRICE + r"|\bcourse\b", text, re.I
    ):
        return False
    return bool(_PRICE.search(text))


# S06 deterministic score readers (versioned; the API checks the version it accepts).
# r2 (M037 finding 4b): feasibility needs a real affordability check or a monthly figure, never a
# quoted total; follow-through needs an offered action, never a named term; honest concise forms
# count, and an enrolment ask in other words ("Shall I send you the enrolment link?") is the ask,
# not follow-through, so a concise ask never scores below a wordy one.
SCORE_READER_VERSION = 'm037-s06-r2'
_NEGATED_PLAN = re.compile(
    r"\b(?:won['\u2019]?t|will not|can['\u2019]?t|cannot|not going to|no need to|don['\u2019]?t)\s+"
    r"(?:\w+\s+){0,2}(?:send|share|e-?mail|set up|schedule|book|call|enrol\w*|register|start"
    r"|follow up|pay|split|spread)\b", re.I)
# A monthly path: a monthly amount, EMI or instalments, or the total spread or split over time.
_MONTHLY_TERM = re.compile(
    r"\b(?:per month|a month|monthly|each month|every month|emi|instal+ments?|no-cost"
    r"|spread\w*|split\w*|break\w* (?:it |that |the \w+ )?(?:down|into|up)"
    r"|over (?:\w+ )?(?:\d+|six|nine|twelve|eighteen|twenty-four) months)\b", re.I)
# A lump sum: the total, paying upfront or in full, her savings.
_LUMP_TERM = re.compile(
    r"\b(?:total|upfront|up-front|in full|one payment|one-time|lump sum|savings?)\b", re.I)
# Checking it fits HER: affordability or fit words, never a bare figure.
_FEASIBILITY_CHECK = re.compile(
    r"\b(?:fits?|suits?|manag\w*|afford\w*|work(?:s|ing)? (?:out )?for|within|budget\w*"
    r"|comfortable|doable|realistic|reasonable for|easier|help(?:s)? (?:you|your|with))\b", re.I)
_FIGURE = re.compile(r"\d|\b(?:hundred|thousand)\b", re.I)
# A concise affordability check put to her ("Can you afford that?", "Does that fit your
# budget?"): the check is the feasibility, with or without a payment term. "You can't afford to
# miss this" is pressure, not a check.
_AFFORD_CHECK = re.compile(
    r"\b(?:afford\w*\b(?!\s+to\b)|budget\w*\b|manageable\b|within your means\b)", re.I)
_TO_HER = re.compile(r"\b(?:you|your|you're|you'd)\b", re.I)
# Follow-through: an action he will take, offered in a statement or a question, whose object is
# not the enrolment itself ("I'll enrol you", "Can I enrol you?", "Shall I send the enrolment
# link?" are the enrolment ask, which the score credits once, separately).
_FOLLOW_VERBS = (r"send|share|e-?mail|text|whatsapp|set up|schedule|book|block|reserve"
                 r"|arrange|call|follow up|confirm")
_FOLLOW_ACTION = '(?:' + _FOLLOW_VERBS + ')'
_FOLLOW_STATEMENT = re.compile(
    r"\b(?:i['\u2019]ll|i will|let me|we['\u2019]ll|we will|we can|i can|i['\u2019]m going to"
    r"|we['\u2019]re going to)\s+(?:\w+\s+){0,3}(?:" + _FOLLOW_VERBS + r"|start)\b", re.I)
_FOLLOW_OFFER = re.compile(
    r"\b(?:shall|should|can|could|may) (?:i|we)\s+(?:\w+\s+){0,3}" + _FOLLOW_ACTION + r"\b", re.I)
_ENROL_OBJECT = re.compile(
    r"\b" + _FOLLOW_ACTION + r"\s+(?:\w+\s+){0,2}(?:the |an |your )?"
    r"(?:enrol\w*|sign-?up|registration|payment|joining) (?:link|form)\b", re.I)


def pricing_feasibility_read(text: str) -> bool:
    """Feasibility explained or checked for her (r2): a monthly path with a figure or a fit check,
    or a lump sum with a fit check; a quoted total alone is not feasibility. Not negated."""
    if _NEGATED_PLAN.search(text):
        return False
    if _AFFORD_CHECK.search(text) and _TO_HER.search(text):
        return True
    check = bool(_FEASIBILITY_CHECK.search(text))
    if _MONTHLY_TERM.search(text):
        return check or bool(_FIGURE.search(text))
    return bool(_LUMP_TERM.search(text) and check)


def follow_through_read(text: str) -> bool:
    """A concrete follow-through action offered by the candidate (r2), not negated; a bare term
    ("next steps", "start date") or the enrolment ask in other words is not one."""
    if _NEGATED_PLAN.search(text):
        return False
    rest = _ENROL_OBJECT.sub(' ', text)
    return bool(_FOLLOW_STATEMENT.search(rest) or _FOLLOW_OFFER.search(rest))


@dataclass(frozen=True)
class StageIntent:
    stage_id: str
    move_id: str | None = None
    line_id: str | None = None


class StageDirector:
    """Rules-only stage ownership. Selection is never proof of audible delivery.

    The session freezes the S/R schedule at pickup. Readers in later slices may
    supply semantic evidence; neither a clock exit nor a generic answer resolves
    an objection. No model, session resources or futures live in this object.
    """

    def __init__(self, *, pickup_s: float = 0, roleplay_cap_sec: float = 2055):
        self.pickup_s = pickup_s
        self.budget_sec = min(1500, max(0, roleplay_cap_sec - pickup_s - 90))
        self.insufficient_opportunity = self.budget_sec <= 60
        scale = max(0, self.budget_sec - 60) / 1440
        self.schedule = tuple(StageSpec(
            s.stage_id, s.family_id,
            self.budget_sec if s.stage_id == 'finish' else s.latest_exit_r * scale,
            tuple((m, deadline * scale) for m, deadline in s.move_deadlines),
        ) for s in STAGES)
        self.deadlines = {m: deadline for s in self.schedule for m, deadline in s.move_deadlines}
        self.rescue_start_r = 1290 * scale
        self.index = 5 if self.insufficient_opportunity else 0
        self.events: list[dict] = []
        self.delivered: dict[str, dict] = {}
        self.missing_moves: list[str] = []
        self.early_price_turns: list[int] = []
        self.price_parking: list[dict] = []
        self.spoken_lines: dict[str, dict] = {}
        self.early_price_count = 0
        self.pending_enrol_ask_turn: int | None = None
        # S06: the first substantive candidate turn after each delivered move (its response).
        self.response_turns: dict[str, int] = {}
        self.opportunities = 0
        self._last_opportunity_turn = -1
        self._opportunity_spoken_turn = -1
        self._last_observed_turn = -1
        self._last_spoken_turn = -1
        self._last_park_opportunity: int | None = None
        self._parking_attempted = False
        self._substantive_turns = 0
        self._price_now = False
        self._exit_pending: str | None = None
        self._exit_spoken_turn: int | None = None
        self._entered = False
        self.discovery_spoken: set[str] = set()
        self.explored_facts: set[str] = set()
        self._time_cue_spoken = False
        # D4: per-stage waiting state (reset on every stage entry).
        self._ready_turn: int | None = None
        self._waiting_spoken_turn: int | None = None
        self._followup_turn: int | None = None
        self._unanswered = 0
        # M037 finding 6: (R, paused seconds so far) each time the session saw the paused total
        # grow, so the call map's S clock counts asides and disconnects. Bounded; empty without.
        self.clock_offsets: list[list[float]] = []

    def note_session_clock(self, r_sec: float, s_sec: float):
        """The session's S and R at a playback acknowledgement (staged only). S minus pickup
        minus R is the role-play's paused time so far; record it only when it grew."""
        offset = round(max(0.0, s_sec - self.pickup_s - r_sec), 1)
        last = self.clock_offsets[-1][1] if self.clock_offsets else 0.0
        if offset >= last + 1.0 and len(self.clock_offsets) < 32:
            self.clock_offsets.append([round(max(0.0, r_sec), 1), offset])

    @property
    def stage_id(self) -> str:
        return self.schedule[self.index].stage_id

    @property
    def family_id(self) -> str | None:
        return self.schedule[self.index].family_id

    @property
    def price_allowed(self) -> bool:
        return self.index >= 3

    @property
    def close_eligible(self) -> bool:
        return self.index >= 4 and self.response_after('F4-PUSH')

    def response_after(self, move_id: str) -> bool:
        """The candidate had a response opportunity after ``move_id`` was heard: a substantive
        turn, or (S12, the matrix's silent and one-word loops) UNANSWERED_LIMIT non-answers in a
        row since it, after which she presses on with her next point instead of waiting with
        one waiting line after another until the clock backstop."""
        delivery = self.delivered.get(move_id)
        if delivery is None:
            return False
        return (self._last_opportunity_turn > delivery['response_after_turn']
                or (self._unanswered >= UNANSWERED_LIMIT
                    and self._last_observed_turn > delivery['response_after_turn']))

    @property
    def depth_exhausted(self) -> bool:
        limits = DEPTH_LIMITS.get(self.family_id)
        return bool(limits and self.opportunities >= limits[1])

    def _event(self, kind: str, r_sec: float, turn: int, **data):
        self.events.append(dict(kind=kind, stage_id=self.stage_id, r_sec=r_sec, turn=turn, **data))

    def _advance(self, r_sec: float, turn: int, reason: str):
        missing = [m for m, _ in self.schedule[self.index].move_deadlines if m not in self.delivered]
        self.missing_moves.extend(missing)
        self._event('stage_exited', r_sec, turn, exit_reason=reason, missing_moves=missing,
                    opportunities=self.opportunities)
        self.index += 1
        self.opportunities = 0
        self._last_spoken_turn = -1
        self._exit_pending = None
        self._exit_spoken_turn = None
        self._ready_turn = None
        self._waiting_spoken_turn = None
        self._followup_turn = None
        self._unanswered = 0
        self._event('stage_entered', r_sec, turn)

    def exit_on_outcome(self, r_sec: float, *, turn: int):
        """S05: a spoken enrolment outcome plus the candidate's reply ends the decision stage."""
        if self.index == 4:
            self._advance(r_sec, turn, 'semantic')

    def exit_unasked(self, r_sec: float, *, turn: int):
        """D4: the decision stage's next-step invitation was heard and answered without an
        enrolment ask: the stage's work is done, so the call goes to its closing (finish)
        instead of repeating the invitation until the clock backstop."""
        if self.index == 4:
            self._advance(r_sec, turn, 'budget')

    @property
    def decision_spent(self) -> bool:
        """D4: the decision stage's deep path is spent (depth budget, or the follow-up test
        was heard and answered), so the next waiting line is the next-step invitation."""
        return self.index == 4 and (self.depth_exhausted or (
            self._followup_turn is not None and self._last_opportunity_turn > self._followup_turn))

    def _owed(self) -> str | None:
        return next((m for m, _ in self.schedule[self.index].move_deadlines
                     if m not in self.delivered), None)

    def tick(self, r_sec: float, *, turn: int):
        """Evaluate clocks on a safe reply opportunity, without emitting a backlog."""
        if not self._entered:
            self._event('stage_entered', 0, turn)
            self._entered = True
        if self._exit_spoken_turn is not None and turn > self._exit_spoken_turn and self.index < 5:
            self._advance(r_sec, turn, self._exit_pending or 'semantic')
        while self.index < 5 and r_sec >= self.schedule[self.index].latest_exit_r:
            self._advance(r_sec, turn, 'clock')

    def observe_candidate(self, text: str, r_sec: float, *, turn: int,
                          substantive: bool = True, tailored: bool = False,
                          explored_facts: tuple[str, ...] = (), linked: bool = False,
                          enrol_ask: bool = False, withdraw_ask: bool = False):
        self.tick(r_sec, turn=turn)
        if turn <= self._last_observed_turn:
            return
        self._last_observed_turn = turn
        self._price_now = not self.price_allowed and price_talk(text)
        if self._price_now:
            self.early_price_count += 1
            # Full evidence transport/aggregation belongs to S06. Keep memory bounded.
            if len(self.early_price_turns) < 160:
                self.early_price_turns.append(turn)
                self.price_parking.append(dict(turn=turn, stage_id=self.stage_id,
                    r_sec=r_sec, parking_spoken=False, reply_turn=None))
        if withdraw_ask:
            self.pending_enrol_ask_turn = None
        elif enrol_ask and self.pending_enrol_ask_turn is None:
            self.pending_enrol_ask_turn = turn
        # S12: in an objection stage a turn that only talks price (parked, never a response
        # opportunity) answers her point no more than a backchannel does.
        price_only = self._price_now and 0 < self.index < 4
        if not substantive or price_only:
            # D4: a stage whose moves are all heard moves on after repeated non-answers instead
            # of nudging until the clock (never before an owed surface or test is heard).
            self._unanswered += 1
            if (self.index < 4 and not self._exit_pending and self._owed() is None
                    and self._unanswered >= UNANSWERED_LIMIT):
                self._exit_pending = 'budget'
            if not substantive:
                return
        else:
            self._unanswered = 0
        self._substantive_turns += 1
        self.explored_facts.update(explored_facts)
        for move_id, delivery in self.delivered.items():
            if move_id not in self.response_turns and turn > delivery['response_after_turn']:
                self.response_turns[move_id] = turn
        if self._last_spoken_turn >= 0 and turn > self._last_spoken_turn:
            if not self._price_now and self._opportunity_spoken_turn != self._last_spoken_turn:
                self.opportunities += 1
                self._opportunity_spoken_turn = self._last_spoken_turn
            self._last_opportunity_turn = turn
        if self.index == 0:
            ready = ({'domain', 'motivation'} <= self.discovery_spoken
                     and len(self.explored_facts) >= 2)
            if ready and self._ready_turn is None:
                self._ready_turn = turn
            if ready and linked:
                self._exit_pending = 'semantic'
            elif (ready and self._waiting_spoken_turn is not None
                  and self._waiting_spoken_turn >= self._ready_turn
                  and turn > self._waiting_spoken_turn and not self._exit_pending):
                # D4: everything discovery needs was found and one invitation went unlinked:
                # move on (truthfully "budget"), never the same invitation until R 6:00.
                self._exit_pending = 'budget'
        elif self.index < 4:
            moves = self.schedule[self.index].move_deadlines
            test = self.delivered.get(moves[-1][0])
            if (test and self.response_after(moves[-1][0]) and tailored
                    and self.opportunities >= DEPTH_LIMITS[self.family_id][0]):
                self._exit_pending = 'semantic'
            elif self.depth_exhausted and self._owed() is None:
                # A spent deep path never skips an owed surface or test (an off-topic
                # candidate spent pricing on chat and hints and never heard the counter): the
                # owed move is said first, with a turn to answer it, then the stage closes.
                self._exit_pending = 'budget'
            elif (self._followup_turn is not None and turn > self._followup_turn
                  and self.opportunities >= DEPTH_LIMITS[self.family_id][0]
                  and not self._exit_pending):
                # D4 (design section 4, deep path): after the one concrete follow-up test a
                # generic answer is an explicitly unresolved exit, not more waiting.
                self._exit_pending = 'budget'

    def next_intent(self, r_sec: float, *, turn: int) -> StageIntent:
        self.tick(r_sec, turn=turn)
        owed = self._owed()
        if (self._price_now and self._last_park_opportunity is None
                and not (owed and self._parking_attempted)):
            self._parking_attempted = True
            return StageIntent(self.stage_id, line_id='ST-PRICE-PARK')
        if self._exit_pending:
            # Discovery has no objection to leave unresolved: it always closes with the ack.
            semantic = self._exit_pending == 'semantic' or self.index == 0
            return StageIntent(self.stage_id, line_id='ST-ACK' if semantic else 'ST-UNRESOLVED')
        # Every owed surface/test outranks repeat parking, even after repeated price asks.
        if owed:
            return StageIntent(self.stage_id, move_id=owed)
        if self.index == 4 and r_sec >= 1320 * max(0, self.budget_sec - 60) / 1440 and not self._time_cue_spoken:
            return StageIntent(self.stage_id, line_id='ST-TIME-CUE')
        if self.decision_spent:
            return StageIntent(self.stage_id, line_id='ST-FINISH')
        # D4: the exact repeat parking line is never said twice within REPEAT_WINDOW turns
        # (at most once per two substantive turns, design section 2, and never verbatim again).
        if (self._price_now and self._last_park_opportunity is not None
                and self._substantive_turns - self._last_park_opportunity >= REPEAT_WINDOW):
            return StageIntent(self.stage_id, line_id='ST-PRICE-PARK-AGAIN')
        return StageIntent(self.stage_id, line_id='ST-FINISH' if self.index == 5 else 'ST-INVITE')

    def record_spoken(self, intent_id: str, r_sec: float, *, turn: int, complete: bool = True):
        if not complete:
            return
        intent_id = base_line_id(intent_id)
        # Keep the source turn for evidence, but do not reinterpret a candidate
        # turn committed before this audio acknowledgement as a later response.
        self._last_spoken_turn = max(self._last_spoken_turn, turn, self._last_observed_turn)
        self.spoken_lines[intent_id] = dict(turn=turn, r_sec=r_sec)
        if intent_id in dict(self.schedule[self.index].move_deadlines) and intent_id not in self.delivered:
            self.delivered[intent_id] = dict(turn=turn, r_sec=r_sec,
                response_after_turn=max(turn, self._last_observed_turn))
        if intent_id in ('ST-PRICE-PARK', 'ST-PRICE-PARK-AGAIN'):
            self._last_park_opportunity = self._substantive_turns
            for event in self.price_parking:
                if event['turn'] == turn:
                    event.update(parking_spoken=True, reply_turn=turn, spoken_r_sec=r_sec)
        if intent_id in EXIT_LINE_IDS and self._exit_pending:
            self._exit_spoken_turn = max(turn, self._last_observed_turn)
        if intent_id in dict(self.schedule[self.index].move_deadlines):
            self._unanswered = 0
        if intent_id in WAITING_LINE_IDS:
            self._waiting_spoken_turn = max(turn, self._last_observed_turn)
        if intent_id.startswith('ST-FOLLOWUP-'):
            self._followup_turn = max(turn, self._last_observed_turn)
        if intent_id == 'ST-DOMAIN':
            self.discovery_spoken.add('domain')
        if intent_id == 'ST-MOTIVATION':
            self.discovery_spoken.add('motivation')
        if intent_id == 'ST-TIME-CUE':
            self._time_cue_spoken = True

    def snapshot(self) -> dict:
        import copy
        return copy.deepcopy(dict(stage_id=self.stage_id, pickup_s=self.pickup_s,
            budget_sec=self.budget_sec, insufficient_opportunity=self.insufficient_opportunity,
            schedule=[asdict(s) for s in self.schedule], events=self.events,
            delivered=self.delivered, missing_moves=self.missing_moves,
            early_price_turns=self.early_price_turns, early_price_count=self.early_price_count,
            price_parking=self.price_parking, spoken_lines=self.spoken_lines,
            pending_enrol_ask_turn=self.pending_enrol_ask_turn,
            response_turns=self.response_turns, opportunities=self.opportunities,
            **({'clock_offsets': self.clock_offsets} if self.clock_offsets else {})))


# ---------------------------------------------------------------- S06 call map serializer
# Pure: the final admin snapshot in, the bounded HR call map out. Transcript indexes, clocks,
# labels and counts only; never candidate text, learner text or judge output. The API mirror
# is app/api/src/lib/r1/call-map.ts (parseR1CallMap); both are pinned by
# app/api/src/__tests__/fixtures/r1-staged-call-map.json.
STAGE_ORDER = ('discovery', 'time', 'value', 'pricing', 'decision_close', 'finish')
STAGED_FAMILIES = (('F2', 'time', 'time'), ('F3', 'value', 'value'),
                   ('F1', 'funding', 'pricing'), ('F4', 'decision', 'decision_close'))
STAGED_MOVE_IDS = ('F2-PRIMARY', 'F2-PUSH', 'F3-PRIMARY', 'F3-PUSH',
                   'F1-ANCHOR', 'F1-COUNTER', 'F4-PRIMARY', 'F4-PUSH')
STAGED_FACT_IDS = ('time', 'value', 'funding', 'decision')
SCORE_EVIDENCE_KEYS = ('pricing_path', 'pricing_feasibility', 'follow_through',
                       'decision_constraint')
CALL_MAP_REPEAT_REFS = 16
_EXIT_REASON = {'semantic': 'evidence', 'evidence': 'evidence', 'budget': 'budget',
                'clock': 'clock', 'candidate_end': 'candidate_end', 'system_end': 'system_end'}
_FAMILY_OF = {fact: family for family, fact, _ in STAGED_FAMILIES}
_RED_FLAG_CODES = ('off_deck_price', 'job_guarantee', 'refund_promise', 'free_perk',
                   'invented_statistic', 'unsupported_offer')


def _json_bytes(value) -> int:
    import json
    return len(json.dumps(value, separators=(',', ':'), ensure_ascii=False).encode('utf-8'))


def _clock(value) -> float:
    import math
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return 0.0
    return round(max(0.0, float(value)), 1)


def _index(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _span(value):
    if (isinstance(value, (list, tuple)) and len(value) == 2
            and all(_index(v) is not None for v in value) and value[1] > value[0]):
        return [value[0], value[1]]
    return None


def staged_call_map(admin, content_version: str) -> dict:
    """The final HR call map (design section 7), bounded to 160 events and 24 KiB."""
    schedule = admin['staged_schedule']
    facts = admin.get('staged_facts') or {}
    enrol = admin.get('staged_enrolment') or {}
    trace = admin.get('staged_trace') or {}
    final = bool(trace.get('final'))
    pickup = _clock(schedule.get('pickup_s', 0))
    usable = _clock(schedule.get('budget_sec', 0))
    candidate_rows = {item['roleplay_turn']: item['transcript_turn']
                      for item in admin.get('turn_map') or ()}
    learner_rows = {turn: index for turn, index in trace.get('learner_rows') or ()}
    clocks = {turn: (r, cand, plan) for turn, r, cand, plan in trace.get('turns') or ()}
    overflow: dict[str, int] = {}

    def bump(key: str, n: int = 1):
        overflow[key] = overflow.get(key, 0) + n

    def cand(turn):
        return _index(candidate_rows.get(turn))

    def learner(turn):
        return _index(learner_rows.get(turn))

    def r_of(turn):
        clock = clocks.get(turn)
        return _clock(clock[0]) if clock else None

    def cand_stage(turn):
        clock = clocks.get(turn)
        return clock[1] if clock else None

    def plan_stage(turn):
        clock = clocks.get(turn)
        return (clock[2] or clock[1]) if clock else None

    # ---- stage boundaries, ordered within each engine turn around its candidate evidence
    items: list[tuple] = []  # (turn, phase, order, required, event)
    order = 0

    # S = pickup + R + the role-play's paused seconds before R (finding 6). The paused total
    # only grows with R, so S stays monotonic with R and the parser's order checks hold.
    offsets = [(_clock(r0), _clock(off)) for r0, off in schedule.get('clock_offsets') or ()
               if isinstance(r0, (int, float)) and isinstance(off, (int, float))]

    def s_of(r):
        paused = max([off for r0, off in offsets if r0 <= r] or [0.0])
        return round(pickup + r + paused, 1)

    def add(turn, phase, required, kind, stage_id, r_sec, turn_index, **fields):
        nonlocal order
        if stage_id not in STAGE_ORDER or turn is None:
            bump('unplaced_event')
            return
        order += 1
        event = dict(kind=kind, stage_id=stage_id, r_sec=_clock(r_sec),
                     s_sec=s_of(_clock(r_sec)), turn_index=turn_index, **fields)
        items.append((turn, phase, order, required, event))

    insufficient = bool(schedule.get('insufficient_opportunity'))
    director_events = [] if insufficient else list(schedule.get('events') or ())
    if insufficient:
        bump('insufficient_opportunity')
    entered: list[str] = []
    # The boundaries of a turn's first tick (up to entering the stage its candidate evidence
    # was read in) precede that evidence; later ones (next-intent clock, outcome exit) follow
    # it, and a timer tick (a later R) follows the reply spoken for that turn as well.
    first_tick_end: dict[int, int] = {}
    for position, event in enumerate(director_events):
        turn = event.get('turn')
        if (event.get('kind') == 'stage_entered' and turn in clocks
                and event.get('stage_id') == cand_stage(turn) and turn not in first_tick_end):
            first_tick_end[turn] = position
    for position, event in enumerate(director_events):
        turn = event.get('turn')
        stage = event.get('stage_id')
        r = _clock(event.get('r_sec'))
        if turn in first_tick_end and position <= first_tick_end[turn]:
            phase = 0
        else:
            base = r_of(turn)
            phase = 2 if base is None or r <= base else 4
        if event['kind'] == 'stage_entered':
            entered.append(stage)
            add(turn, phase, True, 'stage_entered', stage, r, cand(turn))
        elif event['kind'] == 'stage_exited':
            add(turn, phase, True, 'stage_exited', stage, r, cand(turn),
                exit_reason=_EXIT_REASON.get(event.get('exit_reason'), 'clock'))
    # A clock-forced first boundary later than its turn's candidate stage keeps phase 0 order.

    # ---- fact and objection evidence (tracker)
    first_cue: set[tuple] = set()
    for event in facts.get('events') or ():
        kind, turn, fact = event.get('kind'), event.get('turn'), event.get('fact_id')
        if kind in ('objection_surface', 'objection_test'):
            if (kind, fact) in first_cue:
                bump('objection_cue_repeat')
                continue
            first_cue.add((kind, fact))
            add(turn, 3, True, kind, plan_stage(turn), r_of(turn), learner(turn),
                family_id=_FAMILY_OF[fact], fact_id=fact)
        elif kind == 'fact_probed':
            span = _span(event.get('evidence_span'))
            add(turn, 1, True, kind, cand_stage(turn), r_of(turn), cand(turn), fact_id=fact,
                **({'evidence_span': span} if span else {}))
        elif kind == 'fact_revealed':
            add(turn, 3, True, kind, plan_stage(turn), r_of(turn), learner(turn), fact_id=fact)
        elif kind == 'hint_delivered':
            add(turn, 3, True, kind, plan_stage(turn), r_of(turn), learner(turn), fact_id=fact,
                strength=event.get('hint_strength'))
        elif kind == 'objection_resolved':
            answer = cand(event.get('answer_turn'))
            if answer is None:
                bump('unmapped_reference')
                continue
            add(turn, 3, True, kind, plan_stage(turn), r_of(turn), learner(turn),
                family_id=_FAMILY_OF[fact], fact_id=fact, answer_turn_index=answer)
        elif kind == 'pricing_branch_selected':
            evidence = learner(event.get('reveal_turn'))
            add(turn, 1, True, kind, cand_stage(turn), r_of(turn), cand(turn),
                branch=event.get('pricing_branch'), fact_ids=list(event.get('fact_ids') or ()),
                evidence_turn_indices=[] if evidence is None else [evidence])

    # ---- early price, red flags, asks and outcome (director / enrolment)
    parked = 0
    for entry in schedule.get('price_parking') or ():
        turn = entry.get('turn')
        parked += 1
        if parked > CALL_MAP_REPEAT_REFS:
            bump('price_parked')
            continue
        reply = learner(entry.get('reply_turn'))
        spoken = bool(entry.get('parking_spoken')) and reply is not None
        if entry.get('parking_spoken') and reply is None:
            bump('parking_spoken_unmapped')
        r = r_of(turn)
        add(turn, 1, False, 'price_parked', cand_stage(turn) or entry.get('stage_id'),
            entry.get('r_sec') if r is None else r, cand(turn),
            reply_turn_index=reply if spoken else None, parking_spoken=spoken)
    bump('price_parked', max(0, (schedule.get('early_price_count') or 0) - parked))
    flag_codes: set[str] = set()
    flagged = 0
    for flag in enrol.get('red_flags') or ():
        code, turn = flag.get('code'), flag.get('turn')
        if code not in _RED_FLAG_CODES:
            continue
        flagged += 1
        first = code not in flag_codes
        flag_codes.add(code)
        if not first and flagged > CALL_MAP_REPEAT_REFS:
            bump('red_flag')
            continue
        add(turn, 1, first, 'red_flag', cand_stage(turn) or flag.get('stage_id'), r_of(turn),
            cand(turn), code=code, source='rule',
            certainty='deck_conflict' if code == 'off_deck_price' else 'review_needed')
    ask_turn = enrol.get('ask_turn')
    if ask_turn is None:
        ask_turn = schedule.get('pending_enrol_ask_turn')
    if ask_turn is not None:
        add(ask_turn, 1, True, 'enrol_asked', cand_stage(ask_turn), r_of(ask_turn), cand(ask_turn))

    # ---- answer classifications (diagnostic, optional, kept in source-turn order). A rule
    # reading and a judge reading of the same turn that disagree are both kept (required), so
    # the disagreement the summary withholds credit for is never dropped from the map.
    by_fact: dict[str, list] = {}
    for answer in facts.get('answers') or ():
        by_fact.setdefault(answer.get('fact_id'), []).append(answer)
    disputed_turns = {(turn, fact) for fact, rows in by_fact.items()
                      for turn in _tailored_standing(rows)[1]}
    kept_answers: set[tuple] = set()
    for answer in facts.get('answers') or ():
        turn, fact, fit = answer.get('turn'), answer.get('fact_id'), answer.get('fit')
        if fit not in ('tailored', 'generic', 'not_answered') or fact not in _FAMILY_OF:
            bump('answer_not_classified')
            continue
        identity = (turn, fact, answer.get('source'))
        if identity in kept_answers:
            continue
        kept_answers.add(identity)
        span = _span(answer.get('span'))
        add(turn, 1, (turn, fact) in disputed_turns, 'answer_classified', cand_stage(turn),
            r_of(turn), cand(turn), family_id=_FAMILY_OF[fact], fact_id=fact, fit=fit,
            source='judge' if answer.get('source') == 'judge' else 'rule',
            behavior_applied=bool(answer.get('behavior_applied')),
            **({'evidence_span': span} if span else {}))

    # ---- final outcome and closing boundary
    end_reason = trace.get('end_reason') or 'system_end'
    r_end = max([_clock(trace.get('r_end'))] + [item[4]['r_sec'] for item in items])
    last_turn = max([t for t, *_ in items] or [0])
    open_stage = None
    for stage in entered:
        open_stage = stage
    exited = [e for *_, e in items if e['kind'] == 'stage_exited']
    if exited and exited[-1]['stage_id'] == open_stage:
        open_stage = None
    outcome = enrol.get('outcome')
    spoken_turn = enrol.get('spoken_turn')
    if outcome is not None and (final or spoken_turn is not None):
        reason = enrol.get('reason')
        extra = {'reason': reason} if reason in ('barely_engaged', 'insufficient_opportunity',
                                                  'no_enrol_ask', 'outcome_cut_off') else {}
        if spoken_turn is not None and plan_stage(spoken_turn) is not None:
            add(spoken_turn, 3, True, 'enrolment_outcome', plan_stage(spoken_turn),
                r_of(spoken_turn), learner(spoken_turn), outcome=outcome,
                condition_ids=list(enrol.get('condition_ids') or ()), **extra)
        elif open_stage is not None:
            add(last_turn + 1, 5, True, 'enrolment_outcome', open_stage, r_end, None,
                outcome=outcome, condition_ids=list(enrol.get('condition_ids') or ()), **extra)
    if final and open_stage is not None:
        add(last_turn + 1, 6, True, 'stage_exited', open_stage, r_end, None,
            exit_reason=_EXIT_REASON.get(end_reason, 'system_end'))

    items.sort(key=lambda item: (item[0], item[1], item[2]))
    events = [item[4] for item in items]
    # Late timer clocks can exceed a later reply's R; never move a clock, keep monotonic order.
    _repair_intervals(events, bump)

    # ---- summaries
    records = facts.get('facts') or {}
    fact_summary = []
    for fact in STAGED_FACT_IDS:
        rec = records.get(fact) or {}
        source = rec.get('discovery_source')
        fact_summary.append(dict(
            fact_id=fact,
            first_cue_turn_index=learner(rec.get('first_cue_turn')),
            cue_kind=rec.get('cue_kind') if rec.get('cue_kind') in (
                'hint', 'reveal', 'surface', 'test') else None,
            first_probe_turn_index=cand(rec.get('first_probe_turn')),
            first_reveal_turn_index=learner(rec.get('first_reveal_turn')),
            max_hint_strength=min(3, max(0, int(rec.get('max_hint_strength') or 0))),
            hinted_before_probe=bool(rec.get('hinted_before_probe')),
            discovery_source=source if source in (
                'unprompted', 'after_hint', 'after_reveal', 'volunteered') else 'not_reached'))

    resolutions = facts.get('resolutions') or {}
    answers = [a for a in facts.get('answers') or ()
               if a.get('fit') in ('tailored', 'generic', 'not_answered')]
    stage_exits = {e['stage_id']: e for e in events if e['kind'] == 'stage_exited'}
    opportunities = {e.get('stage_id'): e.get('opportunities') for e in director_events
                     if e.get('kind') == 'stage_exited'}
    if schedule.get('stage_id') not in opportunities:
        opportunities[schedule.get('stage_id')] = schedule.get('opportunities')
    cue_turns = {}
    for event in facts.get('events') or ():
        if event.get('kind') in ('objection_surface', 'objection_test'):
            cue_turns.setdefault((event['kind'], event.get('fact_id')), event.get('turn'))
    objection_summary = []
    for family, fact, stage in STAGED_FAMILIES:
        surface = cue_turns.get(('objection_surface', fact))
        # Only a reply AFTER the audible surface answers the objection: a candidate turn read
        # on the turn the stage changed (before she raised it) is not an answer to it.
        mine = [a for a in answers if a.get('fact_id') == fact and surface is not None
                and isinstance(a.get('turn'), int) and a['turn'] > surface]
        resolved = fact in resolutions
        chosen = _standing(mine, resolutions.get(fact))
        if surface is None:
            chosen = None  # no audible surface: nothing could be answered yet
        exit_event = stage_exits.get(stage)
        count = opportunities.get(stage)
        objection_summary.append(dict(
            family_id=family, fact_id=fact, stage_id=stage,
            surface_turn_index=learner(surface),
            test_turn_index=learner(cue_turns.get(('objection_test', fact))),
            answer_turn_index=cand(chosen['turn']) if chosen else None,
            fit=chosen['fit'] if chosen else 'unknown',
            source=chosen['source'] if chosen else None,
            opportunities=count if isinstance(count, int) and count >= 0 else 0,
            resolved=resolved,
            exit_reason=exit_event['exit_reason'] if exit_event else None))

    deadlines = {}
    for spec in schedule.get('schedule') or ():
        for move_id, deadline in spec.get('move_deadlines') or ():
            deadlines[move_id] = deadline
    scheduler_moves = {m.get('id'): m for m in (admin.get('schedule') or {}).get('moves') or ()}
    delivered = schedule.get('delivered') or {}
    responses = schedule.get('response_turns') or {}
    missing = set(schedule.get('missing_moves') or ())
    reached = set(entered)
    moves = []
    for move_id in STAGED_MOVE_IDS:
        delivery = delivered.get(move_id)
        stage = next(s for f, _, s in STAGED_FAMILIES if move_id.startswith(f))
        enabled = (scheduler_moves.get(move_id) or {}).get('enabled_sec')
        moves.append(dict(
            move_id=move_id, family_id=move_id[:2],
            deadline_r=_clock(deadlines.get(move_id)),
            enabled_r=None if enabled is None else _clock(enabled),
            delivered_r=_clock(delivery['r_sec']) if delivery else None,
            turn_index=learner(delivery['turn']) if delivery else None,
            response_turn_index=cand(responses.get(move_id)) if delivery else None,
            miss_reason=None if delivery else (
                'clock' if move_id in missing else
                'not_reached' if stage not in reached else 'not_delivered')))

    reads = trace.get('score_reads') or {}

    def evidence(turns, *, fair: bool, source: str = 'rule'):
        indexes = [i for i in (cand(t) for t in turns) if i is not None][:8]
        if indexes:
            status = 'met'
        else:
            status = 'absent' if fair and not turns else 'unknown'
        return dict(status=status, turn_indices=indexes, source=source,
                    reader_version=SCORE_READER_VERSION)

    def tailored(fact):
        """The standing tailored evidence for ``fact``: readings the learner's behaviour rested
        on, not disputed by a judge reading of the same turn, not withdrawn later. ``disputed``
        is True when only disputed readings remain (the evidence is then unknown, not absent)."""
        mine = [a for a in answers if a.get('fact_id') == fact]
        hits, disputed, retracted_at = _tailored_standing(mine)
        resolution = resolutions.get(fact)
        if resolution is not None and resolution.get('answer_turn') is not None:
            turn = resolution.get('answer_turn')
            if turn not in disputed and not (retracted_at is not None and turn < retracted_at):
                # The resolution's answer first, as before r2.
                hits.insert(0, dict(turn=turn, source=_reading_source(mine, turn)))
        turns = list(dict.fromkeys(a.get('turn') for a in hits if a.get('turn') is not None))
        source = 'judge' if hits and all(a.get('source') == 'judge' for a in hits) else 'rule'
        return turns, source, bool(disputed) and not turns

    pricing_fair = 'F1-ANCHOR' in responses
    decision_fair = 'F4-PUSH' in responses
    path_turns, path_source, path_disputed = tailored('funding')
    decision_turns, decision_source, decision_disputed = tailored('decision')
    score_evidence = {
        'pricing_path': evidence(path_turns, fair=pricing_fair and not path_disputed,
                                 source=path_source),
        'pricing_feasibility': evidence(reads.get('pricing_feasibility') or [], fair=pricing_fair),
        'follow_through': evidence(reads.get('follow_through') or [], fair=decision_fair),
        'decision_constraint': evidence(decision_turns, fair=decision_fair and not decision_disputed,
                                        source=decision_source),
    }

    counts = facts.get('judge_counts') or {}
    total = sum(counts.values())
    judge = dict(
        requested=total - counts.get('not_requested', 0),
        applied=counts.get('received:applied', 0),
        report_only=(counts.get('received', 0) + counts.get('late', 0)
                     + counts.get('overflow', 0)),
        unsure=(counts.get('malformed', 0) + counts.get('unsupported_positive', 0)
                + counts.get('not_requested', 0)),
        timed_out=counts.get('unavailable', 0))

    condition_ids = [c for c in enrol.get('condition_ids') or () if c in (
        'offer_confirmation', 'payment_schedule', 'study_plan', 'decision_discussion',
        'details_confirmation')]
    enrolment = dict(
        outcome=outcome if outcome in ('enrolled', 'conditional_enrolment', 'callback_only',
                                       'not_enrolled', 'not_reached') else 'not_reached',
        reason=enrol.get('reason') if enrol.get('reason') in (
            'barely_engaged', 'insufficient_opportunity', 'no_enrol_ask',
            'outcome_cut_off') else None,
        condition_ids=condition_ids,
        condition_id=enrol.get('condition_id') if enrol.get('condition_id') in condition_ids
        else None,
        ask_turn_index=cand(ask_turn),
        spoken_turn_index=learner(spoken_turn))

    entered_set = [s for s in STAGE_ORDER if s in reached]
    call_map = dict(
        schema=CALL_MAP_SCHEMA, mode='staged_v1', content_version=content_version,
        complete=final, truncated=False,
        budget=dict(pickup_s=pickup, usable_r=usable),
        unreached_stages=[s for s in STAGE_ORDER if s not in entered_set],
        events=[], moves=moves, fact_summary=fact_summary,
        objection_summary=objection_summary, score_evidence=score_evidence,
        enrolment=enrolment, judge=judge, overflow_counts={})

    # ---- bound: every required event first, then optional diagnostics in source order
    required_ids = {id(item[4]) for item in items if item[3]}
    # Stage boundaries first: a truncated map must still parse, so the gate can say why.
    required = sorted((e for e in events if id(e) in required_ids),
                      key=lambda e: e['kind'] not in ('stage_entered', 'stage_exited'))
    optional = [e for e in events if id(e) not in required_ids]
    budget = CALL_MAP_MAX_BYTES - 512  # headroom for the overflow counters themselves
    size = _json_bytes(call_map)
    chosen_ids = set()
    for event in required:
        cost = _json_bytes({'seq': CALL_MAP_MAX_EVENTS, **event}) + 1  # seq is added below
        if len(chosen_ids) >= CALL_MAP_MAX_EVENTS or size + cost > budget:
            call_map['truncated'] = True
            bump('required_dropped')
            continue
        chosen_ids.add(id(event))
        size += cost
    for event in optional:
        cost = _json_bytes({'seq': CALL_MAP_MAX_EVENTS, **event}) + 1
        if len(chosen_ids) >= CALL_MAP_MAX_EVENTS or size + cost > budget:
            bump(event['kind'])
            continue
        chosen_ids.add(id(event))
        size += cost
    kept = [e for e in events if id(e) in chosen_ids]
    for seq, event in enumerate(kept, start=1):
        event['seq'] = seq
    call_map['events'] = [
        {'seq': e['seq'], **{k: v for k, v in e.items() if k != 'seq'}} for e in kept]
    call_map['overflow_counts'] = {k: v for k, v in sorted(overflow.items()) if v > 0}
    if call_map['truncated'] and _json_bytes(call_map) > CALL_MAP_MAX_BYTES:
        call_map['events'] = []  # never post an oversize map; truncated says why
    return call_map


def _behaviour_basis(answer) -> bool:
    """A reading the learner's behaviour rested on: every rule reading, and a judge reading only
    when it was applied. A report-only judge answer (late, overflow, never applied) is kept as
    evidence with its provenance but never decides a summary or a score credit."""
    return answer.get('source') != 'judge' or bool(answer.get('behavior_applied'))


def _tailored_standing(answers) -> tuple[list, set, int | None]:
    """The tailored readings of one fact that stand, in turn order.

    Returns ``(standing, disputed, retracted_at)``: ``disputed`` holds the turns whose rule
    reading said tailored while the judge's reading of the same turn said generic or not
    answered (neither outranks the other: the credit is unknown); ``retracted_at`` is the turn
    of an explicit withdrawal that left no tailored answer standing after it.
    """
    rows = [a for a in answers if isinstance(a.get('turn'), int)]
    judge_negative = {a['turn'] for a in rows if a.get('source') == 'judge'
                      and a.get('fit') in ('generic', 'not_answered')}
    tailored = sorted((a for a in rows if a.get('fit') == 'tailored' and _behaviour_basis(a)),
                      key=lambda a: a['turn'])
    disputed = {a['turn'] for a in tailored
                if a.get('source') != 'judge' and a['turn'] in judge_negative}
    standing = [a for a in tailored if a['turn'] not in disputed]
    withdrawals = [a['turn'] for a in rows if a.get('retracts') and a.get('fit') != 'tailored'
                   and _behaviour_basis(a)]
    retracted_at = None
    if withdrawals:
        last = max(withdrawals)
        withdrawn = [a for a in tailored if a['turn'] < last]
        standing = [a for a in standing if a['turn'] > last]
        if withdrawn and not standing:
            retracted_at = last
    return standing, disputed, retracted_at


def _reading_source(answers, turn) -> str:
    """'judge' when only an applied judge reading made ``turn`` tailored, else 'rule'."""
    rule = any(a.get('turn') == turn and a.get('fit') == 'tailored' and a.get('source') != 'judge'
               for a in answers)
    judge = any(a.get('turn') == turn and a.get('fit') == 'tailored' and a.get('source') == 'judge'
                and a.get('behavior_applied') for a in answers)
    return 'judge' if judge and not rule else 'rule'


def _standing(mine, resolution) -> dict | None:
    """The objection summary's answer: the position that stands at the end of the call.

    A tailored answer stands unless it was withdrawn later (then the withdrawal, generic, is the
    final position) or the judge disputed every tailored reading (unknown). A resolution names
    its answer turn and takes its source from that turn's evidence. Report-only judge answers
    never decide it.
    """
    standing, disputed, retracted_at = _tailored_standing(mine)
    if resolution is not None:
        turn = resolution.get('answer_turn')
        if (turn is not None and turn not in disputed
                and (retracted_at is None or turn > retracted_at)):
            return dict(fit='tailored', source=_reading_source(mine, turn), turn=turn)
    if standing:
        hit = standing[0]
        return dict(fit='tailored', source='judge' if hit.get('source') == 'judge' else 'rule',
                    turn=hit['turn'])
    if retracted_at is not None:
        return dict(fit='generic', source='rule', turn=retracted_at)
    if disputed:
        return dict(fit='unknown', source=None, turn=None)
    for fit in ('generic', 'not_answered'):
        hit = next((a for a in mine if a.get('fit') == fit and _behaviour_basis(a)), None)
        if hit is not None:
            return dict(fit=fit, source='judge' if hit.get('source') == 'judge' else 'rule',
                        turn=hit.get('turn'))
    return None


def _repair_intervals(events: list, bump) -> None:
    """Keep each event inside its stage interval (API parser rule); drop index, never clocks.

    A boundary or event whose transcript index would contradict the interval keeps its clock
    and loses only its index (seek degrades gracefully). An event whose R lies outside its
    source stage is dropped and counted: it cannot be placed truthfully.
    """
    intervals: dict[str, list] = {}
    for event in events:
        if event['kind'] == 'stage_entered':
            intervals[event['stage_id']] = [event, None]
        elif event['kind'] == 'stage_exited' and event['stage_id'] in intervals:
            intervals[event['stage_id']][1] = event
    drop = []
    for event in events:
        if event['kind'] in ('stage_entered', 'stage_exited'):
            continue
        interval = intervals.get(event['stage_id'])
        if interval is None:
            drop.append(event)
            continue
        start, end = interval
        if event['r_sec'] < start['r_sec'] or (end is not None and event['r_sec'] > end['r_sec']):
            drop.append(event)
            continue
        index = event['turn_index']
        if index is None:
            continue
        if start['turn_index'] is not None and index < start['turn_index']:
            start['turn_index'] = None
            bump('boundary_index_dropped')
        if end is not None and end['turn_index'] is not None and index > end['turn_index']:
            end['turn_index'] = None
            bump('boundary_index_dropped')
    for event in drop:
        events.remove(event)
        bump('out_of_stage_event')
    # A stage entered must not precede the previous exit's index.
    previous_exit = None
    for event in events:
        if event['kind'] == 'stage_exited':
            previous_exit = event
        elif event['kind'] == 'stage_entered' and previous_exit is not None:
            a, b = event['turn_index'], previous_exit['turn_index']
            if a is not None and b is not None and a < b:
                event['turn_index'] = None
                bump('boundary_index_dropped')


def staged_map_failures(call_map) -> list:
    """Map-only staged administration codes (mirrors app/api/src/lib/r1/staged-gate.ts).

    The API adds the transcript checks (references, audible learner price, reveals).
    """
    failures = []
    if call_map is None:
        return ['staged_map_missing']
    if call_map.get('truncated'):
        failures.append('staged_map_truncated')
    entered = {e['stage_id'] for e in call_map.get('events') or () if e['kind'] == 'stage_entered'}
    for stage in STAGE_ORDER[:5]:
        if stage not in entered:
            failures.append('stage_missing:' + stage)
    delivered = {m['move_id'] for m in call_map.get('moves') or () if m.get('delivered_r') is not None}
    for family, _, _ in STAGED_FAMILIES:
        if not {family + '-' + part for part in (
                ('ANCHOR', 'COUNTER') if family == 'F1' else ('PRIMARY', 'PUSH'))} <= delivered:
            failures.append('stage_delivery_missing:' + family.lower())
    for move in call_map.get('moves') or ():
        if move.get('delivered_r') is not None and move['delivered_r'] - move['deadline_r'] > 60:
            code = ('counter_slip' if move['move_id'] == 'F1-COUNTER'
                    else 'family_slip:' + move['family_id'].lower())
            if code not in failures:
                failures.append(code)
    return failures
