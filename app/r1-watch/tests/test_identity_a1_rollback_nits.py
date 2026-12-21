"""Independent tests of the two after-rollback fixes (commits 76a3535e4 and 2ddad0e92).

FIX 1: ``IdentityHub.force_today`` (the fallback when ``stop_live`` raised) ends an open live episode
as ``superseded`` and ``CallPipeline._rollback_identity`` emits those ends once the live extras are
dropped. FIX 2: the final identity object (all ``unknown``, ``tmpl`` off) counts as sent only when a
post that carried it came back ``ok``.

Written against the code as it stands, by a tester who did not write the fixes. Synthetic calls only
(fake codec, fake embedders, exact test voices). The session tests run on an event loop with a
virtual clock (``VirtualLoop``): no test waits on the wall clock.
"""

from __future__ import annotations

import asyncio
import json
import random
import re
import selectors
from dataclasses import replace
from typing import Any

import pytest
from test_identity_a1_hub import A_HZ, B_HZ, Call, ends, locked_call, open_by_lips, starts
from test_identity_a1_pipeline import BLOCK, Part, call, drive, pipe_for, presence_identities, shape
from test_identity_a1_review import SCENE, _raise_on_stop, make, session
from test_presence_independent import API_KEYS

from r1_watch import continuity as ct
from r1_watch.api_client import ApiResponse
from r1_watch.pipeline import LIVE_ERRORS_MAX, CallPipeline, FlagOut
from r1_watch.presence import PRESENCE_HEARTBEAT_S, PRESENCE_POST_TIMEOUT_S, IdentityState, PresenceOut, PresenceState
from r1_watch.rules import RuleEvent

# ── shared bits ──────────────────────────────────────────────────────────────────────────────────


def _boom(*_a: Any, **_k: Any) -> Any:
    raise RuntimeError("injected")


def _open_spans(tl: ct.Timeline) -> list[list[int | None]]:
    return [sp for sp in tl.episodes if sp[1] is None]


def _both_open() -> Call:
    """The candidate locks, then someone else sits down silent (the live face episode opens on 3
    bad checks) and speaks (the live voice episode opens through the fast corroborated path)."""
    c = locked_call()
    assert starts(c.run(12, who=2), "face_mismatch")
    assert starts(c.run(8.5, hz=B_HZ, who=2), "voice_mismatch")
    h = c.h
    assert h.live and h.voice_rule is not None and h.voice_rule.open is not None
    assert h.face_rule is not None and h.face_rule.open is not None
    assert _open_spans(h.voice_tl) and _open_spans(h.face_tl)
    return c


def _ends_shape(out: list[Any]) -> list[tuple[str, str, int | None, dict[str, object]]]:
    return [(e.kind, e.episode.rule_id, e.episode.ended_ms, dict(e.episode.measured)) for e in out]


# ── FIX 1, the hub: force_today ends what is open ────────────────────────────────────────────────


def test_force_today_ends_an_open_live_voice_and_face_episode_as_superseded() -> None:
    c = _both_open()
    h = c.h
    out = h.force_today(c.t)
    assert sorted((e.kind, e.episode.rule_id) for e in out) == [("end", "face_mismatch"), ("end", "voice_mismatch")]
    for e in out:
        m = e.episode.measured
        assert m["ended_by"] == "superseded" and e.episode.ended_ms == c.t
        assert {"other_modality", "other_checks", "other_ok_ratio"} <= set(m)
    # the episodes are no longer open and no span is left open in either timeline
    assert h.voice_rule is not None and h.voice_rule.open is None
    assert h.face_rule is not None and h.face_rule.open is None
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == []
    # today's rules are in place
    assert h.live is False and not isinstance(h.voice_rule, ct.LiveVoiceRule) and h.face_rule._clear is None
    # nothing is ended twice
    assert h.force_today(c.t + 1_000) == []


def test_force_today_ends_the_episodes_exactly_as_stop_live_would() -> None:
    a, b = _both_open(), _both_open()
    assert a.t == b.t
    assert _ends_shape(a.h.force_today(a.t)) == _ends_shape(b.h.stop_live(b.t))
    assert a.h.voice_tl.episodes == b.h.voice_tl.episodes and a.h.face_tl.episodes == b.h.face_tl.episodes


# ── ac5a9bd55: force_today is a hard, idempotent close; every step made to fail ───────────────────

_OTHER = ("other_modality", "other_checks", "other_ok_ratio")


class Faults:
    """Named failure points of the rollback on one hub. ``always``: the step raises on every call;
    ``once[name] = k``: it raises on its (k+1)-th call from now, once."""

    def __init__(self, h: ct.IdentityHub, monkeypatch: pytest.MonkeyPatch) -> None:
        self.always: set[str] = set()
        self.once: dict[str, int] = {}

        def gate(name: str, fn: Any) -> Any:
            def wrapped(*a: Any, **k: Any) -> Any:
                self.hit(name)
                return fn(*a, **k)

            return wrapped

        assert h.voice_rule is not None and h.face_rule is not None
        monkeypatch.setattr(h.voice_rule, "close", gate("voice_close", h.voice_rule.close))
        monkeypatch.setattr(h.face_rule, "close", gate("face_close", h.face_rule.close))
        monkeypatch.setattr(h, "_fuse_events", gate("fuse_events", h._fuse_events))
        monkeypatch.setattr(h, "_new_voice_rule", gate("rebuild", h._new_voice_rule))
        monkeypatch.setattr(h, "_hand_out_kept", gate("kept", h._hand_out_kept))
        monkeypatch.setattr(ct, "fuse", gate("fuse", ct.fuse))
        monkeypatch.setattr(ct.Timeline, "close_all", gate("close_all", ct.Timeline.close_all))

    def hit(self, name: str) -> None:
        if name in self.always:
            raise RuntimeError(name)
        if name in self.once:
            if self.once[name] == 0:
                del self.once[name]
                raise RuntimeError(name)
            self.once[name] -= 1


#: where ``stop_live`` fails: before any close, after the first of two, while fusing the first or
#: the second end, and rebuilding today's rules (after ``live`` went off)
STOP_POINTS = {
    "voice_close": ("voice_close", 0),
    "face_close": ("face_close", 0),
    "fuse_voice": ("fuse_events", 0),
    "fuse_face": ("fuse_events", 1),
    "rebuild": ("rebuild", 0),
}
#: what fails, at every call, inside ``force_today`` afterwards
FT_FAULTS: dict[str, set[str]] = {
    "none": set(),
    "close": {"voice_close", "face_close"},
    "fuse": {"fuse"},
    "close_all": {"close_all"},
    "rebuild": {"rebuild"},
    "all": {"kept", "voice_close", "face_close", "fuse", "close_all", "rebuild"},
}


def _rule_state(rule: Any) -> Any:
    """A rule by what it is and holds (a second ``force_today`` makes fresh but equal rule objects)."""
    return None if rule is None else (type(rule).__name__, rule.open, getattr(rule, "_clear", None))


def _snapshot(h: ct.IdentityHub) -> Any:
    return (
        [list(x) for x in h.voice_tl.episodes],
        [list(x) for x in h.face_tl.episodes],
        _rule_state(h.voice_rule),
        _rule_state(h.face_rule),
        h.live,
        list(h._stop_closed),
    )


def _check_ends(h: ct.IdentityHub, out: list[Any], fused: bool) -> None:
    """Every end once, ``superseded``; the cross-modality trio all there (recomputed for the whole
    span) or all absent, never one or two of the three and never the start's."""
    keys = [(e.episode.rule_id, e.episode.detection_id) for e in out]
    assert len(set(keys)) == len(keys), keys
    for e in out:
        ep = e.episode
        assert e.kind == "end" and ep.measured["ended_by"] == "superseded" and ep.ended_ms is not None
        present = [k for k in _OTHER if k in ep.measured]
        assert present in ([], list(_OTHER)), present
        if fused:
            assert present == list(_OTHER)
            other = h.face_tl if ep.rule_id == "voice_mismatch" else h.voice_tl
            assert ep.measured["other_checks"] == len(other.between(ep.started_ms, ep.ended_ms))
        else:
            assert present == []


@pytest.mark.parametrize("ft", list(FT_FAULTS))
@pytest.mark.parametrize("stop", list(STOP_POINTS))
def test_the_fallback_holds_its_invariants_whichever_step_fails(stop: str, ft: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """``stop_live`` fails at ``stop``; then ``ft`` fails at every call inside ``force_today``.
    Nothing propagates; every end comes once; no span stays open (unless closing spans is the very
    step that fails); today's rules or None; a second ``force_today`` and the call's end add nothing.
    ``all`` (3c): every step at once still returns a list, raises nothing and leaves no rules."""
    c = _both_open()
    h = c.h
    f = Faults(h, monkeypatch)
    name, nth = STOP_POINTS[stop]
    f.once[name] = nth
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    f.always = set(FT_FAULTS[ft])
    out = h.force_today(c.t)  # must not raise
    assert isinstance(out, list) and h.live is False
    if ft == "all":
        assert h.voice_rule is None and h.face_rule is None
        return
    _check_ends(h, out, fused=ft != "fuse")
    # 675af2e01: a rule whose own close raises is ended by hand, so both ends always come out
    assert sorted(e.episode.rule_id for e in out) == ["face_mismatch", "voice_mismatch"]
    if ft != "close_all":
        assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == []
    if ft == "rebuild":
        assert h.voice_rule is None and h.face_rule is None
    else:
        assert isinstance(h.voice_rule, ct.VoiceMismatchRule) and not isinstance(h.voice_rule, ct.LiveVoiceRule)
        assert isinstance(h.face_rule, ct.FaceMismatchRule) and h.face_rule._clear is None
        assert h.voice_rule.open is None and h.face_rule.open is None
    assert h._stop_closed == []
    # (3a) a second call returns nothing and changes nothing; the call's end adds no end either
    before = _snapshot(h)
    assert h.force_today(c.t + 1_000) == []
    assert _snapshot(h) == before
    f.always = set()
    done = {e.episode.detection_id for e in out}
    assert not [e for e in h.finish(c.t + 2_000) if isinstance(e, RuleEvent) and e.episode.detection_id in done]


def test_force_today_twice_after_a_clean_stop_returns_nothing_and_changes_nothing() -> None:
    c = _both_open()
    h = c.h
    assert len(h.stop_live(c.t)) == 2
    before = _snapshot(h)
    assert h.force_today(c.t + 1_000) == [] and h.force_today(c.t + 2_000) == []
    assert _snapshot(h) == before and h._stop_closed == []


@pytest.mark.parametrize("stop", ["face_close", "fuse_voice", "fuse_face", "rebuild"])
def test_a_failed_stop_then_a_clean_second_stop_hands_out_every_end_once(stop: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """(3b) ``stop_live`` raises after closing something; a SECOND ``stop_live`` succeeds: the first
    attempt's kept ends come out of that clean return, each once, with no span left open.
    ``rebuild`` (the attempt raised after ``live`` went off) was found failing on ec8ccec3f: the second
    ``stop_live`` returned ``[]`` at its ``live`` guard; 675af2e01 settles the kept ends there too."""
    c = _both_open()
    h = c.h
    f = Faults(h, monkeypatch)
    name, nth = STOP_POINTS[stop]
    f.once[name] = nth
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    assert h._stop_closed, "the first attempt kept nothing"
    out = h.stop_live(c.t)
    assert sorted(e.episode.rule_id for e in out) == ["face_mismatch", "voice_mismatch"], stop
    _check_ends(h, out, fused=True)
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == [] and h._stop_closed == []
    assert h.force_today(c.t + 1_000) == []


@pytest.mark.parametrize("stop", ["voice_close", "fuse_voice", "rebuild"])
def test_after_a_double_fault_a_later_face_episode_does_not_read_differs(stop: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """The original defect, asserted directly: after the fallback, someone else sits down silent
    until today's face rule opens; the voice side has ended, so it never reads ``differs``."""
    c = locked_call()
    open_by_lips(c)
    h = c.h
    f = Faults(h, monkeypatch)
    name, nth = STOP_POINTS[stop]
    f.once[name] = nth
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    assert len(h.force_today(c.t)) == 1
    c.run(5)
    got = starts(c.run(60, who=2), "face_mismatch")
    assert got, "today's face rule never opened"
    assert got[0].episode.measured["other_modality"] != "differs"


# (3d) seeded random calls: episodes of every kind, one failure at a random step

SEGMENTS: list[dict[str, Any]] = [
    {"hz": A_HZ},
    {"hz": B_HZ, "lips": "still"},
    {"who": 2},
    {"hz": B_HZ, "who": 2},
    {"hz": B_HZ, "faces": 2},
    {},
]


def _one_end_each(seen: dict[str, list[str]]) -> None:
    for det, kinds in seen.items():
        opened = sum(k in ("start", "complete") for k in kinds)
        ended = sum(k in ("end", "complete") for k in kinds)
        assert (opened, ended) == (1, 1), (det, kinds)


def _ledger(events: list[Any]) -> dict[str, list[str]]:
    seen: dict[str, list[str]] = {}
    for e in events:
        if isinstance(e, (RuleEvent, FlagOut)) and e.episode.rule_id in ("voice_mismatch", "face_mismatch"):
            seen.setdefault(e.episode.detection_id, []).append(e.kind)
    return seen


@pytest.mark.parametrize("seed", range(10))
def test_random_calls_with_one_failure_end_every_episode_once(seed: int, monkeypatch: pytest.MonkeyPatch) -> None:
    rng = random.Random(seed)
    c = locked_call()
    for _ in range(rng.randint(2, 5)):
        c.run(rng.choice([4, 8, 12, 16]), **rng.choice(SEGMENTS))
    h = c.h
    f = Faults(h, monkeypatch)
    name, nth = STOP_POINTS[rng.choice(list(STOP_POINTS))]
    f.once[name] = nth
    rolled: list[Any] = []
    try:
        rolled += h.stop_live(c.t)
    except RuntimeError:
        f.always = {rng.choice(["fuse", "rebuild", "none"])}
        rolled += h.force_today(c.t)
    f.always = set()
    f.once.clear()
    for _ in range(rng.randint(1, 3)):
        c.run(rng.choice([10, 20, 45]), **rng.choice(SEGMENTS))
    events = [*c.out, *rolled, *h.finish(c.t)]
    _one_end_each(_ledger(events))
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == []


PIPE_PARTS: list[dict[str, Any]] = [
    {"hz": 330.0, "lips": "still"},
    {"who": 2},
    {"who": 2, "hz": 330.0},
    {"faces": 2, "hz": 330.0},
    {"talk": False},
    {},
]


@pytest.mark.parametrize("seed", range(3))
def test_random_pipeline_calls_with_one_failure_put_one_end_per_flag_on_the_wire(seed: int, monkeypatch: pytest.MonkeyPatch) -> None:
    rng = random.Random(1000 + seed)
    parts = [Part(0, 120)]
    t = 120.0
    while t < 260:
        d = float(rng.choice([10, 15, 20, 30]))
        parts.append(Part(t, t + d, **rng.choice(PIPE_PARTS)))
        t += d
    at = rng.choice([135.0, 150.0, 170.0])
    pipe, outs = make("on")
    drive(pipe, call(pipe.bind.recall_bot_id, parts, seconds=at, bot_audio=True))
    h = pipe.identity
    f = Faults(h, monkeypatch)
    name, nth = STOP_POINTS[rng.choice(list(STOP_POINTS))]
    f.once[name] = nth
    if rng.random() < 0.5:
        pipe._rollback_identity()  # the 3-failures path, the block still bound
    else:
        pipe.update_bind(replace(pipe.bind, identity=None))
    f.once.clear()
    drive(pipe, call(pipe.bind.recall_bot_id, parts, seconds=260, from_s=at, bot_audio=True))
    pipe.finish()
    _one_end_each(_ledger(outs))
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == []
    assert len(_finals(outs)) <= 1


# (3e) with both switches unset none of the fallback runs


@pytest.mark.parametrize("block", [False, True], ids=["no_block", "block"])
def test_with_both_switches_unset_none_of_the_fallback_runs_and_outputs_are_unchanged(block: bool, monkeypatch: pytest.MonkeyPatch) -> None:
    def today(trap: bool) -> list[str]:
        pipe, outs = pipe_for("off") if block else pipe_for("off", block=None)
        if trap:
            for name in ("force_today", "stop_live", "_hand_out_kept", "_fuse_end_again", "_close_spans"):
                monkeypatch.setattr(ct.IdentityHub, name, _boom)
            monkeypatch.setattr(ct.Timeline, "close_all", _boom)
            monkeypatch.setattr(pipe, "_rollback_identity", _boom)
        drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=150, bot_audio=True))
        pipe.update_bind(replace(pipe.bind, identity=None))
        drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=240, from_s=150, bot_audio=True))
        pipe.finish()
        assert pipe.identity_errors == 0 and pipe.identity_mode == "off"
        assert all(i is None for i in presence_identities(outs))
        return shape(outs)

    plain = today(False)
    assert today(True) == plain
    assert any(s.startswith("FlagOut:") for s in plain) and any(s.startswith("PresenceOut:") for s in plain)


# ── FIX 1, the pipeline: _rollback_identity on the double-fault path ─────────────────────────────


def _on_with_open_voice() -> tuple[CallPipeline, list[Any], str]:
    """``on``: someone else's voice with the candidate's lips still opens a live voice episode."""
    pipe, outs = make("on")
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=130, bot_audio=True))
    h = pipe.identity
    assert h.live and isinstance(h.voice_rule, ct.LiveVoiceRule) and h.voice_rule.open is not None
    started = [o for o in outs if isinstance(o, FlagOut) and o.kind == "start" and o.episode.rule_id == "voice_mismatch"]
    assert len(started) == 1 and started[0].episode.measured.get("live") == 1
    return pipe, outs, started[0].episode.detection_id


def _voice_ends(outs: list[Any], det: str) -> list[FlagOut]:
    return [o for o in outs if isinstance(o, FlagOut) and o.kind == "end" and o.episode.detection_id == det]


def _finals(outs: list[Any]) -> list[int]:
    """Indexes of the presence outs carrying the final identity object."""
    return [k for k, o in enumerate(outs) if isinstance(o, PresenceOut) and o.identity is not None and o.identity.final]


def test_double_fault_rollback_emits_the_close_once_and_the_final_object_once() -> None:
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    errors = pipe.identity_errors
    n = len(outs)
    pipe._rollback_identity()  # the bind still carries the block (the 3-failures path)
    later = outs[n:]
    got = _voice_ends(later, det)
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "superseded"
    finals = _finals(later)
    assert len(finals) == 1
    f = later[finals[0]].identity
    assert (f.face, f.voice, f.lips, f.tmpl) == ("unknown", "unknown", "unknown", "off")
    assert later.index(got[0]) < finals[0]  # the end goes first, then the final object
    assert pipe.identity_errors == errors + 1
    h = pipe.identity
    assert h.live is False and pipe.identity_mode == "off" and pipe.live_hub is None and pipe.live_lips is None
    assert h.voice_rule is not None and h.voice_rule.open is None and _open_spans(h.voice_tl) == []
    # the rest of the call: the episode is never ended again and no identity object follows
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=200, from_s=130, bot_audio=True))
    pipe.finish()
    assert len(_voice_ends(outs[n:], det)) == 1
    assert len(_finals(outs[n:])) == 1
    assert [i for i in presence_identities(outs[n:]) if i is not None and not i.final] == []


def test_emit_identity_raising_is_counted_and_the_rollback_still_completes(monkeypatch: pytest.MonkeyPatch) -> None:
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    emitted: list[Any] = []

    def boom(outputs: list[object]) -> None:
        emitted.append(list(outputs))
        raise RuntimeError("injected")

    monkeypatch.setattr(pipe, "_emit_identity", boom)
    errors = pipe.identity_errors
    n = len(outs)
    pipe._rollback_identity()  # must not raise
    assert len(emitted) == 1 and len(emitted[0]) == 1  # one try, with the one close event
    assert pipe.identity_errors == errors + 2  # stop_live, then the emit
    assert len(_finals(outs[n:])) == 1
    assert pipe.identity.live is False and pipe.identity_mode == "off" and pipe.live_hub is None
    assert isinstance(pipe.identity.voice_rule, ct.VoiceMismatchRule) and pipe.identity.voice_rule.open is None


def test_with_no_media_yet_the_double_fault_emits_nothing_and_raises_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    pipe, outs = make("on")
    assert pipe.media_now is None
    _raise_on_stop(pipe)
    asked: list[int] = []
    sentinel = object()

    def force_today(now: int) -> list[object]:
        asked.append(now)
        return [sentinel]

    emitted: list[Any] = []
    monkeypatch.setattr(pipe.identity, "force_today", force_today)
    monkeypatch.setattr(pipe, "_emit_identity", lambda o: emitted.append(o))
    errors = pipe.identity_errors
    pipe._rollback_identity()
    assert asked == [0] and emitted == [] and outs == []
    assert pipe.identity_errors == errors + 1 and pipe.identity_mode == "off" and pipe.live_hub is None


def test_with_no_media_yet_the_real_fallback_runs_clean() -> None:
    pipe, outs = make("on")
    _raise_on_stop(pipe)
    pipe._rollback_identity()
    assert outs == [] and pipe.identity.live is False and pipe.identity_mode == "off"


def _count_rollbacks(pipe: CallPipeline, monkeypatch: pytest.MonkeyPatch) -> list[int]:
    entered: list[int] = []
    orig = pipe._rollback_identity

    def counted() -> None:
        entered.append(len(entered))
        orig()

    monkeypatch.setattr(pipe, "_rollback_identity", counted)
    return entered


def test_emitting_the_closes_cannot_reenter_the_rollback(monkeypatch: pytest.MonkeyPatch) -> None:
    """The third live error rolls back; ``stop_live`` raises; every live-guarded call would raise
    too. The close is emitted after the extras are dropped, so no live-guarded call runs, the error
    count cannot reach the limit again and the rollback runs exactly once."""
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    monkeypatch.setattr(pipe, "_note_rule_event", _boom)
    entered = _count_rollbacks(pipe, monkeypatch)
    pipe.identity_errors = LIVE_ERRORS_MAX - 1
    n = len(outs)
    pipe._live(_boom)  # the third failure
    assert entered == [0]
    assert len(_voice_ends(outs[n:], det)) == 1
    assert len(_finals(outs[n:])) == 1
    assert pipe.identity_errors == LIVE_ERRORS_MAX + 1  # the third failure, then stop_live


def test_a_clean_stop_whose_ends_hit_a_failing_live_call_does_not_reenter(monkeypatch: pytest.MonkeyPatch) -> None:
    """The CLEAN path: the third live error rolls back, ``stop_live`` succeeds, and the read of the
    span's voice checks fails (the same faulty code that caused the errors). Found failing on
    ec8ccec3f (the ends went out through ``_live`` while the mode was still ``on``, the rollback
    re-entered and TWO final objects went out); 675af2e01 reads directly and emits after the drop."""
    pipe, outs, det = _on_with_open_voice()
    monkeypatch.setattr(pipe.identity, "voice_checks_in", _boom)
    entered = _count_rollbacks(pipe, monkeypatch)
    pipe.identity_errors = LIVE_ERRORS_MAX - 1
    n = len(outs)
    pipe._live(_boom)  # the third failure
    assert len(_voice_ends(outs[n:], det)) == 1
    assert len(_finals(outs[n:])) == 1, "two final identity objects"
    assert entered == [0], "the rollback re-entered itself"


def test_control_emitting_before_the_extras_are_dropped_would_reenter(monkeypatch: pytest.MonkeyPatch) -> None:
    """Control for the test above: with the drop made a no-op (the live hub still set when the close
    is emitted), the nested call IS entered, but since 675af2e01 it returns at the once-per-session
    guard: exactly one final object."""
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    monkeypatch.setattr(pipe, "_note_rule_event", _boom)
    monkeypatch.setattr(pipe, "_drop_live_extras", lambda: None)
    entered = _count_rollbacks(pipe, monkeypatch)
    pipe.identity_errors = LIVE_ERRORS_MAX - 1
    n = len(outs)
    pipe._live(_boom)
    assert len(entered) == 2  # the nested call reached the guard
    assert len(_finals(outs[n:])) == 1
    assert len(_voice_ends(outs[n:], det)) == 1


def test_stop_live_that_raises_after_ending_the_episode_still_ends_it_on_the_wire(monkeypatch: pytest.MonkeyPatch) -> None:
    """``stop_live`` can raise after it already closed the open episode (here the voice rule's
    rebuild fails on its first try). Found failing on 2ddad0e92 (the end was lost with the exception
    and the live flag never ended); c11d757de keeps the ends on the hub for ``force_today``. The end
    goes out once, before the final identity object, and the call's end adds no second one."""
    pipe, outs, det = _on_with_open_voice()
    h = pipe.identity
    orig = h._new_voice_rule
    tries = {"n": 0}

    def flaky() -> Any:
        tries["n"] += 1
        if tries["n"] == 1:
            raise RuntimeError("injected")
        return orig()

    monkeypatch.setattr(h, "_new_voice_rule", flaky)
    n = len(outs)
    pipe._rollback_identity()
    assert pipe.identity_errors == 1 and h.live is False  # stop_live did raise
    got = _voice_ends(outs[n:], det)
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "superseded"
    finals = _finals(outs[n:])
    assert len(finals) == 1 and outs[n:].index(got[0]) < finals[0]  # (f) the end first
    assert h._stop_closed == [] and _open_spans(h.voice_tl) == []
    pipe.finish()
    assert len(_voice_ends(outs[n:], det)) == 1, "the call's end ended it again"


# ── c11d757de: the ends a failing stop_live already produced, exactly once ──────────────────────


def _raise_once(target: Any, name: str, monkeypatch: pytest.MonkeyPatch, on_call: int = 1) -> dict[str, int]:
    """``target.name`` raises on its ``on_call``-th call only."""
    orig = getattr(target, name)
    tries = {"n": 0}

    def flaky(*a: Any, **k: Any) -> Any:
        tries["n"] += 1
        if tries["n"] == on_call:
            raise RuntimeError("injected")
        return orig(*a, **k)

    monkeypatch.setattr(target, name, flaky)
    return tries


def _end_ids(out: list[Any]) -> list[tuple[str, str]]:
    return sorted((e.episode.rule_id, e.episode.detection_id) for e in out if e.kind == "end")


def test_a_clean_stop_leaves_nothing_for_a_later_force_today() -> None:
    """(a) a clean ``stop_live``, then the fallback or the call's end: no end comes twice."""
    c = _both_open()
    h = c.h
    first = h.stop_live(c.t)
    assert len(_end_ids(first)) == 2 and h._stop_closed == []
    assert h.force_today(c.t + 1_000) == [] and h._stop_closed == []
    assert ends(h.finish(c.t + 2_000), "voice_mismatch") == [] and ends(h.finish(c.t + 2_000), "face_mismatch") == []


def test_a_clean_rollback_then_a_second_rollback_and_the_calls_end_add_no_end() -> None:
    """(a) at the pipeline: a clean rollback by re-bind, a second re-bind without the block, then
    ``finish``: the live episode ended once."""
    pipe, outs, det = _on_with_open_voice()
    n = len(outs)
    pipe.update_bind(replace(pipe.bind, identity=None))
    pipe.update_bind(replace(pipe.bind, identity=None))
    pipe._rollback_identity()
    pipe.finish()
    assert len(_voice_ends(outs[n:], det)) == 1 and pipe.identity._stop_closed == []


def test_stop_live_raising_before_any_close_lets_force_today_end_both(monkeypatch: pytest.MonkeyPatch) -> None:
    """(b) the first close raises: nothing was kept; ``force_today`` ends both, each once."""
    c = _both_open()
    h = c.h
    assert h.voice_rule is not None
    _raise_once(h.voice_rule, "close", monkeypatch)
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    assert h._stop_closed == []
    out = h.force_today(c.t)
    assert [r for r, _ in _end_ids(out)] == ["face_mismatch", "voice_mismatch"]
    assert all(e.episode.measured["ended_by"] == "superseded" for e in out)
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == [] and h._stop_closed == []


def test_stop_live_raising_after_the_first_of_two_closes_ends_both_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """(c) the voice episode closed (and fused), the face close raises: two ends, each once."""
    c = _both_open()
    h = c.h
    assert h.face_rule is not None
    _raise_once(h.face_rule, "close", monkeypatch)
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    assert [e.episode.rule_id for e in h._stop_closed] == ["voice_mismatch"]
    out = h.force_today(c.t)
    assert [r for r, _ in _end_ids(out)] == ["face_mismatch", "voice_mismatch"]
    assert len(set(_end_ids(out))) == 2
    assert all(e.episode.measured["ended_by"] == "superseded" for e in out)
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == [] and h._stop_closed == []
    assert h.force_today(c.t + 1_000) == []


@pytest.mark.parametrize("fails", [1, 2], ids=["voice_fuse", "face_fuse"])
def test_fusing_that_raises_after_the_close_ends_both_once(fails: int, monkeypatch: pytest.MonkeyPatch) -> None:
    """(d) ``_fuse_events`` raises after a close: each end still comes out once, ``superseded``,
    and an end never carries values copied from its START: the cross-modality trio is the one
    recomputed for its whole span (``other_checks`` counts the other modality's checks in it)."""
    c = _both_open()
    h = c.h
    _raise_once(h, "_fuse_events", monkeypatch, on_call=fails)
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    out = h.force_today(c.t)
    assert [r for r, _ in _end_ids(out)] == ["face_mismatch", "voice_mismatch"] and len(set(_end_ids(out))) == 2
    _check_ends(h, out, fused=True)
    for e in out:
        m = e.episode.measured
        assert isinstance(m["duration_s"], float) and _flat_ok(dict(m))
    assert h.force_today(c.t + 1_000) == [] and h._stop_closed == []


@pytest.mark.parametrize("fails", [1, 2], ids=["voice_fuse", "face_fuse"])
def test_fusing_that_raises_leaves_no_open_span_behind(fails: int, monkeypatch: pytest.MonkeyPatch) -> None:
    """Found failing on cf8727341 (the unfused end's span stayed open, so the leftover-span defect
    came back); ac5a9bd55 closes every open span in ``force_today``."""
    c = _both_open()
    h = c.h
    _raise_once(h, "_fuse_events", monkeypatch, on_call=fails)
    with pytest.raises(RuntimeError):
        h.stop_live(c.t)
    h.force_today(c.t)
    assert _open_spans(h.voice_tl) == [] and _open_spans(h.face_tl) == []


def test_stop_live_raising_twice_duplicates_nothing_and_keeps_the_list_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    """(e) two raising ``stop_live`` calls in a row (no ``force_today`` between): no end is returned
    twice and the kept list never holds more than the open episodes."""
    c = _both_open()
    h = c.h
    monkeypatch.setattr(h, "_fuse_events", _boom)
    for _ in range(2):
        with pytest.raises(RuntimeError):
            h.stop_live(c.t)
        assert len(h._stop_closed) <= 2
    out = h.force_today(c.t)
    assert len(set(_end_ids(out))) == len(out) and h._stop_closed == []
    assert h.force_today(c.t + 1_000) == []


def test_stop_live_raising_twice_still_returns_the_first_attempts_end(monkeypatch: pytest.MonkeyPatch) -> None:
    """Found failing on cf8727341 (the second attempt replaced the kept list and lost the first
    attempt's voice end; hub level only); ac5a9bd55 appends to the same list."""
    c = _both_open()
    h = c.h
    monkeypatch.setattr(h, "_fuse_events", _boom)
    for _ in range(2):
        with pytest.raises(RuntimeError):
            h.stop_live(c.t)
    assert [r for r, _ in _end_ids(h.force_today(c.t))] == ["face_mismatch", "voice_mismatch"]


def test_a_pipeline_rollback_twice_with_stop_live_raising_ends_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """(e) at the pipeline: the second rollback attempt finds the mode off and adds nothing."""
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    n = len(outs)
    pipe._rollback_identity()
    errors = pipe.identity_errors
    pipe._rollback_identity()
    pipe.update_bind(replace(pipe.bind, identity=None))
    assert len(_voice_ends(outs[n:], det)) == 1 and len(_finals(outs[n:])) == 1
    assert pipe.identity_errors == errors and pipe.identity._stop_closed == []


def test_voice_checks_raising_on_the_double_fault_path_still_sends_the_end(monkeypatch: pytest.MonkeyPatch) -> None:
    """(g) reading the span's voice checks raises: the end still goes out with no ``vc_*`` key at all
    (never the start's), and the failed read adds exactly 1 to ``identity_errors`` beyond the failed
    ``stop_live``."""
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    monkeypatch.setattr(pipe.identity, "voice_checks_in", _boom)
    errors = pipe.identity_errors
    n = len(outs)
    pipe._rollback_identity()
    got = _voice_ends(outs[n:], det)
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "superseded"
    assert not [k for k in got[0].episode.measured if k.startswith("vc_")]
    assert pipe.identity_errors == errors + 2
    assert len(_finals(outs[n:])) == 1


# ── 675af2e01: one rollback per session; the hand-built end ──────────────────────────────────────


#: ``SCENE`` with the camera dropped for 15 s after the rollback, so a presence change must follow
AFTER_SCENE = [Part(0, 120), Part(120, 180, hz=330.0, lips="still"), Part(180, 200), Part(200, 215, faces=0, talk=False), Part(215, 240)]


def _rest_of_call(pipe: CallPipeline, outs: list[Any], until: float = 240) -> tuple[list[Any], int]:
    """Drive the call on from 130 s; returns what came out and how many entry calls raised."""
    m = len(outs)
    raised = 0
    for msg in call(pipe.bind.recall_bot_id, AFTER_SCENE, seconds=until, from_s=130, bot_audio=True):
        try:
            pipe.handle(msg, (pipe.media_now or 0) + 300)
            pipe.tick((pipe.media_now or 0) + 300)
        except Exception:  # noqa: BLE001 - counted: the test asserts none
            raised += 1
    return outs[m:], raised


def _live_identities(outs: list[Any]) -> list[IdentityState]:
    return [o.identity for o in outs if isinstance(o, PresenceOut) and o.identity is not None and not o.identity.final]


@pytest.mark.parametrize("path", ["errors", "rebind"])
def test_a_rollback_that_raises_midway_leaves_no_live_identity_running(path: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """DEFECT (kept failing on purpose; needs the step documented as unable to fail to raise). The
    rollback raises after its once-per-session flag is set and before the final object is built
    (``stop_live`` raises, then ``_drop_live_extras``). Seen: on the errors path the exception leaves
    ``_live`` (``update_bind`` catches and counts it); on both paths the hub is on today's rules but the mode stays ``on`` with
    the live hub and live lip rule still set; the force_today end and the final object are never
    sent, and since the flag is never cleared it is never retried: identity objects (``tmpl`` off,
    lips words from the still-running live lip rule) keep going out for the rest of the call."""
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    monkeypatch.setattr(pipe, "_drop_live_extras", _boom)
    n = len(outs)
    escaped = False
    try:
        if path == "errors":
            pipe.identity_errors = LIVE_ERRORS_MAX - 1
            pipe._live(_boom)
        else:
            pipe.update_bind(replace(pipe.bind, identity=None))
    except Exception:  # noqa: BLE001
        escaped = True
    later, raised = _rest_of_call(pipe, outs)
    assert raised == 0 and any(isinstance(o, PresenceOut) and o.state.face == "absent" for o in later)
    assert pipe.identity.live is False  # the hub itself is on today's rules
    # never sent is tolerable only if no identity at all follows
    assert not escaped, "the rollback's exception left the call site"
    assert _live_identities(outs[n:]) == [], "identity objects keep going out after a half rollback"
    assert len(_voice_ends(outs[n:], det)) == 1, "the open live flag was never ended"


def test_a_final_object_that_cannot_be_built_is_never_sent_and_identity_stops(monkeypatch: pytest.MonkeyPatch) -> None:
    """The final object's build fails (counted as a presence error): it is never sent, and nothing
    of identity follows, so the voice side's own 15 s silence ends its episode with no stale alarm."""
    pipe, outs, det = _on_with_open_voice()
    monkeypatch.setattr(pipe.presence, "identity_update", _boom)
    errors = pipe.presence_errors
    n = len(outs)
    pipe._rollback_identity()
    assert pipe.presence_errors == errors + 1 and _finals(outs[n:]) == []
    assert pipe.identity_mode == "off" and pipe.live_hub is None and pipe.live_lips is None
    later, raised = _rest_of_call(pipe, outs)
    assert raised == 0 and any(isinstance(o, PresenceOut) and o.state.face == "absent" for o in later)
    assert [o for o in outs[n:] if isinstance(o, PresenceOut) and o.identity is not None] == []


def test_the_session_sends_no_identity_after_a_rollback_whose_final_object_never_came() -> None:
    """The session side of the case above: the last live state is still the session's latest, the
    block still bound, the mode off: the body carries no identity."""

    async def main() -> None:
        api = LedgerApi()
        s = _live_session(api)
        s._identity_latest = LIVE
        s._pipeline._rollback_started = True
        s._pipeline._drop_live_extras()
        body = s.presence_body(PresenceOut(PRESENT, None))
        assert "identity" not in body and set(body) == API_KEYS

    run_virtual(main)


def test_a_rebind_with_the_block_after_a_rollback_keeps_live_identity_off() -> None:
    pipe, outs, det = _on_with_open_voice()
    pipe.update_bind(replace(pipe.bind, identity=None))
    assert pipe.identity_mode == "off" and pipe._rollback_started
    pipe.update_bind(replace(pipe.bind, identity=BLOCK))
    errors, invalid = pipe.identity_errors, pipe.invalid_messages
    later, raised = _rest_of_call(pipe, outs)
    assert raised == 0 and pipe.invalid_messages == invalid and pipe.identity_errors == errors
    assert pipe.identity_mode == "off" and pipe.live_hub is None and pipe.live_lips is None and pipe.identity.live is False
    assert pipe.identity_stats() is None
    assert any(isinstance(o, PresenceOut) and o.state.face == "absent" for o in later)
    assert [o for o in later if isinstance(o, PresenceOut) and o.identity is not None] == []
    assert not [o for o in later if isinstance(o, FlagOut) and o.episode.measured.get("live") == 1]
    pipe._rollback_identity()  # a later rollback (or another re-bind without it) does nothing
    pipe.finish()
    assert len(_voice_ends(outs, det)) == 1 and len(_finals(outs)) == 0


def test_a_rule_whose_close_raises_is_ended_by_hand_once_on_the_wire(monkeypatch: pytest.MonkeyPatch) -> None:
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    assert pipe.identity.voice_rule is not None
    monkeypatch.setattr(pipe.identity.voice_rule, "close", _boom)
    n = len(outs)
    errors = pipe.identity_errors
    pipe._rollback_identity()
    got = _voice_ends(outs[n:], det)
    assert len(got) == 1
    m = got[0].episode.measured
    assert m["ended_by"] == "superseded" and got[0].episode.ended_ms is not None
    assert [k for k in _OTHER if k in m] in ([], list(_OTHER))
    vc = [k for k in m if k.startswith("vc_")]
    assert vc == [] or set(vc) == {"vc_n"} | _VC_MORE or vc == ["vc_n"]
    assert pipe.identity_errors == errors + 1 and pipe.identity.teardown_failures == 0
    assert _open_spans(pipe.identity.voice_tl) == [] and len(_finals(outs[n:])) == 1
    pipe.finish()
    assert len(_voice_ends(outs[n:], det)) == 1


def test_an_end_that_cannot_even_be_built_by_hand_is_counted_in_identity_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    """``_end_by_hand`` itself fails (here the open episode is unreadable): ``teardown_failures``
    goes up and reaches ``identity_errors``; nothing raises and the final object still goes out."""
    pipe, outs, det = _on_with_open_voice()
    _raise_on_stop(pipe)
    rule = pipe.identity.voice_rule
    assert rule is not None
    monkeypatch.setattr(rule, "close", _boom)
    rule.open = object()  # type: ignore[assignment]
    n = len(outs)
    errors = pipe.identity_errors
    pipe._rollback_identity()
    assert pipe.identity.teardown_failures == 1
    assert pipe.identity_errors == errors + 2  # stop_live, then the end it could not build
    assert _voice_ends(outs[n:], det) == [] and len(_finals(outs[n:])) == 1
    pipe.finish()


# ── FIX 1: what an episode end of the double-fault path carries (W-N1 voice-check numbers) ──────

_WIRE_KEY = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_WIRE_WORD = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,31}$")
_VC_MORE = {"vc_ok_ratio", "vc_min", "vc_med", "vc_span_max_ms"}


def _flat_ok(measured: dict[str, object]) -> bool:
    """A mirror of the API's ``r1IntegrityFlatObject`` (wire.ts): at most 40 keys, closed key and word
    shapes, finite numbers or booleans, under 4 KB."""
    if len(measured) > 40 or len(json.dumps(measured, separators=(",", ":")).encode()) >= 4096:
        return False
    for k, v in measured.items():
        if not _WIRE_KEY.match(k):
            return False
        if isinstance(v, str) and not _WIRE_WORD.match(v):
            return False
        if not isinstance(v, (bool, int, float, str)):
            return False
    return True


def test_a_double_fault_end_carries_the_spans_real_voice_check_numbers_as_a_clean_end_does() -> None:
    """Decision (c11d757de): a double-fault end carries the live voice checks of its whole span,
    the same five ``vc_*`` keys with the same values as a clean rollback end of the same call. The
    API's flat-object schema accepts both."""
    normal, outs_n, det_n = _on_with_open_voice()
    normal.update_bind(replace(normal.bind, identity=None))
    end_n = _voice_ends(outs_n, det_n)[0].episode.measured
    assert isinstance(end_n["vc_n"], int) and end_n["vc_n"] > 0 and _VC_MORE <= set(end_n)

    fault, outs_f, det_f = _on_with_open_voice()
    _raise_on_stop(fault)
    fault.update_bind(replace(fault.bind, identity=None))
    end_f = _voice_ends(outs_f, det_f)[0].episode.measured
    vc = {"vc_n"} | _VC_MORE
    assert {k: end_f.get(k) for k in vc} == {k: end_n[k] for k in vc}
    assert end_f["ended_by"] == "superseded" and end_f["live"] == 1
    assert _flat_ok(dict(end_n)) and _flat_ok(dict(end_f))


# ── FIX 2: the session publisher on a virtual clock ─────────────────────────────────────────────


class _VirtualSelector(selectors.SelectSelector):
    """Never blocks: what would be a wait advances the loop's virtual clock instead."""

    def __init__(self) -> None:
        super().__init__()
        self.now = 0.0
        self._idle = 0

    def select(self, timeout: float | None = None) -> list[Any]:
        ready = super().select(0)
        if ready or timeout == 0:
            return ready
        if timeout is None:
            self._idle += 1
            if self._idle > 100_000:
                raise RuntimeError("the virtual loop is idle with nothing scheduled")
            return ready
        self.now += timeout
        return ready


class VirtualLoop(asyncio.SelectorEventLoop):
    def __init__(self) -> None:
        self._vsel = _VirtualSelector()
        super().__init__(self._vsel)

    def time(self) -> float:
        return self._vsel.now


def run_virtual(main: Any) -> None:
    asyncio.run(main(), loop_factory=VirtualLoop)


_STATUS = {"ok": 200, "no_session": 409, "transient": 503, "invalid": 400}


class LedgerApi:
    """Answers ``presence`` from a script: an outcome word, ``raise`` (an exception), ``stall`` (never
    answers: the session's own 3 s cut makes it a timeout) or ``hang`` (until ``release``). Records
    the virtual time, the body and ``_identity_final_sent`` as each post begins."""

    def __init__(self, script: list[str] | None = None) -> None:
        self.script = list(script or [])
        self.calls: list[tuple[float, dict[str, Any], bool]] = []
        self.release = asyncio.Event()
        self._never = asyncio.Event()
        self.s: Any = None

    async def presence(self, body: dict[str, Any]) -> ApiResponse:
        self.calls.append((asyncio.get_running_loop().time(), dict(body), bool(self.s._identity_final_sent)))
        step = self.script.pop(0) if self.script else "ok"
        if step == "hang":
            await self.release.wait()
            step = "ok"
        elif step == "stall":
            await self._never.wait()
        elif step == "raise":
            raise RuntimeError("api_broken")
        return ApiResponse(step, _STATUS[step], {"relayed": True} if step == "ok" else None)

    def times(self) -> list[float]:
        return [t for t, _, _ in self.calls]

    def ids(self) -> list[dict[str, Any] | None]:
        return [b.get("identity") for _, b, _ in self.calls]


PRESENT = PresenceState("present", 1, "on", "ok")
ABSENT = PresenceState("absent", 0, "on", "ok")
LIVE = IdentityState(face="ok", voice="mismatch", lips="still", tmpl="locked", fe=0, ve=2, le=1, vn=3, ln=2)
FINAL = IdentityState(face="unknown", voice="unknown", lips="unknown", tmpl="off", fe=0, ve=2, le=1, final=True)
FINAL_BODY = FINAL.body()


def _live_session(api: LedgerApi, mode: str = "on", block: Any = ...) -> Any:
    s = session(mode, api=api) if block is ... else session(mode, block=block, api=api)
    api.s = s
    return s


def _final_out(state: PresenceState = PRESENT) -> PresenceOut:
    """What ``_rollback_identity`` hands the session: the held state with the final object, urgent."""
    return PresenceOut(state, None, identity=FINAL, identity_only=True)


async def _roll_back(s: Any) -> float:
    """The pipeline's rollback as the session sees it: no live identity, then the final object."""
    s._pipeline._drop_live_extras()
    t = asyncio.get_running_loop().time()
    s._dispatch([_final_out()])
    return t


async def _stop(s: Any) -> None:
    for task in s._tasks:
        task.cancel()
    await asyncio.gather(*s._tasks, return_exceptions=True)


def _gaps(times: list[float]) -> list[float]:
    return [round(b - a, 2) for a, b in zip(times, times[1:], strict=False)]


def test_the_cadence_constants_these_tests_assume() -> None:
    assert (PRESENCE_HEARTBEAT_S, PRESENCE_POST_TIMEOUT_S) == (5.0, 3.0)


def test_the_final_object_rides_every_post_until_the_first_ok_then_never() -> None:
    async def main() -> None:
        api = LedgerApi()
        s = _live_session(api)
        s._dispatch([PresenceOut(PRESENT, None, identity=LIVE)])
        await asyncio.sleep(1.0)
        assert len(api.calls) == 1 and api.ids()[0] == LIVE.body()
        api.script = ["stall", "no_session", "raise", "ok", "ok", "ok"]
        t = await _roll_back(s)
        await asyncio.sleep(30.0)
        calls = api.calls[1:]
        assert len(calls) >= 6
        assert [c[1].get("identity") for c in calls[:4]] == [FINAL_BODY] * 4
        assert all("identity" not in c[1] for c in calls[4:])
        # the flag flips on the first ok only
        assert [c[2] for c in calls[:5]] == [False, False, False, False, True]
        assert s._identity_final_sent is True and s.presence_dropped == 3
        # urgent first try; then the ordinary beat (a 3 s timeout + 5 s, then 5 s each)
        assert calls[0][0] == pytest.approx(t, abs=0.05)
        assert _gaps([c[0] for c in calls[:6]]) == pytest.approx([8.0, 5.0, 5.0, 5.0, 5.0], abs=0.05)
        await _stop(s)

    run_virtual(main)


def test_a_post_in_flight_at_the_rollback_that_comes_back_ok_does_not_mark_the_final_sent() -> None:
    async def main() -> None:
        api = LedgerApi(["hang", "raise", "ok", "ok"])
        s = _live_session(api)
        s._dispatch([PresenceOut(PRESENT, None, identity=LIVE)])
        await asyncio.sleep(0.5)
        assert len(api.calls) == 1 and api.ids()[0] == LIVE.body()  # in flight, hanging
        await _roll_back(s)
        await asyncio.sleep(0.5)
        assert len(api.calls) == 1  # one post at a time
        api.release.set()  # the old post (no final object in it) comes back ok
        await asyncio.sleep(0.01)
        assert s.presence_sent == 1 and s._identity_final_sent is False
        assert len(api.calls) == 2 and api.ids()[1] == FINAL_BODY  # the urgent wake still stands
        await asyncio.sleep(5.0)
        assert api.ids()[2] == FINAL_BODY and s._identity_final_sent is True
        await asyncio.sleep(5.0)
        assert "identity" not in api.calls[3][1]
        await _stop(s)

    run_virtual(main)


def test_a_post_built_after_the_rollback_but_before_the_final_object_does_not_mark_it_sent() -> None:
    async def main() -> None:
        api = LedgerApi(["ok", "hang", "ok"])
        s = _live_session(api)
        s._dispatch([PresenceOut(PRESENT, None, identity=LIVE)])
        await asyncio.sleep(1.0)
        s._pipeline._drop_live_extras()
        s._dispatch([PresenceOut(ABSENT, None)])  # mode off now: no identity in this body
        await asyncio.sleep(0.1)
        assert len(api.calls) == 2 and "identity" not in api.calls[1][1]
        s._dispatch([_final_out(ABSENT)])
        api.release.set()
        await asyncio.sleep(0.01)
        # the old post's ok did not mark it: the next post still carries it, and only its ok marks it
        assert len(api.calls) == 3 and api.calls[2][2] is False and api.ids()[2] == FINAL_BODY
        assert s.presence_sent == 3 and s._identity_final_sent is True
        await _stop(s)

    run_virtual(main)


def test_a_presence_change_while_the_final_object_is_pending_goes_at_once_with_it() -> None:
    async def main() -> None:
        api = LedgerApi(["ok", "raise", "ok", "ok"])
        s = _live_session(api)
        s._dispatch([PresenceOut(PRESENT, None, identity=LIVE)])
        await asyncio.sleep(1.0)
        t = await _roll_back(s)
        await asyncio.sleep(1.0)
        assert len(api.calls) == 2 and s._identity_final_sent is False
        t_change = asyncio.get_running_loop().time()
        s._dispatch([PresenceOut(ABSENT, 1_765_000_090_000)])
        await asyncio.sleep(0.01)
        assert len(api.calls) == 3
        when, body, _ = api.calls[2]
        assert when == pytest.approx(t_change, abs=0.05) and when < t + PRESENCE_HEARTBEAT_S  # not delayed
        assert body["face"] == "absent" and body["identity"] == FINAL_BODY  # not lost, both carried
        assert s._identity_final_sent is True
        await asyncio.sleep(5.0)
        assert api.calls[3][1]["face"] == "absent" and "identity" not in api.calls[3][1]
        await _stop(s)

    run_virtual(main)


#: the counting window (just under a minute, so a beat due exactly at 60 s is never a tie)
_MINUTE = 59.5


async def _posts_in_a_minute(step: str, rollback: bool) -> list[float]:
    """Posts made in the minute after a change: the final object's urgent wake (``rollback``) or an
    ordinary presence change, with every post answered by ``step``."""
    api = LedgerApi(["ok"])
    s = _live_session(api)
    s._dispatch([PresenceOut(PRESENT, None, identity=LIVE)])
    await asyncio.sleep(1.0)
    api.script = [step] * 100
    loop = asyncio.get_running_loop()
    t = loop.time()
    if rollback:
        await _roll_back(s)
    else:
        s._dispatch([PresenceOut(ABSENT, 1_765_000_090_000)])
    await asyncio.sleep(60.0)
    times = [w - t for w in api.times()[1:] if w - t <= _MINUTE]
    if rollback:
        assert all(i == FINAL_BODY for i in api.ids()[1:]) and s._identity_final_sent is False
    await _stop(s)
    return times


@pytest.mark.parametrize("step,gap", [("raise", 5.0), ("no_session", 5.0), ("transient", 5.0), ("stall", 8.0)])
def test_failed_final_posts_keep_the_ordinary_heartbeat_cadence(step: str, gap: float) -> None:
    async def main() -> None:
        with_final = await _posts_in_a_minute(step, True)
        ordinary = await _posts_in_a_minute(step, False)
        assert with_final[0] == pytest.approx(0.0, abs=0.05)  # the urgent first try
        assert _gaps(with_final) == pytest.approx([gap] * (len(with_final) - 1), abs=0.05)  # no extra wake
        assert len(with_final) == len(ordinary) == int(_MINUTE // gap) + 1  # 12 posts a minute (8 with stalls)

    run_virtual(main)


def test_with_both_switches_unset_the_bodies_are_todays_exactly() -> None:
    async def main() -> None:
        api = LedgerApi(["stall", "no_session", "raise", "ok", "ok"])
        s = _live_session(api, "off", None)
        assert s._pipeline.identity_mode == "off" and s._pipeline.live_hub is None
        s._dispatch([PresenceOut(PRESENT, None)])
        await asyncio.sleep(30.0)
        assert len(api.calls) >= 5
        for k, (_, body, final_sent) in enumerate(api.calls):
            assert set(body) == API_KEYS, body
            assert body == {
                "booking_id": s.booking_id,
                "epoch": s.bind.epoch,
                "seq": k + 1,
                "face": "present",
                "faces": 1,
                "video": "on",
                "why": "ok",
                "absent_ms": 0,
            }
            assert final_sent is False
        assert s._identity_latest is None and s._identity_final_in_body is False and s._identity_final_sent is False
        await _stop(s)

    run_virtual(main)


def test_end_to_end_the_real_rollback_reaches_the_publisher_once_and_until_accepted() -> None:
    """The real pipeline inside a session: a live voice episode open, ``stop_live`` raising, the
    rollback on the 3-failures path. The end goes to the flag outbox once; the final object goes on
    the urgent post, again after a failure, then never."""

    async def main() -> None:
        api = LedgerApi()
        s = _live_session(api)
        pipe = s._pipeline
        drive(pipe, call(s.bind.recall_bot_id, SCENE, seconds=130, bot_audio=True))
        s._flush_pending()
        await asyncio.sleep(1.0)
        assert api.calls and api.ids()[-1] is not None and api.ids()[-1]["tmpl"] != "off"
        mark = len(api.calls)
        ops = len(s.outbox._ops)
        _raise_on_stop(pipe)
        api.script = ["raise", "ok"]
        t = asyncio.get_running_loop().time()
        pipe._rollback_identity()
        s._flush_pending()
        await asyncio.sleep(12.0)
        ends_ = [op for op in list(s.outbox._ops)[ops:] if op.kind == "end"]
        assert len(ends_) == 1 and ends_[0].body["measured"]["ended_by"] == "superseded"
        later = api.calls[mark:]
        assert later[0][0] == pytest.approx(t, abs=0.05)
        first, second = (c[1].get("identity") for c in later[:2])
        assert first is not None and first == second
        assert (first["face"], first["voice"], first["lips"], first["tmpl"]) == ("unknown", "unknown", "unknown", "off")
        assert [c[2] for c in later[:3]] == [False, False, True]
        assert all("identity" not in c[1] for c in later[2:]) and len(later) >= 3
        assert s._identity_final_sent is True
        await _stop(s)

    run_virtual(main)


def test_the_live_identity_branch_never_sets_the_final_marker() -> None:
    """``on`` with the block: the live object goes through the first branch; even a state marked
    ``final`` there is the live body and never arms the after-rollback bookkeeping."""

    async def main() -> None:
        api = LedgerApi()
        s = _live_session(api)
        s._identity_latest = FINAL
        body = s.presence_body(PresenceOut(PRESENT, None, identity=FINAL))
        assert body["identity"] == FINAL_BODY and s._identity_final_in_body is False

    run_virtual(main)
