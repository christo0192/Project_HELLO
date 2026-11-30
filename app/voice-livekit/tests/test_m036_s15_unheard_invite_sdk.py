"""M036 S15 (lane A final): an invite nobody heard, replayed on the REAL SDK.

Review finding 1: the unheard re-invite path was proven by unit tests only,
and the provider smoke never hit it again (its timing varies run to run).
This replays the smoke2 ebe5f4b9 ON sequence deterministically through the
production ``_run_phone_session`` on the real livekit-agents 1.6.4
AgentSession (the S12 simulator, deterministic fake provider, every M036
child ON):

1. the candidate answers the last question in pieces (split finals);
2. the fixed re-invite of a piece is held before its first frame until the
   candidate's next piece starts (``failure="reinvite_cut_before_audio"``),
   so it is cut before ANY audio on every run, not by timing luck;
3. the next piece then gets the re-invite, it plays in full, the candidate
   declines, and only then the goodbye plays.

CI runs it with ``M036_UNHEARD_INVITE_SDK_REQUIRED=1``; a skip is a failure
there. Synthetic text only; no network (the simulator's guard enforces it).
"""
from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import patch

_REQUIRED = os.environ.get("M036_UNHEARD_INVITE_SDK_REQUIRED") == "1"


def _real_sdk() -> bool:
    try:
        import livekit.agents as agents  # noqa: PLC0415
        import httpx  # noqa: F401,PLC0415
    except Exception:  # noqa: BLE001
        return False
    return getattr(agents, "__version__", None) == "1.6.4"


def setUpModule():  # noqa: N802
    if not _real_sdk():
        if _REQUIRED:
            raise RuntimeError("M036_UNHEARD_INVITE_SDK_REQUIRED=1 but livekit-agents 1.6.4 is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


SPEED = 8.0
PIECES = (
    "My notice period is thirty days.",
    "And I can also join a little earlier if the team needs it.",
    "My manager has already agreed to that.",
)
DECLINE = "No, that's all from my side. Thank you."


def _fixture():
    from tools import m036_phone_simulator as sim
    from tools import m036_simulator_scenarios as bank
    facts, turn = [], 1
    for text in bank.GATE:
        facts.append(sim.SourceFact(None, text, turn, gate=True))
        turn += 2
    facts.append(sim.SourceFact("q1", bank.A1, turn))
    turn += 2
    # Piece 1 answers; piece 2 talks over the invite that follows it (the
    # candidate was still answering); piece 3 is said while the re-invite
    # that answers piece 2 has no audio yet (the held first synthesis).
    facts.append(sim.SourceFact("q2", PIECES[0], turn))
    turn += 2
    facts.append(sim.SourceFact("q2", PIECES[1], turn, interrupted=True))
    turn += 2
    facts.append(sim.SourceFact("q2", PIECES[2], turn))
    turn += 2
    turn += 1
    facts.append(sim.SourceFact(None, DECLINE, turn))
    questions = (sim.Question("q1", bank.Q1), sim.Question("q2", bank.Q2))
    return sim.SourceCall("synthetic-lane-a-unheard-invite", "0" * 64, questions, tuple(facts),
                          ("Synthetic lane A replay of a cut-before-audio re-invite.",))


def _run(arm: str, failure: str):
    from tools import m036_phone_simulator as sim
    from tools import m036_simulator_session as session
    env = sim.profile_environment(arm)
    with patch.dict(os.environ, env, clear=True):
        return asyncio.run(session.run_call(_fixture(), variant=arm, seed=17, speed=SPEED,
                                            failure=failure, max_wall_sec=600.0))


def _rows(result, *kinds):
    return [r for r in result["trace"] if r.get("kind") in kinds]


def _diag(result) -> str:
    rows = []
    for r in result["trace"]:
        if r.get("kind") in {"bot_line", "candidate", "assistant", "room_deleted"}:
            rows.append(f'{r.get("at")} {r["kind"]} {r.get("pace", "")} {str(r.get("text", ""))[:70]!r}')
    counts = {k: v for k, v in result["production_log_counts"].items() if k.startswith("phone_qna_invite:")}
    return "\n".join(rows) + f"\n{counts}\n{result.get('outcome')} {result.get('error')}"


class TestUnheardReinviteOnTheRealSdk(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.on = _run("on", "reinvite_cut_before_audio")

    def test_the_cut_really_happened_before_any_audio(self):
        result = self.on
        held = [r for r in result["tts_requests"] if r.get("outcome") in {"held", "synthesized_after_hold"}]
        self.assertEqual(len(held), 1, _diag(result))
        # The invite was cut by the candidate still answering (a real barge).
        paces = [r.get("pace") for r in _rows(result, "candidate")]
        self.assertIn("barge_in", paces, _diag(result))
        # The next piece was said while the fixed re-invite had no audio, and
        # S04 cancelled that pre-output reply because the candidate resumed.
        self.assertIn("during_held_reply", paces, _diag(result))
        counts = result["production_log_counts"]
        self.assertGreaterEqual(counts.get("phone_m036_stale_cancel:candidate_abandoned", 0), 1, _diag(result))
        self.assertEqual(counts.get("phone_qna_invite:reinvite_unheard", 0), 1, _diag(result))
        self.assertEqual(counts.get("phone_qna_invite:reinvite_scheduled", 0), 2, _diag(result))
        # No audio of the held attempt: every re-invite segment that started
        # belongs to the second attempt, which played in full.
        segments = result["output_segments"]
        self.assertEqual([s["outcome"] for s in segments].count("interrupted"), 1, _diag(result))

    def test_the_reinvite_is_heard_once_then_qna_then_goodbye(self):
        import closing  # noqa: PLC0415
        result = self.on
        self.assertEqual(result["outcome"], "completed", _diag(result))
        audit = result["audit"]
        self.assertTrue(audit["invite_delivered"], _diag(result))
        self.assertTrue(audit["goodbye_delivered"], _diag(result))
        counts = result["production_log_counts"]
        self.assertEqual(counts.get("phone_qna_invite:reinvite_spoken", 0), 1, _diag(result))
        self.assertEqual(counts.get("phone_qna_invite:reinvite_delivered", 0), 1, _diag(result))
        # Order on the line: the re-invite played, THEN the decline, THEN the goodbye.
        line = closing.PHONE_QNA_REINVITE_TEXT
        bot = _rows(result, "bot_line")
        reinvites = [r for r in bot if line in r.get("text", "")]
        self.assertTrue(reinvites, _diag(result))
        decline = next(r for r in _rows(result, "candidate") if r.get("text") == DECLINE)
        self.assertLess(reinvites[-1]["at"], decline["at"], _diag(result))
        import phone  # noqa: PLC0415
        goodbyes = [r for r in bot if phone.phone_closing_goodbye_shape(r.get("text", ""))]
        self.assertTrue(goodbyes, _diag(result))
        self.assertTrue(all(g["at"] > decline["at"] for g in goodbyes), _diag(result))
        # The answer is kept; the later pieces are committed candidate turns,
        # never lost. (Pieces said after the last question's boundary was
        # committed are wind-down speech in the OFF baseline too; their
        # ownership is not lane A's change and is not asserted here.)
        from tools import m036_simulator_scenarios as bank  # noqa: PLC0415
        self.assertEqual(bank.answers_owned(("q2", PIECES[0]))(result), [], _diag(result))
        users = " ".join(r.get("text", "") for r in _rows(result, "user_item"))
        for piece in PIECES[1:]:
            self.assertIn(piece, users, _diag(result))
        self.assertEqual(audit["lost_turn_ids"], [])
        self.assertEqual(audit["not_persisted_turn_ids"], [])
        # Nothing but the fixed copy answered the pieces: no invented reply.
        after_invite = [r.get("text", "") for r in bot if r["at"] > reinvites[0]["at"] - 0.001]
        self.assertTrue(all(line in t or phone.phone_closing_goodbye_shape(t) for t in after_invite),
                        _diag(result))
        self.assertEqual(audit["legal_byte_mismatches"], [])
        self.assertEqual(result["api"]["violations"], [])
        self.assertEqual(result["live_tasks_cancelled_at_teardown"], 0)


class TestTheReplayDiscriminates(unittest.TestCase):
    """Negative control: with the unheard allowance removed (the behaviour
    before lane A's fix) the SAME replay leaves the re-invite unheard: S15
    spends its one re-invite on the cut attempt and never plays it."""

    def test_without_the_allowance_the_reinvite_is_never_heard(self):
        import closing  # noqa: PLC0415
        with patch.object(closing, "REINVITE_UNHEARD_MAX", 0):
            result = _run("on", "reinvite_cut_before_audio")
        counts = result["production_log_counts"]
        self.assertEqual(counts.get("phone_qna_invite:reinvite_unheard", 0), 0, _diag(result))
        self.assertEqual(counts.get("phone_qna_invite:reinvite_spoken", 0), 0, _diag(result))
        self.assertGreaterEqual(counts.get("phone_qna_invite:reinvite_interrupted", 0), 1, _diag(result))
        self.assertEqual(counts.get("phone_qna_invite:reinvite_scheduled", 0), 1, _diag(result))

    def test_the_off_baseline_never_delivers_the_invite_in_this_replay(self):
        # Today's production on the same replay: the cut invite is never
        # re-said and the remarks are answered as if they were questions.
        result = _run("off", "reinvite_cut_before_audio")
        self.assertEqual(result["outcome"], "completed", _diag(result))
        self.assertFalse(result["audit"]["invite_delivered"], _diag(result))
        counts = result["production_log_counts"]
        self.assertFalse([k for k in counts if k.startswith("phone_qna_invite:")], _diag(result))


if __name__ == "__main__":
    unittest.main()
