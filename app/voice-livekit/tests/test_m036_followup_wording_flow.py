"""S13 model-worded follow-ups through the real coordinator. Synthetic, no providers.

`PHONE_FOLLOWUP_WORDING=model` (default): the code tells the model which part
is missing and what the answer already covered; the model words the
follow-up; after the line exists a pure check reads the bot's ACTUAL line and
says whether it asked the missing part. On drift the one follow-up is spent
and the call moves on exactly as when no follow-up is possible. Code never
authors, substitutes or appends follow-up question text. `fixed` is the
rollback (pinned by tests.test_m036_s13_fixed_golden).

The bot lines below are scripted stand-ins for model output (varied: clean,
drifted, two questions, next topic, no question); they are never evidence of
what the model says (that is the measurement harness).
"""
from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import patch

from tests import test_m036_general_followups as s13
from tests import test_m036_s13_fixed_golden as golden
from tests import test_m036_warm_facts as warm
import agent as agent_mod
import phone
import phone_question_slots as slots
import phone_warm_facts

MODEL = {**s13.ON, "PHONE_FOLLOWUP_WORDING": "model"}
DEFAULT = {k: v for k, v in s13.ON.items() if k != "PHONE_FOLLOWUP_WORDING"}
FIXED = golden.FIXED
Q = s13.Q
NEXT_Q = s13.NEXT_Q
PAIR = golden._PAIR
RIDER = agent_mod._phone_followup_rider(
    phone_warm_facts.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER))


def model_instruction(missing, covered, slot_key):
    joined = covered[0] if len(covered) == 1 else ", ".join(covered[:-1]) + " and " + covered[-1]
    text = agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_INSTRUCTION.format(covered=joined, missing=missing)
    note = slots.PART_ACK_NOTE.get(slot_key)
    return text + " " + note if note else text


def fixed_texts():
    """Every fixed follow-up sentence, formatted for both q4 places and both
    q9 cities, alone and after the lead."""
    plans = dict(Q)
    plans["q4b"] = Q["q4"].replace("Koramangala Bangalore", "HSR Layout")
    plans["q9b"] = Q["q9"].replace("Bangalore", "Hyderabad")
    out = set()
    for text in plans.values():
        resolved = slots.resolve_question_spec(text)
        if resolved is None:
            continue
        shape = resolved[0].spec_id.split(".")[0]
        for slot in resolved[0].slots:
            ask = slots.followup_ask(resolved, shape + "." + slot.slot_id)
            if ask is not None:
                out |= {ask[0], ask[1]}
    return sorted(out)


FIXED_TEXTS = fixed_texts()


class ModelRun(golden.GoldenRun):
    """The S13 harness. `bot` scripts the model's follow-up line(s): when a
    model follow-up is held, the next delivered line is the scripted one,
    reported first through the production hook the guarded node calls once a
    generation passed its checks."""

    bot: list = []

    async def run_turns(self, clock, turns, *, bot=(), **kwargs):
        self._bot = list(bot)
        result = await super().run_turns(clock, turns, **kwargs)
        # The one per-call mode line (model only, M5) is counted apart.
        result["wording_logs"] = [c for c in result["s13"] if c.startswith("followup_wording_")]
        result["s13"] = [c for c in result["s13"] if not c.startswith("followup_wording_")]
        return result

    def deliver(self, hooks, text):
        agent = hooks["agent"]
        held = agent._general_followup
        if getattr(self, "_bot", None) and held.get("wording") == "model" and held.get("key") is not None:
            text = self._bot.pop(0)
            hook = getattr(agent, "_on_model_followup_line", None)
            if callable(hook) and text:
                hook(text)
        super().deliver(hooks, text)


class _Case(ModelRun):
    def go(self, questions, turns, profile=MODEL, **options):
        self.QUESTIONS = questions

        def scenario(clock):
            return self.run_turns(clock, turns, **options)
        return self.run_virtual(scenario, profile)


class TestAuthoring(_Case):
    def test_model_mode_hands_the_model_facts_not_a_sentence(self):
        first = "I used to handle around 120 calls daily."
        result = self.go(PAIR("q3"), [first, "About three hours."],
                         bot=["120 calls is a full day. And how much talk time did you average?"])
        held = result["trace"][0]
        missing = "about how much talk time they averaged per day"
        covered = ["roughly how many calls they handled per day"]
        self.assertIn(model_instruction(missing, covered, "q3.talk_time") + RIDER, held["instructions"])
        # Owner (warmth): q3.talk_time has no note; the instruction itself asks
        # for a specific acknowledgement.
        self.assertNotIn("q3.talk_time", slots.PART_ACK_NOTE)
        self.assertIn("specific", held["instructions"])
        self.assertNotEqual(RIDER, phone_warm_facts.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER),
                            "the follow-up rider swaps the restate-their-words opening")
        for text in FIXED_TEXTS:
            self.assertNotIn(text, held["instructions"])
        # The ordinary snapshot: opener + the planned question (D5 recovery).
        self.assertTrue(held["fallback"].endswith(result["questions"][0]), held["fallback"])
        self.assertEqual(held["objective"], result["questions"][0])
        authorized = [row for row in result["authorized"]
                      if row[1].get("control_text") == agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_CONTROL]
        self.assertEqual(len(authorized), 1)
        self.assertEqual(authorized[0][0], result["questions"][0])
        self.assertEqual(result["s13"], ["general_hold", "general_followup_delivered",
                                         "general_response_accepted"])
        self.assertEqual(result["keys"], ["k1"])
        words = self.words(result, "k1")
        self.assertIn(first, words)
        self.assertIn("About three hours.", words)
        self.assertEqual(result["trace"][1]["objective"], result["questions"][1])

    def test_default_value_is_model(self):
        result = self.go(PAIR("q3"), ["I used to handle around 120 calls daily.", "About three hours."],
                         profile=DEFAULT, bot=["Got it. And how much talk time did you average?"])
        self.assertIn("general_followup_delivered", result["s13"])
        self.assertEqual(result["wording_logs"], ["followup_wording_model"])
        fixed = self.go(PAIR("q3"), ["I used to handle around 120 calls daily.", "About three hours."],
                        profile=FIXED)
        self.assertEqual(fixed["wording_logs"], [], "fixed logs nothing new (M5)")

    def test_descriptions_never_reach_the_control_text_and_a_natural_ask_is_not_an_echo(self):
        control = agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_CONTROL
        for label in slots.PART_LABEL.values():
            self.assertNotIn(label.split("{")[0][:30], control)
        line = "MBA programs, got it. And do you have any experience selling tech courses?"
        reason = phone.phone_generated_reply_rejection_reason(
            line, Q["q10"], allow_closing=False, control_text=control,
            candidate_text="I sold MBA programs.", enforce_objective=True)
        self.assertNotEqual(reason, "instruction_echo")
        for text in (agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_INSTRUCTION, control,
                     agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_REASK_INSTRUCTION,
                     agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_REPEAT_INSTRUCTION):
            self.assertNotRegex(text.lower(), r"record|consent|opt[- ]?out|appeal|jurisdiction")
            self.assertNotRegex(text, r"\d")

    def test_one_generation_attribute_is_set_and_cleared(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "I used to handle around 120 calls daily.")
                armed = agent._m036_model_followup
                self.deliver(hooks, "Got it. And how much talk time did you average?")
                await self.turn(hooks, "About three hours.")
                return armed, agent._m036_model_followup
            finally:
                await self.close(hooks)
        self.QUESTIONS = PAIR("q3")
        armed, after = self.run_virtual(scenario, MODEL)
        self.assertIs(armed, True)
        self.assertIs(after, False, "the next authorization clears it")

    def test_the_missing_parts_check_is_handed_to_the_guard_and_cleared(self):
        """Final review M1: the held part's asked-check rides with the one
        generation, so the S09 guard keeps a sentence naming that part."""
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "I used to handle around 120 calls daily.")
                part = getattr(agent, "_m036_model_followup_part", None)
                self.deliver(hooks, "Got it. And how much talk time did you average?")
                await self.turn(hooks, "About three hours.")
                return part, getattr(agent, "_m036_model_followup_part", None)
            finally:
                await self.close(hooks)
        self.QUESTIONS = PAIR("q3")
        part, after = self.run_virtual(scenario, MODEL)
        self.assertIs(part, slots.followup_part_pattern("q3.talk_time"))
        self.assertIsNotNone(part)
        self.assertIsNone(after, "the next authorization clears it")


class TestM1GuardsOnTheModelFollowup(unittest.IsolatedAsyncioTestCase):
    """M1: the S09 stream guards (name cap, acknowledgement guard) on a
    clarification-policy generation: off today; on for a model-worded
    follow-up generation only."""

    REPLY = warm.TestFixCLlmNodeWiring.REPLY

    async def _run_with(self, env, model_followup):
        harness = warm.TestFixCLlmNodeWiring("test_off_and_master_off_stream_is_unchanged")
        build = harness._agent

        def agent_factory():
            agent = build()
            agent._turn_policy = "clarification"
            if model_followup:
                agent._m036_model_followup = True
            return agent
        harness._agent = agent_factory
        out = await harness._run(env)
        self.categories = harness.categories
        return out

    async def test_clarification_stream_is_untouched_unless_it_is_a_model_follow_up(self):
        self.assertEqual(await self._run_with(warm.WARM_ONLY, False), self.REPLY)
        self.assertEqual(self.categories, [])
        out = await self._run_with(warm.WARM_ONLY, True)
        self.assertEqual(out, "No worries at all, Ravi. Are you living in Bangalore?")
        self.assertEqual(self.categories, ["ack_unsupported_dropped"])

    async def test_off_and_master_off_stream_is_unchanged(self):
        for env in (warm.OFF, warm.MASTER_OFF):
            self.assertEqual(await self._run_with(env, True), self.REPLY)

    #: Warm follow-ups: a mild remark is spoken; a verdict on the candidate
    #: is still replaced on a model follow-up.
    JUDGED = ("Right, you'd be a great fit for the team. "
              "Are you living in Bangalore?")
    MILD = ("Right, so the calling volume was a big part of your day. "
            "Are you living in Bangalore?")

    async def _run_reply(self, reply, env, model_followup, policy, part=None):
        saved = warm.TestFixCLlmNodeWiring.REPLY
        warm.TestFixCLlmNodeWiring.REPLY = reply
        try:
            harness = warm.TestFixCLlmNodeWiring("test_off_and_master_off_stream_is_unchanged")
            build = harness._agent

            def agent_factory():
                agent = build()
                agent._turn_policy = policy
                if model_followup:
                    agent._m036_model_followup = True
                if part is not None:
                    agent._m036_model_followup_part = slots.followup_part_pattern(part)
                return agent
            harness._agent = agent_factory
            return await harness._run(env)
        finally:
            warm.TestFixCLlmNodeWiring.REPLY = saved

    async def test_a_judged_acknowledgement_is_replaced_on_a_model_follow_up_only(self):
        """Tune: the follow-up judgement patterns run on a model follow-up
        generation; an ordinary substantive reply is read as before."""
        out = await self._run_reply(self.JUDGED, warm.WARM_ONLY, True, "clarification")
        self.assertEqual(out, "Right, thank you. Are you living in Bangalore?")
        for policy in ("substantive", "clarification"):
            with self.subTest(policy=policy):
                self.assertEqual(
                    await self._run_reply(self.JUDGED, warm.WARM_ONLY, False, policy), self.JUDGED)
        for env in (warm.OFF, warm.MASTER_OFF):
            with self.subTest(env=sorted(env.items())[:2]):
                self.assertEqual(await self._run_reply(self.JUDGED, env, True, "clarification"), self.JUDGED)

    async def test_a_mild_remark_is_spoken_on_a_model_follow_up(self):
        """Owner (warmth): the mild remark the earlier tune replaced is now
        spoken as the model said it, on a follow-up and everywhere else."""
        self.assertEqual(await self._run_reply(self.MILD, warm.WARM_ONLY, True, "clarification"), self.MILD)
        self.assertEqual(await self._run_reply(self.MILD, warm.WARM_ONLY, False, "substantive"), self.MILD)

    CUELESS = ("Got it, you'd do well here. And your talk time on those calls through the day. "
               "Just a rough figure works.")

    async def test_a_cueless_question_naming_the_missing_part_survives_the_guarded_node(self):
        """Final review M1, through the real guarded `llm_node`: the judged
        acknowledgement is replaced, the question sentence (no "?", no cue
        word, not the last sentence) is kept because it names the part."""
        out = await self._run_reply(self.CUELESS, warm.WARM_ONLY, True, "clarification", part="q3.talk_time")
        self.assertEqual(out, "Got it, thank you. And your talk time on those calls through the day. "
                              "Just a rough figure works.")
        # Never a follow-up: read exactly as before (the part is ignored).
        self.assertEqual(
            await self._run_reply(self.CUELESS, warm.WARM_ONLY, False, "clarification", part="q3.talk_time"),
            self.CUELESS)
        for env in (warm.OFF, warm.MASTER_OFF):
            with self.subTest(env=sorted(env.items())[:2]):
                self.assertEqual(
                    await self._run_reply(self.CUELESS, env, True, "clarification", part="q3.talk_time"),
                    self.CUELESS)


class TestProductionHookInTheGuardedNode(unittest.IsolatedAsyncioTestCase):
    """MF2: the production `llm_node` (buffered, guarded path) hands a passed
    model follow-up line to the coordinator ONCE, before its question is
    released; never a rejected line; never when the one-generation flag is
    off; and the coordinator never arms the flag under fixed / child off /
    master off."""

    PASSED = "Got it, mostly calls. And how much talk time did you average on those calls?"
    NO_PREFIX = "And how much talk time did you average on those calls?"
    REJECTED = "Thanks for sharing that with me."

    async def test_the_cut_re_ask_is_not_reply_checked_as_today(self):
        """Pinned as found (pre-existing, every interrupted re-ask): the
        `interrupted_reask` policy streams the line unchecked, so a re-ask
        with no question is spoken as is (no hard veto, no recovery) and the
        passed-line hook never fires on it; the delivery check at the next
        turn then spends the follow-up."""
        events = await self._run(self.REJECTED, armed=True, policy="interrupted_reask")
        self.assertNotIn(("rejected",), events)
        self.assertEqual("".join(e[1] for e in events if e[0] == "audio"), self.REJECTED)
        self.assertEqual([e for e in events if e[0] == "hook"], [])

    async def _run(self, reply, *, armed, env=MODEL, policy="clarification"):
        from dataclasses import dataclass

        @dataclass
        class Settings:
            tool_choice: str = "auto"
        events: list = []

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions

            async def llm_node(self, chat_ctx, tools, model_settings):
                async def chunks():
                    for i in range(0, len(reply), 5):
                        yield reply[i:i + 5]
                return chunks()

        agent = phone.phone_agent_class(BaseAgent)(
            "instructions", client=warm.MagicMock(), attempt_id="a", say=warm.MagicMock(),
            native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS,
        )
        agent.authorize_screening()
        agent._turn_policy = policy
        agent.authorize_generation(Q["q3"], phase="screening",
                                   control_text=agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_CONTROL)
        agent._generation_candidate_text = "I used to handle around 120 calls daily."
        agent._m036_model_followup = armed
        agent._on_model_followup_line = lambda speech: events.append(("hook", speech))
        agent._on_generation_empty = lambda *a: events.append(("rejected",))
        with patch.dict(os.environ, env, clear=False), patch.object(phone, "_log", warm.MagicMock()):
            async for chunk in agent.llm_node(None, [], Settings()):
                if isinstance(chunk, str):
                    events.append(("audio", chunk))
        return events

    def _audio_before_hook(self, events):
        index = events.index(("hook", events[[e[0] for e in events].index("hook")][1]))
        return "".join(e[1] for e in events[:index] if e[0] == "audio")

    async def test_a_passed_line_is_reported_once_before_its_question_plays(self):
        for line in (self.PASSED, self.NO_PREFIX):
            with self.subTest(line=line):
                events = await self._run(line, armed=True)
                hooks = [e for e in events if e[0] == "hook"]
                self.assertEqual(hooks, [("hook", line)])
                self.assertNotIn("?", self._audio_before_hook(events))
                self.assertNotIn("how much", self._audio_before_hook(events))
                self.assertEqual("".join(e[1] for e in events if e[0] == "audio"), line)
        events = await self._run(self.NO_PREFIX, armed=True)
        self.assertEqual(events[0][0], "hook", "no prefix: reported before any audio")

    async def test_a_rejected_line_is_never_reported(self):
        events = await self._run(self.REJECTED, armed=True)
        self.assertIn(("rejected",), events)
        self.assertEqual([e for e in events if e[0] == "hook"], [])

    async def test_never_reported_when_the_flag_is_off(self):
        for armed in (False, None, "yes"):
            with self.subTest(armed=armed):
                events = await self._run(self.PASSED, armed=armed)
                self.assertEqual([e for e in events if e[0] == "hook"], [])

    def test_fixed_child_off_and_master_off_never_arm_or_install_the_hook(self):
        class Probe(_Case):
            def runTest(self):  # pragma: no cover - harness entry only
                pass
        for profile in (FIXED, s13.CHILD_OFF, s13.MASTER_OFF, s13.PREREQ_OFF):
            with self.subTest(profile=sorted(profile.items())[:3]):
                probe = Probe()
                probe.QUESTIONS = PAIR("q3")

                async def scenario(clock, probe=probe):
                    agent, session, state, client, hooks = await probe.coordinator()
                    try:
                        hooks["assistant_delivery_complete"].set()
                        await probe.turn(hooks, "I used to handle around 120 calls daily.")
                        return (getattr(agent, "_m036_model_followup", False),
                                hasattr(agent, "_on_model_followup_line"))
                    finally:
                        await probe.close(hooks)
                armed, hooked = probe.run_virtual(scenario, profile)
                self.assertIs(bool(armed), False)
                self.assertIs(hooked, False)


class TestDeliveryVerdicts(_Case):
    FIRST = "I used to handle around 120 calls daily."

    def run_line(self, line, reply="About three hours.", questions=None, first=None):
        return self.go(questions or PAIR("q3"), [first or self.FIRST, reply], bot=[line])

    def test_delivered_line_reads_the_reply_against_the_part(self):
        result = self.run_line("That's a busy day! And how much talk time did that add up to?")
        self.assertEqual(result["s13"], ["general_hold", "general_followup_delivered",
                                         "general_response_accepted"])

    def test_every_drift_is_spent_and_the_call_moves_on(self):
        delivered = self.run_line("Got it. And how much talk time did you average?")
        cases = {
            "other_part": "Got it. And how many calls was that per day?",
            "two_questions": "Okay. How much talk time did you get, and how many calls did you make?",
            "guessed_figure": "So about four hours of talk time then?",
            "no_question": "Thanks for sharing that with me.",
        }
        for reason, line in cases.items():
            with self.subTest(reason=reason):
                result = self.run_line(line)
                self.assertEqual(result["s13"], ["general_hold", "general_followup_drift",
                                                 "general_slot_unread"])
                drift = [row[2] for row in result["logs"]
                         if row[2].get("error_category") == "general_followup_drift"]
                self.assertEqual(drift[0].get("rejection_reason"), reason)
                for key in ("keys", "outcomes", "answer_reasks", "interrupt_reasks", "drift_reasks",
                            "ledger", "held"):
                    self.assertEqual(result[key], delivered[key], key)
                self.assertIn(self.FIRST, self.words(result, "k1"))
                self.assertIn("About three hours.", self.words(result, "k1"))
                self.assertEqual(result["trace"][1]["objective"], result["questions"][1], "no re-ask")
                for text in FIXED_TEXTS:
                    self.assertNotIn(text, result["trace"][1]["instructions"])

    def test_unconfirmed_is_logged_apart_from_drift(self):
        result = self.run_line("Got it. How long have you been doing inside sales?")
        self.assertEqual(result["s13"], ["general_hold", "general_followup_unconfirmed",
                                         "general_slot_unread"])

    def test_next_topic_drift(self):
        questions = (("k1", Q["q7"]), ("k2", Q["q8"]), ("k3", NEXT_Q))
        result = self.go(questions, ["I am open to negotiation.", "One month."],
                         bot=["Okay. How much notice do you need to give?"])
        drift = [row[2].get("rejection_reason") for row in result["logs"]
                 if row[2].get("error_category") == "general_followup_drift"]
        self.assertEqual(drift, ["next_topic"])
        self.assertEqual(result["keys"][0], "k1")

    def test_a_yes_to_a_drifted_binary_question_is_never_credited(self):
        questions = PAIR("q10")
        good = self.go(questions, ["I sold MBA programs for working professionals.", "Yes."],
                       bot=["MBA programs, okay. And have you sold any tech courses?"])
        self.assertIn("general_response_accepted", good["s13"])
        drifted = self.go(questions, ["I sold MBA programs for working professionals.", "Yes."],
                          bot=["MBA programs, okay. Which other courses did you handle?"])
        self.assertNotIn("general_response_accepted", drifted["s13"])
        self.assertIn("general_slot_unread", drifted["s13"])

    def test_every_log_field_is_allowlisted(self):
        import observability
        allowed = set(observability._ALLOWED_META_KEYS) | {"error_type"}
        result = self.run_line("Got it. And how many calls was that per day?")
        for _method, _args, fields in result["logs"]:
            if fields.get("error_type") == "phone_general_followup":
                self.assertLessEqual(set(fields), allowed, fields)


class TestRecoveryAndRepeat(_Case):
    FIRST = "I used to handle around 120 calls daily."

    def test_a_rejected_generation_speaks_the_ordinary_snapshot_never_fixed_text(self):
        result = self.go(PAIR("q3"), [self.FIRST, "About three hours."], recover=True)
        spoken = [row["text"] for row in result["says"]]
        self.assertEqual(len(spoken), 2)
        self.assertTrue(spoken[1].endswith(result["questions"][0]), spoken[1])  # D5, stated plainly
        for text in FIXED_TEXTS:
            self.assertFalse(any(text in line for line in spoken), text)
        self.assertIn("general_followup_recovered", result["s13"])
        # N7: the recovery spoke the planned question, so the delivery check
        # does not judge it as a drifted follow-up; the part stays unread.
        self.assertEqual(result["s13"], ["general_hold", "general_followup_recovered",
                                         "general_slot_unread"])

    def test_once_the_models_line_passed_recovery_replays_its_own_question(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, self.FIRST)
                line = "Busy days! And how much talk time did you average on those calls?"
                agent._on_model_followup_line(line)
                return dict(agent._endpointing_reply_snapshot)
            finally:
                await self.close(hooks)
        self.QUESTIONS = PAIR("q3")
        snapshot = self.run_virtual(scenario, MODEL)
        clause = "And how much talk time did you average on those calls?"
        self.assertEqual(snapshot["fallback_without_prefix"], clause)  # M2: tail veto / yield
        self.assertTrue(snapshot["fallback"].endswith(clause))
        self.assertNotIn(Q["q3"], snapshot["fallback"])

    def test_requested_repeat_replays_the_models_own_question(self):
        line = "Busy days! And how much talk time did you average on those calls?"
        result = self.go(PAIR("q3"), [self.FIRST, "Sorry, can you repeat that please", "Three hours."],
                         bot=[line])
        repeat = result["trace"][1]
        clause = "And how much talk time did you average on those calls?"
        self.assertTrue(repeat["fallback"].endswith(clause), repeat["fallback"])
        self.assertNotIn(result["questions"][0], repeat["fallback"])
        self.assertIn(clause, repeat["instructions"])
        for text in FIXED_TEXTS:
            self.assertNotIn(text, repeat["instructions"])
        self.assertEqual(result["keys"], ["k1"])

    def test_cut_follow_up_is_re_asked_in_the_models_words_once(self):
        result = self.go(PAIR("q3"), [self.FIRST, "About three hours."],
                         fragment=(0, "mostly inbound ones"))
        reask = result["trace"][0]
        self.assertIn("they have not yet said about how much talk time they averaged per day", reask["instructions"])
        self.assertIn("general_interrupted_reask", result["s13"])
        self.assertEqual(result["interrupt_reasks"], {"k1": 1})
        for text in FIXED_TEXTS:
            self.assertNotIn(text, reask["instructions"])
            self.assertNotIn(text, reask["fallback"] or "")


class TestRepeatAfterADriftedFollowUp(_Case):
    """Review int4c M3: a repeat request after a model follow-up that did NOT
    ask the missing part never replays that line (it would ask an answered
    part again, or two questions); the model re-asks only the missing part."""

    FIRST = "I used to handle around 120 calls daily."
    MISSING = "they have not yet said about how much talk time they averaged per day"

    def _repeat(self, line):
        result = self.go(PAIR("q3"), [self.FIRST, "Sorry, can you repeat that please", "Three hours."],
                         bot=[line])
        return result, result["trace"][1]

    def test_other_part_drift_is_never_replayed(self):
        drifted = "And how many calls was that per day?"
        result, repeat = self._repeat("Got it. " + drifted)
        self.assertNotIn(drifted, repeat["instructions"])
        self.assertNotIn(drifted, repeat["fallback"] or "")
        self.assertIn(self.MISSING, repeat["instructions"])
        self.assertIn("general_followup_repeat_reworded", result["s13"])
        for text in FIXED_TEXTS:
            self.assertNotIn(text, repeat["instructions"])
        self.assertEqual(result["keys"], ["k1"])

    def test_two_question_drift_is_never_replayed(self):
        drifted = "How much talk time did you get, and how many calls did you make?"
        result, repeat = self._repeat("Okay. " + drifted)
        self.assertNotIn(drifted, repeat["instructions"])
        self.assertNotIn(drifted, repeat["fallback"] or "")
        self.assertIn(self.MISSING, repeat["instructions"])
        self.assertIn("general_followup_repeat_reworded", result["s13"])
        self.assertEqual(result["keys"], ["k1"])

    def test_a_delivered_follow_up_is_still_replayed_verbatim(self):
        clause = "And how much talk time did you average on those calls?"
        result, repeat = self._repeat("Busy days! " + clause)
        self.assertTrue(repeat["fallback"].endswith(clause), repeat["fallback"])
        self.assertIn(clause, repeat["instructions"])
        self.assertNotIn("general_followup_repeat_reworded", result["s13"])


class TestSplitFinalKeepsTheModelsLine(_Case):
    """MF1: a split final that keeps the held line (the continuation still
    misses the part) re-arms the turn; it must not wipe the model's passed
    line, or a later yield / tail / stall would re-ask the answered part."""

    FIRST = "I used to handle around 120 calls daily."
    LINE = "Got it, mostly calls. And how much talk time did you average on those calls?"
    CLAUSE = "And how much talk time did you average on those calls?"
    MORE = "Most of them were inbound calls from parents."

    def _split(self, passed):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, self.FIRST)
                if passed:
                    agent._on_model_followup_line(self.LINE)  # the guarded node passed it
                hooks["reply_started"].set()
                hooks["speech_first_audio"].clear()
                hooks["assistant_delivery_complete"].clear()
                hooks["reply_handle"][0] = s13._FakeSpeech()
                await self.turn(hooks, self.MORE)
                await asyncio.sleep(.05)
                return (dict(agent._endpointing_reply_snapshot),
                        agent._general_followup.get("model_line"),
                        agent._m036_model_followup, s13._categories(hooks))
            finally:
                await self.close(hooks)
        self.QUESTIONS = PAIR("q3")
        return self.run_virtual(scenario, MODEL)

    def test_a_kept_line_that_passed_keeps_the_models_question_for_recovery(self):
        snapshot, model_line, armed, cats = self._split(passed=True)
        self.assertIn("general_fragment_kept", cats)
        self.assertEqual(snapshot["fallback_without_prefix"], self.CLAUSE)
        self.assertTrue(snapshot["fallback"].endswith(self.CLAUSE), snapshot["fallback"])
        self.assertNotIn(Q["q3"], snapshot["fallback"])
        self.assertEqual(model_line, self.LINE)
        self.assertIs(armed, False, "a passed generation is never re-armed")
        for text in FIXED_TEXTS:
            self.assertNotIn(text, snapshot["fallback"])

    def test_a_kept_line_that_has_not_passed_stays_armed_on_the_ordinary_snapshot(self):
        snapshot, model_line, armed, cats = self._split(passed=False)
        self.assertIn("general_fragment_kept", cats)
        self.assertIsNone(model_line)
        self.assertIs(armed, True, "the in-flight generation still reports its line")
        self.assertTrue(snapshot["fallback"].endswith(Q["q3"]), snapshot["fallback"])


class TestDeliveryGateValve(_Case):
    def test_a_declined_amount_after_a_model_follow_up_is_not_re_asked(self):
        result = self.go(PAIR("q7"), ["Negotiable.", "I'd rather not say."],
                         bot=["Okay, you're flexible. And what figure did you have in mind?"])
        self.assertEqual(result["drift_reasks"], {})
        self.assertEqual(result["keys"], ["k1"])
        self.assertEqual(result["trace"][1]["objective"], result["questions"][1])
        self.assertIn("general_followup_delivery_valve", result["s13"])

    def test_valve_stays_closed_on_the_hold_turn_and_in_fixed_mode(self):
        result = self.go(PAIR("q7"), ["Negotiable."], bot=[])
        self.assertNotIn("general_followup_delivery_valve", result["s13"])
        fixed = self.go(PAIR("q7"), ["Negotiable.", "I'd rather not say."], profile=FIXED)
        self.assertNotIn("general_followup_delivery_valve", fixed["s13"])


class TestForbiddenStringSweep(_Case):
    """M4: no fixed follow-up sentence anywhere in model mode, on every path."""

    def test_no_fixed_sentence_on_any_path(self):
        first = "I used to handle around 120 calls daily."
        runs = [
            ([first, "About three hours."], {"bot": ["Okay. And how much talk time?"]}),
            ([first, "About three hours."], {"fragment": (0, "Most of them were inbound calls from parents.")}),
            ([first, "About three hours."], {"fragment": (0, "mostly inbound ones")}),
            ([first, "Can you repeat that please", "Three hours."], {"bot": ["Okay. And how much talk time?"]}),
            ([first, "Can you repeat that please", "Three hours."], {}),
            ([first, "Mostly inbound ones.", "About three hours."], {"interrupt_probe": True}),
            ([first, "About three hours."], {"recover": True}),
            ([first], {"end": "hangup"}),
            ([first, "Hmm okay."], {}),
        ]
        for turns, options in runs:
            with self.subTest(turns=turns, options=sorted(options)):
                result = self.go(PAIR("q3"), turns, **options)
                surfaces = [row["instructions"] for row in result["trace"]]
                surfaces += [str(row.get("fallback")) for row in result["trace"]]
                surfaces += [repr(row) for row in result["authorized"]]
                surfaces += [row["text"] for row in result["says"]] + result["generate_reply"]
                for text in FIXED_TEXTS:
                    for surface in surfaces:
                        self.assertNotIn(text, surface)


class TestOffIsUntouched(_Case):
    def test_child_and_master_off_ignore_the_value(self):
        turns = ["I used to handle around 120 calls daily.", "About three hours."]
        for base in (s13.CHILD_OFF, s13.MASTER_OFF, s13.PREREQ_OFF):
            runs = []
            for value in (None, "model", "fixed", "garbage"):
                profile = dict(base)
                if value is not None:
                    profile["PHONE_FOLLOWUP_WORDING"] = value
                with patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("PHONE_FOLLOWUP_WORDING", None)
                    runs.append(self.go(PAIR("q3"), turns, profile=profile))
            for other in runs[1:]:
                self.assertEqual(other, runs[0])

    def test_invalid_value_runs_model_and_says_so(self):
        result = self.go(PAIR("q3"), ["I used to handle around 120 calls daily.", "About three hours."],
                         profile={**s13.ON, "PHONE_FOLLOWUP_WORDING": "FIXED"},
                         bot=["Okay. And how much talk time did you average?"])
        self.assertEqual(result["wording_logs"], ["followup_wording_invalid"])
        self.assertIn("general_followup_delivered", result["s13"])


if __name__ == "__main__":
    unittest.main()
