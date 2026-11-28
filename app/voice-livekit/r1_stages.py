"""Pure staged contracts. S02 defines profiles; S03 owns the stage director.

No environment, session or content-engine imports. Selecting a profile here does
not change admission, phase clocks or production residency.
"""
from dataclasses import dataclass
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
