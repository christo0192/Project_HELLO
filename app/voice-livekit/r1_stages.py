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
        delivery = self.delivered.get(move_id)
        return (delivery is not None
                and self._last_opportunity_turn > delivery['response_after_turn'])

    @property
    def depth_exhausted(self) -> bool:
        limits = DEPTH_LIMITS.get(self.family_id)
        return bool(limits and self.opportunities >= limits[1])

    def _event(self, kind: str, r_sec: float, turn: int, **data):
        self.events.append(dict(kind=kind, stage_id=self.stage_id, r_sec=r_sec, turn=turn, **data))

    def _advance(self, r_sec: float, turn: int, reason: str):
        missing = [m for m, _ in self.schedule[self.index].move_deadlines if m not in self.delivered]
        self.missing_moves.extend(missing)
        self._event('stage_exited', r_sec, turn, exit_reason=reason, missing_moves=missing)
        self.index += 1
        self.opportunities = 0
        self._last_spoken_turn = -1
        self._exit_pending = None
        self._exit_spoken_turn = None
        self._event('stage_entered', r_sec, turn)

    def exit_on_outcome(self, r_sec: float, *, turn: int):
        """S05: a spoken enrolment outcome plus the candidate's reply ends the decision stage."""
        if self.index == 4:
            self._advance(r_sec, turn, 'semantic')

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
        if not substantive:
            return
        self._substantive_turns += 1
        self.explored_facts.update(explored_facts)
        if self._last_spoken_turn >= 0 and turn > self._last_spoken_turn:
            if not self._price_now and self._opportunity_spoken_turn != self._last_spoken_turn:
                self.opportunities += 1
                self._opportunity_spoken_turn = self._last_spoken_turn
            self._last_opportunity_turn = turn
        if self.index == 0:
            if {'domain', 'motivation'} <= self.discovery_spoken and len(self.explored_facts) >= 2 and linked:
                self._exit_pending = 'semantic'
        elif self.index < 4:
            moves = self.schedule[self.index].move_deadlines
            test = self.delivered.get(moves[-1][0])
            if (test and self.response_after(moves[-1][0]) and tailored
                    and self.opportunities >= DEPTH_LIMITS[self.family_id][0]):
                self._exit_pending = 'semantic'
            elif self.depth_exhausted:
                self._exit_pending = 'budget'

    def next_intent(self, r_sec: float, *, turn: int) -> StageIntent:
        self.tick(r_sec, turn=turn)
        moves = self.schedule[self.index].move_deadlines
        owed = next((m for m, _ in moves if m not in self.delivered), None)
        if (self._price_now and self._last_park_opportunity is None
                and not (owed and self._parking_attempted)):
            self._parking_attempted = True
            return StageIntent(self.stage_id, line_id='ST-PRICE-PARK')
        if self._exit_pending:
            return StageIntent(self.stage_id, line_id='ST-ACK' if self._exit_pending == 'semantic' else 'ST-UNRESOLVED')
        # Every owed surface/test outranks repeat parking, even after repeated price asks.
        if owed:
            return StageIntent(self.stage_id, move_id=owed)
        if self.index == 4 and r_sec >= 1320 * max(0, self.budget_sec - 60) / 1440 and not self._time_cue_spoken:
            return StageIntent(self.stage_id, line_id='ST-TIME-CUE')
        if self.index == 4 and self.depth_exhausted:
            return StageIntent(self.stage_id, line_id='ST-FINISH')
        if (self._price_now and self._last_park_opportunity is not None
                and self._substantive_turns - self._last_park_opportunity >= 2):
            return StageIntent(self.stage_id, line_id='ST-PRICE-PARK-AGAIN')
        return StageIntent(self.stage_id, line_id='ST-FINISH' if self.index == 5 else 'ST-INVITE')

    def record_spoken(self, intent_id: str, r_sec: float, *, turn: int, complete: bool = True):
        if not complete:
            return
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
        if intent_id in ('ST-ACK', 'ST-UNRESOLVED') and self._exit_pending:
            self._exit_spoken_turn = max(turn, self._last_observed_turn)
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
            pending_enrol_ask_turn=self.pending_enrol_ask_turn))
