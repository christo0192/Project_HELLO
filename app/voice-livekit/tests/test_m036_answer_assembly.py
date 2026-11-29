"""M036 S22 (PHONE_ANSWER_ASSEMBLY): answer integrity at the boundary commit.

Pure rules of ``phone_answer_assembly`` (flag reader, provenance id, seal) and
the real native coordinator on S12's virtual clock:

* carried continuation words name the answer they continue in the next
  boundary's source event id (explicit provenance, no migration);
* one sealed payload per key per leg: a retry never sends changed content
  under the same id, and a key whose commit was applied is never sent again;
* a pre-audio split final that arrives after the commit read its answer is
  carried (with provenance) instead of being appended to text no boundary
  will read;
* flag off (child, master, or S01): every boundary byte is unchanged;
* no added delay: every commit and every hook return happens at the same
  virtual instant with the flag on and off.

Synthetic data only.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import os
import types
import unittest
from unittest.mock import patch

from tests.test_m036_continuation_carry import S01_ONLY, _CarryCase, _SlowFirstCommitClient
from tests.test_m036_preoutput_cancel import OFF, ON, PREREQ, _CONT, _Schedule
from tests.test_m036_timing_bank import _FIRST, _Q2, _VirtualCoordinatorTest
from tests.test_phone_gate import FakeEventClient, _FakeSpeech, _default_state, _make_native_coordinator

import agent as agent_mod
import phone_answer_assembly as pa
import phone_m036_bundle

FLAG = "PHONE_ANSWER_ASSEMBLY"
_BASE = {name: "off" for name in phone_m036_bundle.CHILD_NAMES}
_ANSWER_Q2 = "My notice period is thirty days."
_SPLIT = "and most of that in vendor management."


def _with(profile, value="on"):
    return dict(profile, **{FLAG: value})


class TestFlagReader(unittest.TestCase):
    def test_literal_flag_requires_master_and_child_trimmed_on(self):
        cases = [({}, False), ({"PHONE_M036_BUNDLE": "on"}, False), ({FLAG: "on"}, False),
                 ({"PHONE_M036_BUNDLE": " On ", FLAG: " ON "}, True),
                 ({"PHONE_M036_BUNDLE": "on", FLAG: "true"}, False),
                 ({"PHONE_M036_BUNDLE": "off", FLAG: "on"}, False)]
        for env, expected in cases:
            with self.subTest(env=env), patch.dict(os.environ, {**_BASE, "PHONE_M036_BUNDLE": "off",
                                                                 FLAG: "off", **env}):
                self.assertIs(pa.answer_assembly_enabled(), expected)
        source = inspect.getsource(pa.answer_assembly_enabled)
        self.assertIn('os.getenv("PHONE_ANSWER_ASSEMBLY")', source)
        self.assertIn("phone_m036_bundle.master_on()", source)

    def test_inert_without_s01(self):
        self.assertEqual(pa.inert_reason(credit_guard=False), "requires_s01")
        self.assertIsNone(pa.inert_reason(credit_guard=True))

    def test_declared_as_an_s22_bundle_child_requiring_s01(self):
        child = next(c for c in phone_m036_bundle.CHILDREN if c.name == FLAG)
        self.assertEqual(child.slice_id, "S22")
        self.assertEqual(child.requires, (phone_m036_bundle.S01,))

    def test_effective_only_with_s01(self):
        env = {**_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
        with patch.dict(os.environ, {**env, "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}):
            self.assertTrue(agent_mod._m036_effective_children()[FLAG])
        with patch.dict(os.environ, {**env, "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}):
            self.assertFalse(agent_mod._m036_effective_children()[FLAG])

    def test_owner_cap_is_the_carried_turn_cap(self):
        self.assertEqual(pa.MAX_OWNERS, agent_mod.PHONE_CARRIED_TURNS_CAP)


class TestProvenanceId(unittest.TestCase):
    def test_no_owner_keeps_the_inherited_id_exactly(self):
        self.assertEqual(pa.provenance_source_event_id("q:k2", 1, []), "q:k2")
        self.assertEqual(pa.provenance_source_event_id("q:k2", 1, [None, "0", True, -1, 10000]), "q:k2")

    def test_owners_are_sorted_deduplicated_and_numeric(self):
        self.assertEqual(pa.provenance_source_event_id("q:k5", 4, [3, 0, 3]), "q:k5:cv1:4:0.3")
        self.assertEqual(pa.provenance_source_event_id("q:k12", 11, [10, 9]), "q:k12:cv1:11:9.10")
        # Self-owned evidence is marked too (it must not be credited elsewhere).
        self.assertEqual(pa.provenance_source_event_id("q:k2", 1, [1]), "q:k2:cv1:1:1")

    def test_more_owners_than_the_cap_or_a_bad_base_keeps_the_base(self):
        self.assertEqual(pa.provenance_source_event_id("q:k9", 8, [0, 1, 2, 3, 4]), "q:k9")
        self.assertEqual(pa.provenance_source_event_id("probe:q:k9", 8, [1]), "probe:q:k9")
        self.assertEqual(pa.provenance_source_event_id("q:k9", -1, [1]), "q:k9")

    def test_marked_ids_fit_the_rpc_regex_and_the_coverage_suffix(self):
        key = "k" * 120
        wire = pa.provenance_source_event_id("q:" + key, 9999, [9995, 9996, 9997, 9998])
        self.assertTrue(pa.SOURCE_ID_RE.match(wire))
        self.assertLessEqual(len(wire + ":coverage:" + "0" * 32), 200)
        too_long = "q:" + "k" * 150
        self.assertEqual(pa.provenance_source_event_id(too_long, 1, [0]), too_long)

    def test_parse_round_trips_and_fails_closed(self):
        wire = pa.provenance_source_event_id("q:k5", 4, [0, 3])
        self.assertEqual(pa.parse_provenance(wire, "k5", 4), (0, 3))
        self.assertIsNone(pa.parse_provenance("q:k5", "k5", 4))
        self.assertIsNone(pa.parse_provenance(None, "k5", 4))
        self.assertEqual(pa.parse_provenance(wire, None, 4), (0, 3))   # no key column (API read)
        self.assertEqual(pa.parse_provenance(wire, "k4", 4), ())       # another key
        self.assertEqual(pa.parse_provenance(wire, "k5", 5), ())       # another index
        self.assertEqual(pa.parse_provenance("q:k5:cv1:4:", "k5", 4), ())
        self.assertEqual(pa.parse_provenance("q:k5:cv1:x:0", "k5", 4), ())
        self.assertEqual(pa.parse_provenance("q:k5:cv1:4:0.1.2.3.4", "k5", 4), ())


class TestSeals(unittest.TestCase):
    def test_first_seal_wins_and_is_a_frozen_copy(self):
        seals = pa.AnswerSeals()
        turns = [{"speaker": "bot", "text": "Q"}, {"speaker": "candidate", "text": "A"}]
        first = seals.seal("k1", exchange_id=1, revision=1, expected_index=0, source_event_id="q:k1",
                           turns=turns, covered=[], disposition="asked_answered")
        turns[1]["text"] = "changed"
        again = seals.seal("k1", exchange_id=2, revision=3, expected_index=0, source_event_id="q:k1:x",
                           turns=[{"speaker": "bot", "text": "Z"}], covered=["k2"], disposition=None)
        self.assertIs(again, first)
        self.assertEqual(first.turns_payload()[1]["text"], "A")
        payload = first.turns_payload()
        payload[0]["text"] = "mutated"
        self.assertEqual(first.turns_payload()[0]["text"], "Q")
        self.assertEqual(seals.counters["sealed"], 1)

    def test_committed_is_idempotent_and_per_key(self):
        seals = pa.AnswerSeals()
        self.assertFalse(seals.committed("k1"))
        seals.mark_committed("k1")
        seals.mark_committed("k1")
        self.assertTrue(seals.committed("k1"))
        self.assertFalse(seals.committed("k2"))
        self.assertEqual(seals.counters["committed"], 1)
        self.assertNotEqual(pa.AnswerSeals().leg, seals.leg)

    def test_the_module_has_no_wait(self):
        source = inspect.getsource(pa)
        for word in ("async ", "await ", "asyncio", "sleep(", "create_task"):
            self.assertNotIn(word, source.split('"""', 2)[2])


# ── Real coordinator ────────────────────────────────────────────────────────


class _TimedClient(FakeEventClient):
    """Records the virtual instant of every boundary request."""

    def __init__(self, clock_ref):
        super().__init__()
        self._clock_ref = clock_ref
        self.instants = []

    async def commit_boundary(self, session_id, question_key, expected_index, source_event_id, turns,
                              covered_question_keys=None, disposition=None):
        clock = self._clock_ref.get("clock")
        self.instants.append(None if clock is None else clock.now_ms)
        return await super().commit_boundary(
            session_id, question_key, expected_index, source_event_id, turns,
            covered_question_keys=covered_question_keys, disposition=disposition,
        )


class TestCarriedProvenance(_CarryCase):
    SCHEDULES = {
        "cancel_vetoed_frame": _Schedule(resume=0.3, frame=2.6, handle_drain=1.0),
        "cancel_no_frame": _Schedule(resume=0.3, frame=None),
        "early_resume": _Schedule(resume=0.1, frame=2.6, handle_drain=1.0),
    }

    def _run(self, profile, schedule):
        ref = {}
        client = _TimedClient(ref)

        async def scenario(clock):
            ref["clock"] = clock
            original = self.coordinator

            async def coordinator(**kwargs):
                kwargs.setdefault("client", client)
                return await original(**kwargs)
            self.coordinator = coordinator
            try:
                out = await self._scenario_with_answer(clock, schedule)
            finally:
                self.coordinator = original
            out["instants"] = list(client.instants)
            return out
        return self.run_virtual(scenario, profile)

    def test_the_next_boundary_names_the_answer_its_carried_words_continue(self):
        for name, schedule in self.SCHEDULES.items():
            for label, profile in (("S01", S01_ONLY), ("S01+S02", PREREQ), ("S01+S02+S04", ON)):
                with self.subTest(schedule=name, profile=label):
                    base = self._run(profile, schedule)
                    out = self._run(_with(profile), schedule)
                    self.assertEqual(out["keys"], ["k1", "k2"])
                    k1, k2 = out["boundaries"]
                    self.assertEqual(k1[2], "q:k1")                 # nothing carried: unchanged id
                    self.assertEqual(k2[2], "q:k2:cv1:1:0")         # k2 (index 1) carries k1's words
                    self.assertEqual(pa.parse_provenance(k2[2], "k2", 1), (0,))
                    self.assertIn(("candidate", _CONT), k2[3])
                    # Everything but the id is byte-identical to S22 off ...
                    self.assertEqual([b[:2] + b[3:] for b in out["boundaries"]],
                                     [b[:2] + b[3:] for b in base["boundaries"]])
                    self.assertEqual(base["boundaries"][1][2], "q:k2")
                    self.assertEqual(out["dispositions"], base["dispositions"])
                    # ... and so is the timing: zero added delay on every commit.
                    self.assertEqual(out["instants"], base["instants"])
                    self.assertEqual(out["objective_after_continuation"], _Q2)

    def test_flag_off_master_off_and_s01_off_are_byte_identical(self):
        schedule = self.SCHEDULES["cancel_vetoed_frame"]
        base = self._run(ON, schedule)
        out = self._run(_with(ON, "off"), schedule)
        self.assertEqual(out["boundaries"], base["boundaries"])
        self.assertEqual(out["instants"], base["instants"])
        all_on_master_off = dict(ON, PHONE_M036_BUNDLE="off")
        out = self._run(_with(all_on_master_off), schedule)
        base = self._run(all_on_master_off, schedule)
        self.assertEqual(out["boundaries"], base["boundaries"])
        self.assertEqual(out["instants"], base["instants"])
        s01_off = dict(ON, PHONE_INTERRUPTED_CREDIT_GUARD="off")
        self.assertEqual(self._run(_with(s01_off), schedule)["boundaries"],
                         self._run(s01_off, schedule)["boundaries"])
        master_off = dict(OFF, PHONE_M036_BUNDLE="off")
        self.assertEqual(self._run(_with(master_off), schedule)["boundaries"],
                         self._run(master_off, schedule)["boundaries"])


class _FailFirstCommitClient(FakeEventClient):
    """The first boundary request fails ambiguously (raises); later ones apply."""

    def __init__(self):
        super().__init__()
        self.requests = []

    async def commit_boundary(self, session_id, question_key, expected_index, source_event_id, turns,
                              covered_question_keys=None, disposition=None):
        self.requests.append((question_key, expected_index, source_event_id,
                              tuple((t["speaker"], t["text"]) for t in turns),
                              tuple(covered_question_keys or ()), disposition))
        if len(self.requests) == 1:
            raise RuntimeError("ambiguous transport failure")
        return await super().commit_boundary(
            session_id, question_key, expected_index, source_event_id, turns,
            covered_question_keys=covered_question_keys, disposition=disposition,
        )


class TestOneSealPerKey(_VirtualCoordinatorTest):
    _SECOND = "I have mainly handled supplier onboarding."

    async def _retry_scenario(self, clock):
        client = _FailFirstCommitClient()
        agent, session, state, client, hooks = await self.coordinator(client=client)
        try:
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, _FIRST)
            await asyncio.sleep(2.0)              # the first commit failed: cursor still k1
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, self._SECOND)  # a later boundary for the SAME key
            await asyncio.sleep(2.0)
            requests_before_duplicate = list(client.requests)
            # A late duplicate snapshot of the now-applied key.
            duplicate = {
                "question": state.questions[0], "prompt": "Q", "candidate": "late copy",
                "message": None, "expected_index": 0, "source_event_id": "q:k1",
                "covered_following_keys": [],
            }
            reply = await agent._on_advance(duplicate)
            seals = getattr(agent, "_m036_answer_seals", None)
            return {
                "requests": requests_before_duplicate,
                "after_duplicate": list(client.requests),
                "reply": reply,
                "terminal": dict(agent._native_terminal_reason),
                "counters": dict(seals.counters) if seals is not None else None,
                "keys": list(client.committed_keys),
            }
        finally:
            await self.close(hooks)

    def test_a_key_is_never_sent_under_one_id_with_changed_content(self):
        on = self.run_virtual(self._retry_scenario, _with(S01_ONLY))
        k1 = [r for r in on["requests"] if r[0] == "k1"]
        self.assertGreaterEqual(len(k1), 2)
        self.assertEqual(len({r for r in k1}), 1, "every k1 request is the sealed payload")
        self.assertIn(("candidate", _FIRST), k1[0][3])
        # The applied key is never requested again: one cursor advance.
        self.assertEqual(on["after_duplicate"], on["requests"])
        self.assertEqual(on["counters"]["already_committed"], 1)
        self.assertEqual(on["counters"]["committed"], 1)
        self.assertNotEqual(on["terminal"].get("reason"), "persistence_failure")

    def test_flag_off_keeps_the_inherited_requests(self):
        off = self.run_virtual(self._retry_scenario, S01_ONLY)
        k1 = [r for r in off["requests"] if r[0] == "k1"]
        # Inherited: the second boundary for k1 reuses the id with new words.
        self.assertEqual({r[2] for r in k1}, {"q:k1"})
        self.assertGreater(len({r[3] for r in k1}), 1)
        self.assertEqual(len(off["after_duplicate"]), len(off["requests"]) + 1)
        self.assertIsNone(off["counters"])


class TestSealedPreAudioSplit(_VirtualCoordinatorTest):
    """Review Y5: a split final before the reply's first audio, arriving after
    the in-flight commit has already read the answer (slow API), used to be
    appended to text no boundary reads again."""

    async def _scenario(self, clock):
        agent, session, state, client, hooks = await self.coordinator(
            client=_SlowFirstCommitClient(2.0),
        )
        try:
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, _FIRST)
            hooks["reply_handle"][0] = _FakeSpeech()
            hooks["reply_started"].set()
            await asyncio.sleep(1.0)              # commit read k1 at 0.65 s, request in flight
            split_context = await self.turn(hooks, _SPLIT)
            await asyncio.sleep(2.5)              # k1 lands
            # q2 plays in full and is answered.
            hooks["speech_first_audio"].set()
            hooks["latest_assistant"][0] = _Q2
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, _ANSWER_Q2)
            await asyncio.sleep(2.0)
            snap = self.snapshot(agent, client, hooks)
            snap["split_items"] = len(split_context.items)
            return snap
        finally:
            await self.close(hooks)

    def test_the_late_split_is_carried_with_its_owner(self):
        base = self.run_virtual(self._scenario, S01_ONLY)
        out = self.run_virtual(self._scenario, _with(S01_ONLY))
        self.assertEqual(out["keys"], ["k1", "k2"])
        # Inherited: the split reaches no boundary.
        self.assertNotIn(_SPLIT, str(base["boundaries"]))
        k1, k2 = out["boundaries"]
        self.assertEqual(k1[3], base["boundaries"][0][3])  # k1's sealed answer is unchanged
        self.assertIn(("candidate", _SPLIT), k2[3])
        self.assertEqual(k2[2], "q:k2:cv1:1:0")
        self.assertEqual(k2[3][-1], ("candidate", _ANSWER_Q2))
        self.assertEqual(out["keys"], base["keys"])
        self.assertEqual(out["answer_reasks"], base["answer_reasks"])

    def test_flag_off_and_master_off_are_unchanged(self):
        base = self.run_virtual(self._scenario, S01_ONLY)
        self.assertEqual(self.run_virtual(self._scenario, _with(S01_ONLY, "off"))["boundaries"],
                         base["boundaries"])
        master_off = dict(S01_ONLY, PHONE_M036_BUNDLE="off")
        self.assertEqual(self.run_virtual(self._scenario, _with(master_off))["boundaries"],
                         self.run_virtual(self._scenario, master_off)["boundaries"])


_Q3 = "What salary are you expecting?"
_COUNTER_HEAD = "Okay so how many rounds does"
_COUNTER_TAIL = "the interview process have?"
_CONFLICT_SPLIT = "I spent two years in sales and advisory roles."


class _SlowOrFailingFirstCommit(FakeEventClient):
    """The first boundary request takes ``delay`` virtual seconds and then
    applies, or raises (an ambiguous transport failure) when ``fail_first``."""

    def __init__(self, delay, fail_first=False):
        super().__init__()
        self.delay = delay
        self.fail_first = fail_first
        self.requests = []

    async def commit_boundary(self, session_id, question_key, expected_index, source_event_id, turns,
                              covered_question_keys=None, disposition=None):
        self.requests.append((question_key, expected_index, source_event_id,
                              tuple((t["speaker"], t["text"]) for t in turns)))
        if len(self.requests) == 1:
            await asyncio.sleep(self.delay)
            if self.fail_first:
                raise RuntimeError("ambiguous transport failure")
        return await super().commit_boundary(
            session_id, question_key, expected_index, source_event_id, turns,
            covered_question_keys=covered_question_keys, disposition=disposition,
        )


class TestSealedSplitSchedules(_VirtualCoordinatorTest):
    """Review S3 / N3: the behaviour S22 changes on a split final that arrives
    after the in-flight commit read the answer (three-question plan, slow or
    failing first commit, virtual clock)."""

    resume_facts = None

    async def coordinator(self, **kwargs):
        questions = [{"key": "k1", "text": "Tell me about your recent role.", "mandatory": True, "hint": None},
                     {"key": "k2", "text": _Q2, "mandatory": True, "hint": None},
                     {"key": "k3", "text": _Q3, "mandatory": True, "hint": None}]
        state = _default_state(questions=questions)
        state.resume_facts = dict(self.resume_facts or {})
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = questions[0]["text"]
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def _scenario(self, first, split, later, *, delay=2.0, fail_first=False):
        async def scenario(clock):
            client = _SlowOrFailingFirstCommit(delay, fail_first)
            agent, session, state, client, hooks = await self.coordinator(client=client)
            marks = []
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, first)
                marks.append(clock.now_ms)
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["reply_started"].set()
                await asyncio.sleep(1.0)          # the commit read k1 at 0.65 s
                await self.turn(hooks, split)
                marks.append(clock.now_ms)
                await asyncio.sleep(2.5)
                prompts = [_Q2, _Q3]
                for index, text in enumerate(later):
                    hooks["speech_first_audio"].set()
                    hooks["latest_assistant"][0] = prompts[min(index, 1)]
                    hooks["assistant_delivery_complete"].set()
                    await self.turn(hooks, text)
                    marks.append(clock.now_ms)
                    await asyncio.sleep(2.0)
                snap = self.snapshot(agent, client, hooks)
                snap["requests"] = list(client.requests)
                snap["marks"] = marks
                seals = getattr(agent, "_m036_answer_seals", None)
                snap["counters"] = dict(seals.counters) if seals is not None else None
                return snap
            finally:
                await self.close(hooks)
        return scenario

    def _both(self, *args, **kwargs):
        off = self.run_virtual(self._scenario(*args, **kwargs), S01_ONLY)
        on = self.run_virtual(self._scenario(*args, **kwargs), _with(S01_ONLY))
        return off, on

    def test_split_counter_question_after_commit_is_not_re_asked_under_s22(self):
        """S3(a), reviewer schedule X1: the commit read the first fragment and
        then applied. Off re-asks k1 although k1 is already durable, and k2's
        row then holds the notice answer twice. On: no re-ask of the committed
        key, the tail is carried to k2 with k1 named as its owner, and k2 holds
        the candidate's own answer once."""
        off, on = self._both(_COUNTER_HEAD, _COUNTER_TAIL, [_ANSWER_Q2])
        # Inherited (flag off), pinned as it is today.
        self.assertEqual(off["answer_reasks"], {"k1": 1})
        off_k2 = [b for b in off["boundaries"] if b[0] == "k2"]
        self.assertEqual(len(off_k2), 1)
        self.assertEqual([t for t in off_k2[0][3] if t == ("candidate", _ANSWER_Q2)],
                         [("candidate", _ANSWER_Q2)] * 2)
        # S22 on.
        self.assertEqual(on["answer_reasks"], {})
        self.assertEqual(on["keys"], ["k1", "k2"])
        k1, k2 = on["boundaries"]
        self.assertEqual(k1, off["boundaries"][0])          # k1's bytes unchanged
        self.assertEqual(k2[2], "q:k2:cv1:1:0")
        self.assertEqual(k2[3], (("bot", _Q2), ("candidate", _COUNTER_TAIL),
                                 ("candidate", _ANSWER_Q2)))
        self.assertEqual(len(on["requests"]), 2, "one request per committed key")
        self.assertEqual(on["marks"], off["marks"], "no added delay on any hook")

    def test_a_commit_that_already_failed_does_not_suppress_the_re_ask(self):
        """S3(b): the in-flight commit read k1 and then FAILED (ambiguous)
        before the split counter-question arrived. k1 is still the current
        question, so the inherited coalesced re-ask of k1 is correct and S22
        must not suppress it (it suppresses it only while the read commit is in
        flight or applied)."""
        off, on = self._both(_COUNTER_HEAD, _COUNTER_TAIL, [], delay=0.1, fail_first=True)
        self.assertEqual(off["answer_reasks"], {"k1": 1})
        self.assertEqual(on["answer_reasks"], off["answer_reasks"])
        self.assertEqual(on["marks"], off["marks"])
        self.assertNotIn(_COUNTER_TAIL, str(on["boundaries"]))   # nothing carried to another key

    def test_a_commit_that_fails_after_the_skip_is_bounded(self):
        """S3(b), the rare branch S22 cannot see in time: the split arrives
        while the read commit is still in flight (re-ask skipped), and the
        request then fails ambiguously. Bounded: no halt, every k1 request is
        the identical sealed payload, k1 is applied once, and no later answer
        is ever sent under k1's id with different words."""
        later = [_ANSWER_Q2, "Around twelve lakh per year.", "No questions, thanks."]
        off, on = self._both(_COUNTER_HEAD, _COUNTER_TAIL, later, fail_first=True)
        self.assertNotEqual(on["terminal"].get("reason"), "persistence_failure")
        k1 = [r for r in on["requests"] if r[0] == "k1"]
        self.assertGreaterEqual(len(k1), 2)
        self.assertEqual(len(set(k1)), 1, "every k1 request is the sealed payload")
        self.assertEqual(on["counters"]["committed"], len(on["keys"]))
        self.assertEqual(on["keys"].count("k1"), 1)
        self.assertEqual(on["marks"], off["marks"])

    def test_words_that_raised_a_conflict_are_not_carried(self):
        """N3: a sealed split whose merged text raises the résumé conflict is
        rerouted to the clarification; its words must not ride the next key's
        boundary (flag off they reach no boundary either)."""
        self.resume_facts = {"current_role": {"title": "Data Engineer"}}
        try:
            off, on = self._both(_FIRST, _CONFLICT_SPLIT, [_ANSWER_Q2], delay=2.0)
        finally:
            self.resume_facts = None
        self.assertNotIn(_CONFLICT_SPLIT, str(off["boundaries"]))
        self.assertNotIn(_CONFLICT_SPLIT, str(on["boundaries"]))
        self.assertEqual(on["marks"], off["marks"])


class TestProvenanceUnfitIsLogged(unittest.TestCase):
    """N2: a boundary that carries words but whose marked id cannot be built
    (too many owners, or a long key) falls back to the bare id; that fallback
    gets its own log category instead of looking like nothing was carried."""

    def test_the_seal_log_names_the_unfit_fallback(self):
        source = inspect.getsource(agent_mod._run_native_phone_screening)
        self.assertIn('"assembly_provenance_unfit"', source)
        self.assertTrue(pa.provenance_unfit("q:k9", [0, 1, 2, 3, 4], "q:k9"))
        self.assertFalse(pa.provenance_unfit("q:k9", [], "q:k9"))
        self.assertFalse(pa.provenance_unfit("q:k9", [1], "q:k9:cv1:8:1"))


class TestSealAttemptInFlight(unittest.TestCase):
    def test_holds_only_while_in_flight_or_once_applied(self):
        seals = pa.AnswerSeals()
        self.assertFalse(seals.holds("k1"))
        seals.begin_attempt("k1")
        self.assertTrue(seals.holds("k1"))
        seals.end_attempt("k1")
        self.assertFalse(seals.holds("k1"), "a failed attempt no longer holds the answer")
        seals.begin_attempt("k1")
        seals.begin_attempt("k1")
        seals.end_attempt("k1")
        self.assertTrue(seals.holds("k1"), "attempts are counted")
        seals.end_attempt("k1")
        seals.mark_committed("k1")
        self.assertTrue(seals.holds("k1"))
        self.assertFalse(seals.holds("k2"))


from tests import test_m036_general_followups as s13  # noqa: E402
from tests import test_phone_overlap_merge as overlap_tests  # noqa: E402


class TestAnswerAssemblyLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_answer_assembly"}


class TestTerminalFlushUsesTheSeal(s13._S13Coordinator):
    """Review Y6: the S13 terminal flush is the second commit site; it goes
    through the same per-key seal and is byte-identical to S22 off."""

    FIRST = "I used to handle around 120 calls daily."

    def test_held_answer_flushed_once_with_the_inherited_bytes(self):
        guarded = dict(s13.ON, PHONE_INTERRUPTED_CREDIT_GUARD="on")

        def run(profile):
            return self.run_virtual(
                lambda clock: self.run_turns(clock, [self.FIRST], end="hangup"), profile)
        off, on = run(guarded), run(_with(guarded))
        self.assertEqual(on["held_before_end"], "k1", "the follow-up was pending at the end")
        self.assertEqual(on["keys"], ["k1"], "committed exactly once")
        self.assertIn("general_terminal_flush", on["s13"])
        self.assertEqual(on["boundaries"], off["boundaries"])
        self.assertEqual(on["outcomes"], off["outcomes"])
        self.assertEqual(on["boundaries"][0][2], "q:k1")


from tests import test_m036_phone_simulator as simtests  # noqa: E402


class TestSimulatorAuditReadsProvenance(simtests.TestCarriedContinuationAudit):
    """The simulator's evidence audit reads the S22 marker instead of the
    shape / worker-label rule (the inherited cases above still hold for
    unmarked boundaries)."""

    def marked(self, owner_index, *, carried=None, gap=False):
        carried = carried or self.carried6
        rows = [{"question_key": "recent_role", "expected_index": 0, "source_event_id": "q:recent_role",
                 "turns": [self.bot1, self.answer5]}]
        index = 1
        if gap:
            rows.append({"question_key": "other", "expected_index": 1, "source_event_id": "q:other",
                         "turns": [self.bot2, {**self.answer8, "text": "Something else."}]})
            index = 2
        rows.append({"question_key": "notice", "expected_index": index,
                     "source_event_id": pa.provenance_source_event_id("q:notice", index, [owner_index]),
                     "turns": [self.bot2, carried, self.answer8]})
        return rows

    def test_a_marked_carry_is_judged_by_its_named_owner_without_labels(self):
        for labels in (None, 0, 1):
            with self.subTest(labels=labels):
                result = self.audit(self.marked(0), carry_labels=labels)
                self.assertEqual(result["wrong_owner_turn_ids"], [])
                self.assertEqual(result["carried_continuation_turn_ids"], [6])

    def test_a_marked_carry_may_skip_a_boundary_when_its_owner_is_named(self):
        result = self.audit(self.marked(0, gap=True), carry_labels=None)
        self.assertEqual(result["carried_continuation_turn_ids"], [6])

    def test_a_marker_naming_another_owner_is_wrong_owner_even_when_labelled(self):
        for owner in (1, 2):
            with self.subTest(owner=owner):
                result = self.audit(self.marked(owner), carry_labels=1)
                self.assertEqual(result["wrong_owner_turn_ids"], [6])

    def test_a_marked_boundary_with_the_words_as_its_answer_is_wrong_owner(self):
        stamped = dict(self.carried6, turn_started_at_ms=5)
        self.assertEqual(self.audit(self.marked(0, carried=stamped), carry_labels=1)["wrong_owner_turn_ids"], [6])


class TestCommitSitesAllGoThroughTheSeal(unittest.TestCase):
    def test_every_boundary_request_site_is_seal_aware(self):
        source = inspect.getsource(agent_mod._run_native_phone_screening)
        sites = source.count("events.commit_boundary(")
        # on_advance: one sealed request and the inherited one (flag off);
        # the S13 terminal flush: one request fed from the seal when on.
        self.assertEqual(sites, 3)
        self.assertIn("m036_seal.source_event_id, turns, list(m036_seal.covered)", source)
        self.assertIn("session_id, question.key, flush_index, flush_source, turns, flush_covered", source)


if __name__ == "__main__":
    unittest.main()
