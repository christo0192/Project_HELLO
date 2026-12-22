"""Slice S3 (design v3 sections 5.3 and 5.4): the phase vocabulary of the structured Lexy bots.

Two halves:

* ``TestRolePlayPhasesUnchanged`` is a frozen snapshot of ``r1_phases`` as it is on main at
  e0c0565e8, written out literally below (every phase and its value, every allowed edge, every
  transcript label, which phases a disconnect or a media pause may interrupt, the exported
  constants and the private phase sets).  It passes before the change and must pass after it:
  the role-play must behave exactly as today.  The only additions it tolerates are the three
  structured phases, and the only old phases allowed to gain an edge into them are OPENING and
  the two resuming pauses (design 5.3: "its old phases gain only edges it never takes").
* ``TestStructuredPhases`` holds the new contract: INTRO, QUALIFY and CORE with the labels and
  edges of 5.3, the shared constants of 5.4, the structured walks, and disconnect / media pause
  resuming the new phases.  Until S3 lands it fails with a clear message (it never crashes at
  import: the new names are looked up at run time).

Pure: imports only ``r1_phases`` (and through it ``r1_stages``), so it runs on bare python.
"""
from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_phases
from r1_phases import R1Phase, R1PhaseMachine

MIGRATIONS = HERE.parent / "supabase" / "migrations"

# --------------------------------------------------------------------------------------------
# Frozen snapshot of r1_phases on main e0c0565e8 (do not edit to make a change pass).
# --------------------------------------------------------------------------------------------

# Every R1Phase member, name -> value, in declaration order.
OLD_MEMBERS = (
    ("PRE_JOIN", "pre_join"),
    ("OPENING", "opening"),
    ("ICEBREAKER", "icebreaker"),
    ("TRANSITION", "transition"),
    ("ROLEPLAY", "roleplay"),
    ("ASIDE", "aside"),
    ("ROLEPLAY_EXIT", "roleplay_exit"),
    ("WRAPUP", "wrapup"),
    ("CLOSING", "closing"),
    ("FINISHING", "finishing"),
    ("PAUSED_DISCONNECTED", "paused_disconnected"),
    ("ABORTED", "aborted"),
    ("PAUSED_MEDIA", "paused_media"),
)
OLD_VALUES = frozenset(value for _, value in OLD_MEMBERS)

# Every allowed transition (as ``R1PhaseMachine.transition`` accepts it), by phase value.
OLD_EDGES = {
    "pre_join": {"opening", "finishing"},
    "opening": {"icebreaker", "closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
    "icebreaker": {"transition", "closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
    "transition": {"roleplay", "closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
    "roleplay": {
        "aside", "roleplay_exit", "closing", "finishing", "aborted", "paused_disconnected", "paused_media",
    },
    "aside": {
        "roleplay", "roleplay_exit", "closing", "finishing", "aborted", "paused_disconnected", "paused_media",
    },
    "roleplay_exit": {"wrapup", "closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
    "wrapup": {"closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
    "closing": {"finishing"},
    "finishing": set(),
    "paused_disconnected": {
        "opening", "icebreaker", "transition", "roleplay", "aside", "roleplay_exit", "wrapup",
        "closing", "finishing",
    },
    "aborted": {"finishing"},
    "paused_media": {
        "opening", "icebreaker", "transition", "roleplay", "aside", "roleplay_exit", "wrapup",
        "closing", "finishing", "aborted",
    },
}

# The ``transcript_turns.phase`` CHECK set of migration 0116 (r1_phases.TRANSCRIPT_PHASES).
OLD_TRANSCRIPT_PHASES = frozenset(
    {"opening", "icebreaker", "transition", "roleplay", "aside", "roleplay_exit", "wrapup", "closing"}
)

# ``transcript_phase()`` for each phase outside a pause (no resume target).
OLD_LABELS = {
    "pre_join": "opening",
    "opening": "opening",
    "icebreaker": "icebreaker",
    "transition": "transition",
    "roleplay": "roleplay",
    "aside": "aside",
    "roleplay_exit": "roleplay_exit",
    "wrapup": "wrapup",
    "closing": "closing",
    "finishing": "closing",
    "paused_disconnected": "closing",
    "aborted": "closing",
    "paused_media": "closing",
}
# ``transcript_phase()`` inside a resuming pause, by resume target (None = no target).
OLD_PAUSE_LABELS = {
    "paused_disconnected": {
        None: "closing",
        "pre_join": "opening",
        "opening": "opening",
        "icebreaker": "icebreaker",
        "transition": "transition",
        "roleplay": "roleplay",
        "aside": "aside",
        "roleplay_exit": "roleplay_exit",
        "wrapup": "wrapup",
        "closing": "closing",
        "finishing": "closing",
        "paused_disconnected": "closing",
        "aborted": "closing",
        "paused_media": "closing",
    },
    "paused_media": {
        None: "closing",
        "pre_join": "opening",
        "opening": "opening",
        "icebreaker": "icebreaker",
        "transition": "transition",
        "roleplay": "aside",  # she steps out of the mock call to ask for the camera
        "aside": "aside",
        "roleplay_exit": "roleplay_exit",
        "wrapup": "wrapup",
        "closing": "closing",
        "finishing": "closing",
        "paused_disconnected": "closing",
        "aborted": "closing",
        "paused_media": "closing",
    },
}

# The old phases ``begin_disconnect`` / ``begin_media_pause`` accept (both the same seven).
OLD_DISCONNECTABLE = frozenset(
    {"opening", "icebreaker", "transition", "roleplay", "aside", "roleplay_exit", "wrapup"}
)
OLD_MEDIA_PAUSABLE = OLD_DISCONNECTABLE

# Module constants and private phase sets.
OLD_CONSTANTS = {
    "ICEBREAKER_HARD_SEC": 270.0,
    "ROLEPLAY_RESUME_CAP_SEC": 1560.0,
    "ROLEPLAY_PAUSE_ALLOWANCE_SEC": 90.0,
    "ROLEPLAY_CAP_CEILING_SEC": 1755.0,
    "ROLEPLAY_CLOSE_ALLOWANCE_SEC": 15.0,
    "FORCED_CLOSE_SEC": 1920.0,
    "NORMAL_PATH_MAX_SEC": 1917,
    "MAX_AGENT_RESIDENCY_SEC": 2145,
    "ROLEPLAY_HARD_R_SEC": 1200.0,
    "ROLEPLAY_SOFT_R_SEC": 1140.0,
}
OLD_PRIVATE_SETS = {
    "_PAUSED_PHASES": {"aside", "paused_disconnected", "paused_media"},
    "_RESUMING_PAUSES": {"paused_disconnected", "paused_media"},
    "_AFTER_ROLEPLAY": {"roleplay_exit", "wrapup", "closing", "finishing", "aborted"},
}
OLD_TRANSCRIPT_ALIASES = {"pre_join": "opening", "finishing": "closing", "aborted": "closing"}

# --------------------------------------------------------------------------------------------
# The structured contract (design v3 5.3 and 5.4), by value.
# --------------------------------------------------------------------------------------------

NEW_MEMBERS = (("INTRO", "intro"), ("QUALIFY", "qualify"), ("CORE", "core"))
NEW_VALUES = frozenset(value for _, value in NEW_MEMBERS)
ROLEPLAY_ONLY = frozenset({"icebreaker", "transition", "roleplay", "aside", "roleplay_exit"})

# 5.3 "New forward edges", plus "INTRO, QUALIFY, CORE to PAUSED_MEDIA".
NEW_PHASE_EDGES = {
    "intro": {
        "qualify", "core", "wrapup", "closing", "finishing", "aborted", "paused_disconnected", "paused_media",
    },
    "qualify": {"core", "wrapup", "closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
    "core": {"wrapup", "closing", "finishing", "aborted", "paused_disconnected", "paused_media"},
}
# The only old phases that gain edges, and exactly these (OPENING to INTRO, QUALIFY, CORE;
# PAUSED_DISCONNECTED and PAUSED_MEDIA to INTRO, QUALIFY, CORE).
GAINED_EDGES = {
    "opening": set(NEW_VALUES),
    "paused_disconnected": set(NEW_VALUES),
    "paused_media": set(NEW_VALUES),
}
NEW_TRANSCRIPT_PHASES = OLD_TRANSCRIPT_PHASES | NEW_VALUES

# 5.4
LIVE_PHASES_VALUES = frozenset(
    {
        "opening", "icebreaker", "transition", "roleplay", "aside", "roleplay_exit", "wrapup",
        "intro", "qualify", "core",
    }
)
INTEGRITY_SPEAK_EXTRA_VALUES = frozenset({"intro", "qualify", "core"})
SCENE_PHASES_VALUES = frozenset(
    {"opening", "icebreaker", "transition", "wrapup", "intro", "qualify", "core"}
)

# 5.3 sequence: OPENING, INTRO (pass-through when no warm-ups), QUALIFY (skipped when no checks),
# CORE, WRAPUP, CLOSING; a confirmed gate fail skips the main interview to the closing part.
STRUCTURED_WALKS = {
    "full": ["opening", "intro", "qualify", "core", "wrapup", "closing", "finishing"],
    "no_checks": ["opening", "intro", "core", "wrapup", "closing", "finishing"],
    "intro_skipped": ["opening", "qualify", "core", "wrapup", "closing", "finishing"],
    "straight_to_core": ["opening", "core", "wrapup", "closing", "finishing"],
    "gate_fail_to_wrapup": ["opening", "intro", "qualify", "wrapup", "closing", "finishing"],
    "gate_fail_to_closing": ["opening", "intro", "qualify", "closing", "finishing"],
    "stop_in_intro": ["opening", "intro", "closing", "finishing"],
    "stop_in_core": ["opening", "intro", "qualify", "core", "closing", "finishing"],
    "system_stop_in_core": ["opening", "intro", "core", "aborted", "finishing"],
    "worker_exit_in_qualify": ["opening", "qualify", "finishing"],
    "wrapup_straight_from_intro": ["opening", "intro", "wrapup", "closing", "finishing"],
}

# Today's role-play paths (every one must stay valid and never touch a structured phase).
ROLEPLAY_WALKS = {
    "full": [
        "opening", "icebreaker", "transition", "roleplay", "aside", "roleplay", "roleplay_exit",
        "wrapup", "closing", "finishing",
    ],
    "no_show_exit": ["finishing"],
    "stop_in_opening": ["opening", "closing", "finishing"],
    "stop_in_icebreaker": ["opening", "icebreaker", "closing", "finishing"],
    "aside_ends_roleplay": ["opening", "icebreaker", "transition", "roleplay", "aside", "roleplay_exit", "wrapup",
                            "closing", "finishing"],
    "abort_in_roleplay": ["opening", "icebreaker", "transition", "roleplay", "aborted", "finishing"],
    "stop_in_roleplay": ["opening", "icebreaker", "transition", "roleplay", "closing", "finishing"],
}


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _members() -> dict[str, str]:
    return {member.name: member.value for member in R1Phase}


def _allowed(source: R1Phase) -> set[str]:
    """The targets ``transition`` accepts from ``source`` (probed, not read from the table)."""
    allowed: set[str] = set()
    for target in R1Phase:
        machine = R1PhaseMachine(_Clock())
        machine.phase = source
        try:
            machine.transition(target)
        except RuntimeError:
            continue
        allowed.add(target.value)
    return allowed


def _label(phase: R1Phase, resume: R1Phase | None) -> str:
    machine = R1PhaseMachine(_Clock())
    machine.phase = phase
    machine._resume_phase = resume
    return machine.transcript_phase()


def _accepts(phase: R1Phase, method: str) -> bool:
    machine = R1PhaseMachine(_Clock())
    machine.phase = phase
    try:
        getattr(machine, method)()
    except RuntimeError:
        return False
    return True


def _check_labels(migration_text: str) -> set[str]:
    """The labels of the last ``chk_transcript_turns_phase`` definition in a migration."""
    starts = [m.end() for m in re.finditer(r"add\s+constraint\s+chk_transcript_turns_phase", migration_text, re.I)]
    if not starts:
        return set()
    body = migration_text[starts[-1]:].split(";", 1)[0]
    return set(re.findall(r"'([a-z_]+)'", body))


def _newest_check_migration() -> Path | None:
    if not MIGRATIONS.is_dir():
        return None
    found = [
        path
        for path in sorted(MIGRATIONS.glob("*.sql"))
        if _check_labels(path.read_text(encoding="utf-8"))
    ]
    return found[-1] if found else None


class TestRolePlayPhasesUnchanged(unittest.TestCase):
    """The frozen snapshot: green on main today, green after S3."""

    def test_every_old_phase_keeps_its_name_and_value(self) -> None:
        members = _members()
        for name, value in OLD_MEMBERS:
            with self.subTest(name=name):
                self.assertIn(name, members, f"R1Phase.{name} was removed")
                self.assertEqual(members[name], value)
                self.assertIs(R1Phase(value), R1Phase[name])
        order = [member.value for member in R1Phase if member.value in OLD_VALUES]
        self.assertEqual(order, [value for _, value in OLD_MEMBERS], "old phases were reordered")

    def test_the_only_phases_added_are_the_three_structured_ones(self) -> None:
        added = {name: value for name, value in _members().items() if value not in OLD_VALUES}
        self.assertLessEqual(set(added.items()), set(NEW_MEMBERS), f"unexpected new phases: {added}")

    def test_every_old_edge_is_unchanged(self) -> None:
        for source, expected in OLD_EDGES.items():
            with self.subTest(source=source):
                allowed = _allowed(R1Phase(source))
                self.assertEqual(
                    allowed & OLD_VALUES,
                    expected,
                    f"edges between today's phases changed from {source}",
                )

    def test_old_phases_gain_edges_only_into_structured_phases_and_only_where_the_design_says(self) -> None:
        for source in OLD_EDGES:
            with self.subTest(source=source):
                gained = _allowed(R1Phase(source)) - OLD_VALUES
                self.assertLessEqual(
                    gained,
                    GAINED_EDGES.get(source, set()),
                    f"{source} gained an edge the design does not state",
                )

    def test_no_role_play_phase_leads_into_a_structured_phase(self) -> None:
        for source in sorted(ROLEPLAY_ONLY | {"pre_join", "wrapup", "closing", "finishing", "aborted"}):
            with self.subTest(source=source):
                self.assertEqual(_allowed(R1Phase(source)) & NEW_VALUES, set())

    def test_transcript_labels_keep_every_old_label(self) -> None:
        labels = set(r1_phases.TRANSCRIPT_PHASES)
        self.assertLessEqual(OLD_TRANSCRIPT_PHASES, labels)
        self.assertLessEqual(labels - OLD_TRANSCRIPT_PHASES, set(NEW_VALUES))

    def test_old_phases_keep_their_transcript_label(self) -> None:
        for value, expected in OLD_LABELS.items():
            with self.subTest(phase=value):
                self.assertEqual(_label(R1Phase(value), None), expected)

    def test_pauses_keep_their_transcript_label_for_every_old_resume_target(self) -> None:
        for pause, table in OLD_PAUSE_LABELS.items():
            for resume, expected in table.items():
                with self.subTest(pause=pause, resume=resume):
                    target = None if resume is None else R1Phase(resume)
                    self.assertEqual(_label(R1Phase(pause), target), expected)

    def test_disconnect_and_media_pause_accept_the_same_old_phases(self) -> None:
        for value in OLD_VALUES:
            with self.subTest(phase=value):
                self.assertEqual(_accepts(R1Phase(value), "begin_disconnect"), value in OLD_DISCONNECTABLE)
                self.assertEqual(_accepts(R1Phase(value), "begin_media_pause"), value in OLD_MEDIA_PAUSABLE)

    def test_disconnect_and_media_pause_resume_each_old_live_phase(self) -> None:
        for value in sorted(OLD_DISCONNECTABLE):
            phase = R1Phase(value)
            with self.subTest(phase=value, pause="disconnect"):
                machine = R1PhaseMachine(_Clock())
                machine.phase = phase
                machine.begin_disconnect()
                self.assertIs(machine.phase, R1Phase.PAUSED_DISCONNECTED)
                self.assertIs(machine.resume_phase, phase)
                self.assertEqual(machine.transcript_phase(), OLD_PAUSE_LABELS["paused_disconnected"][value])
                self.assertIs(machine.rejoin(), phase)
            with self.subTest(phase=value, pause="media"):
                machine = R1PhaseMachine(_Clock())
                machine.phase = phase
                machine.begin_media_pause()
                self.assertIs(machine.phase, R1Phase.PAUSED_MEDIA)
                self.assertIs(machine.resume_phase, phase)
                self.assertEqual(machine.transcript_phase(), OLD_PAUSE_LABELS["paused_media"][value])
                self.assertIs(machine.end_media_pause(), phase)

    def test_constants_keep_their_values(self) -> None:
        for name, expected in OLD_CONSTANTS.items():
            with self.subTest(name=name):
                self.assertTrue(hasattr(r1_phases, name), f"r1_phases.{name} was removed")
                self.assertEqual(getattr(r1_phases, name), expected)

    def test_private_phase_sets_keep_their_members(self) -> None:
        for name, expected in OLD_PRIVATE_SETS.items():
            with self.subTest(name=name):
                value = getattr(r1_phases, name, None)
                self.assertIsNotNone(value, f"r1_phases.{name} was removed")
                self.assertEqual({phase.value for phase in value}, expected)
        aliases = getattr(r1_phases, "_TRANSCRIPT_PHASE_ALIASES", None)
        self.assertIsNotNone(aliases)
        self.assertEqual({phase.value: label for phase, label in aliases.items()}, OLD_TRANSCRIPT_ALIASES)
        pausable = getattr(r1_phases, "_MEDIA_PAUSABLE", None)
        self.assertIsNotNone(pausable)
        values = {phase.value for phase in pausable}
        self.assertLessEqual(set(OLD_MEDIA_PAUSABLE), values)
        self.assertLessEqual(values - OLD_MEDIA_PAUSABLE, set(NEW_VALUES))

    def test_every_role_play_walk_is_valid_and_never_visits_a_structured_phase(self) -> None:
        for name, walk in ROLEPLAY_WALKS.items():
            with self.subTest(walk=name):
                clock = _Clock()
                machine = R1PhaseMachine(clock)
                for value in walk:
                    machine.transition(R1Phase(value))
                    clock.advance(10)
                    self.assertNotIn(machine.phase.value, NEW_VALUES)
                    self.assertEqual(machine.transcript_phase(), OLD_LABELS[value])
                self.assertIs(machine.phase, R1Phase.FINISHING)
                self.assertEqual(machine.roleplay_entered, "roleplay" in walk)

    def test_a_role_play_with_a_disconnect_and_a_media_pause_in_every_live_phase(self) -> None:
        clock = _Clock()
        machine = R1PhaseMachine(clock)
        for value in ("opening", "icebreaker", "transition", "roleplay", "aside", "roleplay", "roleplay_exit", "wrapup"):
            machine.transition(R1Phase(value))
            clock.advance(5)
            machine.begin_disconnect()
            clock.advance(5)
            self.assertEqual(machine.transcript_phase(), OLD_PAUSE_LABELS["paused_disconnected"][value])
            self.assertEqual(machine.rejoin().value, value)
            machine.begin_media_pause()
            clock.advance(5)
            self.assertEqual(machine.transcript_phase(), OLD_PAUSE_LABELS["paused_media"][value])
            self.assertEqual(machine.end_media_pause().value, value)
        machine.transition(R1Phase.CLOSING)
        machine.transition(R1Phase.FINISHING)
        self.assertTrue(machine.roleplay_finished)

    def test_the_snapshot_matches_the_0116_check(self) -> None:
        migration = MIGRATIONS / "0116_r1_shared_session_fields.sql"
        if not migration.exists():
            self.skipTest("migration 0116 is not part of this checkout")
        self.assertEqual(_check_labels(migration.read_text(encoding="utf-8")), set(OLD_TRANSCRIPT_PHASES))


class TestStructuredPhases(unittest.TestCase):
    """Design v3 5.3 and 5.4: fails until S3 lands, never crashes at import."""

    def _phase(self, value: str) -> R1Phase:
        member = next((phase for phase in R1Phase if phase.value == value), None)
        if member is None:
            self.fail(f"r1_phases.R1Phase has no {value!r} phase yet (S3, design 5.3)")
        return member

    def _constant(self, name: str):
        value = getattr(r1_phases, name, None)
        if value is None:
            self.fail(f"r1_phases.{name} is not exported yet (S3, design 5.4)")
        return value

    def test_the_three_structured_phases_exist(self) -> None:
        members = _members()
        for name, value in NEW_MEMBERS:
            with self.subTest(name=name):
                self.assertEqual(members.get(name), value, f"R1Phase.{name} = {value!r} is missing")

    def test_the_enum_is_exactly_today_plus_the_three(self) -> None:
        self.assertEqual(set(_members().items()), set(OLD_MEMBERS) | set(NEW_MEMBERS))

    def test_the_new_phases_have_exactly_the_edges_of_the_design(self) -> None:
        for source, expected in NEW_PHASE_EDGES.items():
            with self.subTest(source=source):
                self.assertEqual(_allowed(self._phase(source)), expected)

    def test_old_phases_gain_exactly_the_stated_edges_into_the_new_phases(self) -> None:
        for source in OLD_EDGES:
            with self.subTest(source=source):
                gained = _allowed(R1Phase(source)) - OLD_VALUES
                self.assertEqual(gained, GAINED_EDGES.get(source, set()))

    def test_no_new_phase_leads_into_a_role_play_only_phase(self) -> None:
        for source in NEW_PHASE_EDGES:
            with self.subTest(source=source):
                self.assertEqual(_allowed(self._phase(source)) & ROLEPLAY_ONLY, set())

    def test_transcript_phases_are_today_plus_the_three_labels(self) -> None:
        self.assertEqual(set(r1_phases.TRANSCRIPT_PHASES), set(NEW_TRANSCRIPT_PHASES))

    def test_each_new_phase_is_written_under_its_own_label(self) -> None:
        for value in sorted(NEW_VALUES):
            with self.subTest(phase=value):
                self.assertEqual(_label(self._phase(value), None), value)

    def test_a_pause_in_a_new_phase_is_written_under_that_phase(self) -> None:
        # Never "aside" (that is the mock call's own step-out) and never "closing".
        for pause in ("paused_disconnected", "paused_media"):
            for value in sorted(NEW_VALUES):
                with self.subTest(pause=pause, resume=value):
                    self.assertEqual(_label(R1Phase(pause), self._phase(value)), value)

    def test_live_phases_constant(self) -> None:
        live = self._constant("LIVE_PHASES")
        self.assertTrue(all(isinstance(phase, R1Phase) for phase in live), "LIVE_PHASES must hold R1Phase members")
        self.assertEqual({phase.value for phase in live}, set(LIVE_PHASES_VALUES))
        self.assertIsInstance(live, frozenset)

    def test_integrity_speak_extra_constant(self) -> None:
        # A set of phases, or a mapping keyed by them (r1_meet_integrity maps them to SPOKEN_RULES).
        extra = self._constant("INTEGRITY_SPEAK_EXTRA")
        keys = list(extra)
        self.assertTrue(all(isinstance(phase, R1Phase) for phase in keys))
        self.assertEqual({phase.value for phase in keys}, set(INTEGRITY_SPEAK_EXTRA_VALUES))

    def test_scene_phases_constant(self) -> None:
        scene = self._constant("SCENE_PHASES")
        self.assertTrue(all(isinstance(phase, R1Phase) for phase in scene))
        self.assertEqual({phase.value for phase in scene}, set(SCENE_PHASES_VALUES))
        self.assertIsInstance(scene, frozenset)

    def test_disconnect_and_media_pause_accept_exactly_the_live_phases(self) -> None:
        for phase in R1Phase:
            with self.subTest(phase=phase.value):
                self.assertEqual(_accepts(phase, "begin_disconnect"), phase.value in LIVE_PHASES_VALUES)
                self.assertEqual(_accepts(phase, "begin_media_pause"), phase.value in LIVE_PHASES_VALUES)
        for value in NEW_VALUES:  # the loop above is silent when the phases are missing
            self._phase(value)

    def test_media_pausable_set_is_the_live_phase_constant(self) -> None:
        live = self._constant("LIVE_PHASES")
        self.assertEqual(set(getattr(r1_phases, "_MEDIA_PAUSABLE", set())), set(live))

    def test_every_structured_walk_is_valid_and_never_enters_the_role_play(self) -> None:
        for name, walk in STRUCTURED_WALKS.items():
            with self.subTest(walk=name):
                clock = _Clock()
                machine = R1PhaseMachine(clock)
                labels = []
                for value in walk:
                    machine.transition(self._phase(value))
                    clock.advance(30)
                    labels.append(machine.transcript_phase())
                    self.assertNotIn(machine.phase.value, ROLEPLAY_ONLY)
                expected = [OLD_LABELS.get(value, value) for value in walk]
                self.assertEqual(labels, expected)
                self.assertFalse(machine.roleplay_entered)
                self.assertFalse(machine.roleplay_finished)
                self.assertEqual(machine.roleplay_elapsed, 0.0)

    def test_a_disconnect_in_each_new_phase_resumes_it(self) -> None:
        for value in sorted(NEW_VALUES):
            with self.subTest(phase=value):
                clock = _Clock()
                machine = R1PhaseMachine(clock)
                machine.transition(R1Phase.OPENING)
                machine.transition(self._phase(value))
                clock.advance(40)
                machine.begin_disconnect()
                self.assertIs(machine.phase, R1Phase.PAUSED_DISCONNECTED)
                self.assertIs(machine.resume_phase, self._phase(value))
                self.assertEqual(machine.transcript_phase(), value)
                clock.advance(60)
                self.assertIs(machine.rejoin(), self._phase(value))
                self.assertIs(machine.phase, self._phase(value))
                self.assertIsNone(machine.resume_phase)
                self.assertFalse(machine.roleplay_entered)

    def test_a_media_pause_in_each_new_phase_resumes_it_and_stops_the_session_clock(self) -> None:
        for value in sorted(NEW_VALUES):
            with self.subTest(phase=value):
                clock = _Clock()
                machine = R1PhaseMachine(clock)
                machine.transition(R1Phase.OPENING)
                clock.advance(20)
                machine.transition(self._phase(value))
                clock.advance(40)
                before = machine.session_clock
                machine.begin_media_pause()
                self.assertIs(machine.phase, R1Phase.PAUSED_MEDIA)
                self.assertIs(machine.resume_phase, self._phase(value))
                self.assertEqual(machine.transcript_phase(), value)
                clock.advance(240)  # a 4-minute camera pause
                self.assertEqual(machine.session_clock, before)
                self.assertIs(machine.end_media_pause(), self._phase(value))
                self.assertEqual(machine.session_clock, before)
                self.assertEqual(machine.media_paused_seconds, 240)
                self.assertEqual(machine.phase_elapsed(self._phase(value)), 40)

    def test_a_pause_in_a_new_phase_can_still_end_the_interview(self) -> None:
        for value in sorted(NEW_VALUES):
            for pause, exits in (
                ("begin_disconnect", ("closing", "finishing")),
                ("begin_media_pause", ("closing", "finishing", "aborted")),
            ):
                for exit_value in exits:
                    with self.subTest(phase=value, pause=pause, exit=exit_value):
                        machine = R1PhaseMachine(_Clock())
                        machine.transition(R1Phase.OPENING)
                        machine.transition(self._phase(value))
                        getattr(machine, pause)()
                        machine.transition(R1Phase(exit_value))
                        self.assertIsNone(machine.resume_phase)

    def test_the_newest_transcript_check_has_the_new_labels(self) -> None:
        # Slice S1's phases migration swaps the CHECK; S3 merges after S1 (design 9).
        newest = _newest_check_migration()
        if newest is None:
            self.skipTest("no migration defines chk_transcript_turns_phase in this checkout")
        labels = _check_labels(newest.read_text(encoding="utf-8"))
        self.assertEqual(labels, set(NEW_TRANSCRIPT_PHASES), f"{newest.name} CHECK")
        self.assertEqual(set(r1_phases.TRANSCRIPT_PHASES), labels, f"TRANSCRIPT_PHASES vs {newest.name}")


if __name__ == "__main__":
    unittest.main()
