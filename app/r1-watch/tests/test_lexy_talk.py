"""Lexy lab ``talk``: the conversation logic with fakes only (no camera, microphone, speakers,
network, cv2 or sounddevice). The face lines run on the REAL ``FaceAbsentRule``."""

from __future__ import annotations

import asyncio
import base64
import json
import struct
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from lexy_lab import talk_llm, talk_mode, talk_speech
from lexy_lab.common import JsonlWriter
from lexy_lab.models import PROVIDERS, CallResult
from lexy_lab.talk_audio import Utterance
from lexy_lab.talk_compliment import Compliments, eligible, find, note_subjects
from lexy_lab.talk_face import FaceTalk, SecondPerson, TalkFaceConfig
from lexy_lab.talk_llm import LinePool, StreamingCaller, camera_question, check_line, generate_pool, parse_pool, parse_sse_line
from lexy_lab.talk_mode import run_virtual, talk_facts, virtual_session

from r1_watch.observations import Face

FACE = Face(cx=0.5, cy=0.45, w=0.25, h=0.35, conf=0.95, height_px=120.0)
FACE2 = Face(cx=0.2, cy=0.45, w=0.2, h=0.3, conf=0.9, height_px=100.0)
CANARY = "-".join(["talk", "canary", "never", "printed"])


def run(speech: list[tuple[int, int, str]], faces_at: Any, until: int, **kw: Any) -> tuple[Any, Any, Any]:
    session, clock, player, fakes = virtual_session(speech, **kw)
    asyncio.run(run_virtual(session, clock, player, until_ms=until, speech=speech, faces_at=faces_at))
    return session, player, fakes


def kinds(records: list[dict[str, Any]], kind: str) -> list[dict[str, Any]]:
    return [r for r in records if r.get("kind") == kind]


# ── the turn loop ───────────────────────────────────────────────────────────


def test_the_turn_loop_hears_answers_and_keeps_history(tmp_path: Path) -> None:
    speech = [(4000, 6000, "I worked in sales for five years."), (12000, 13000, "Mostly the people.")]
    log = JsonlWriter(tmp_path / "t.jsonl")
    session, player, fakes = run(speech, lambda t: 1, 20_000, log=log)
    log.close()
    played = [text for _t, kind, text in player.played if kind == "reply"]
    assert played[0].startswith("Hi, I'm Lexy")
    assert "What did you enjoy most about it?" in played
    turns = kinds(session.records, "reply")
    assert [r["heard"] for r in turns] == ["I worked in sales for five years.", "Mostly the people."]
    for r in turns:
        assert r["end_to_text_ms"] >= 600 and r["end_to_first_token_ms"] >= r["end_to_text_ms"] and "end_to_first_audio_ms" in r
    # the history reaches the model: the second call carries the first answer
    second = fakes["llm"].calls[2]
    assert any(m["role"] == "assistant" and "enjoy most" in m["content"] for m in second)
    lines = (tmp_path / "t.jsonl").read_text(encoding="utf-8").splitlines()
    assert any(json.loads(x)["kind"] == "reply" for x in lines)


def test_the_microphone_is_off_while_she_speaks_without_headphones() -> None:
    # he talks during her opener (0 to about 1 s): not heard
    session, _player, fakes = run([(100, 900, "hello hello")], lambda t: 1, 6_000)
    assert fakes["stt"].calls == 0 and not kinds(session.records, "reply")


def test_with_headphones_he_can_talk_over_her_reply() -> None:
    speech = [(2000, 3500, "I worked in sales for five years."), (4300, 6000, "Sorry, one more thing.")]
    session, _player, _f = run(speech, lambda t: 1, 12_000, headphones=True)
    cuts = kinds(session.records, "cut")
    assert cuts and cuts[0]["why"] == "barge_in"


# ── camera questions ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "text",
    [
        "Can you see me?",
        "Are you seeing me?",
        "are you able to see me",
        "You can see me, right?",
        "you can see me?",
        "Is my face visible?",
        "What colour is my shirt?",
        "what color is my shirt",
        "Do I have a beard?",
        "What's behind me?",
        "How many people can you see?",
        "Am I wearing glasses?",
        "Can you still see me now?",
        "Am I in the frame?",
        "Is my camera working?",
        "How do I look?",
        "Is my lighting okay?",
        "Can you seem me?",
        "Do you see anyone else with me?",
        "Can you see multiple peoples now?",
        "Can you see two people?",
        "Is there anyone else in the frame?",
    ],
)
def test_camera_questions_are_caught(text: str) -> None:
    assert camera_question(text) is not None


@pytest.mark.parametrize(
    "text",
    [
        "I see.",
        "See you next week.",
        "As you can see, I led the team.",
        "Can you see the link I sent?",
        "Can you see my screen share?",
        "I can see why that matters.",
        "Can you see me helping customers in this role?",
        "What does the role look like?",
        "Do you see the point?",
        "Can you see the people in my team growing?",
        "",
    ],
)
def test_ordinary_sentences_are_not_camera_questions(text: str) -> None:
    assert camera_question(text) is None


def test_camera_turn_carries_presence_and_the_note_and_drops_forbidden_words() -> None:
    session, player, fakes = run([(4000, 5000, "Can you see me?")], lambda t: 1, 10_000)
    turn = kinds(session.records, "reply")[0]
    assert turn["camera"] == "see_me"
    assert "face=present" in turn["facts"] and "glasses=yes" in turn["facts"] and "others_in_view=no" in turn["facts"]
    assert "Nice glasses, by the way!" in [t for _x, _k, t in player.played]
    assert talk_facts("absent", 0, "on", "n1", {"confidence": "high", "glasses": "yes", "other_people": "no"}) == (
        "[camera check: face=absent; faces=0; video=on]"
    )


def test_unknown_presence_is_never_present_with_zero_faces() -> None:
    pool = LinePool()
    face = FaceTalk(TalkFaceConfig(), pool)
    face.on_sample(0, [])
    assert face.presence() == "unknown"
    face.on_sample(200, [FACE])
    assert face.presence() == "present"


# ── fresh note on a camera question ─────────────────────────────────────────


def test_a_note_older_than_3_s_is_refreshed_before_a_camera_answer() -> None:
    # notes come every 10 s (t=0, 10 s ...); a question at 5 s finds a 5 s old note
    session, _p, _f = run([(4000, 5000, "Can you see me?")], lambda t: 1, 9_000)
    turn = kinds(session.records, "reply")[0]
    assert "fresh_note_ms" in turn
    assert [n["reason"] for n in kinds(session.records, "note")][:2] == ["every", "question"]


def test_a_recent_note_is_used_as_it_is() -> None:
    # a question ending at 0.9 s: the start-up note (t=0) is under 3 s old when the text is ready
    session, _p, _f = run([(1200, 1900, "Can you see me?")], lambda t: 1, 6_000, headphones=True)
    turn = kinds(session.records, "reply")[0]
    assert turn["camera"] and "fresh_note_ms" not in turn


# ── the face-episode state machine ──────────────────────────────────────────


class Driver:
    """FaceTalk on its own: samples every 200 ms, ticks every 100 ms, each line lasts ``line_ms``."""

    def __init__(self, pool: LinePool | None = None, line_ms: int = 2_000) -> None:
        self.face = FaceTalk(TalkFaceConfig(), pool or LinePool())
        self.line_ms = line_ms
        self.said: list[Any] = []
        self.playing_until = -1
        self.playing: Any = None

    def run(self, until: int, faces_at: Any, lexy_at: Any = lambda t: False, cand_at: Any = lambda t: False, start: int = 0) -> None:
        for t in range(start, until, 100):
            if self.playing is not None and t >= self.playing_until:
                self.face.on_line_done(self.playing.episode, self.playing_until)
                self.playing = None
            if t % 200 == 0:
                self.face.on_sample(t, [FACE] * faces_at(t))
            for say in self.face.tick(t, lexy_at(t) or self.playing is not None, cand_at(t)):
                self.said.append(say)
                self.face.on_line_started(say.episode, say.kind, t)
                self.playing, self.playing_until = say, t + self.line_ms


def test_first_line_then_a_different_line_every_10_s_from_the_end_of_the_last() -> None:
    pool = LinePool()
    pool.install({"repeat": [f"Could you move back into view, please? ({i})" for i in range(12)]})
    d = Driver(pool)
    d.run(45_000, lambda t: 0 if t >= 5_000 else 1)
    kinds_ = [s.kind for s in d.said]
    assert kinds_[0] == "first" and kinds_[1:4] == ["repeat", "repeat", "repeat"]
    starts = [s.t_ms for s in d.said]
    assert 1_400 <= starts[0] - 5_000 <= 1_700
    for a, b in zip(starts, starts[1:], strict=False):
        assert b - a == 2_000 + 10_000  # line length + 10 s from its end
    repeats = [s.text for s in d.said if s.kind == "repeat"]
    assert len(set(repeats)) == len(repeats)
    # with only the fixed lines, never the same line twice in a row
    f = Driver()
    f.run(80_000, lambda t: 0 if t >= 5_000 else 1)
    texts = [s.text for s in f.said]
    assert len(texts) >= 6 and all(a != b for a, b in zip(texts, texts[1:], strict=False))
    assert d.face.episodes[0].leave_to_voice_ms == starts[0] - 5_000


def test_ack_only_after_the_face_is_back_for_1_s_then_reentry() -> None:
    d = Driver()
    d.run(20_000, lambda t: 0 if 5_000 <= t < 12_000 else 1)
    ack = [s for s in d.said if s.kind == "ack"]
    assert len(ack) == 1 and ack[0].reentry
    ep = d.face.episodes[0]
    assert ep.back_ms == 12_000 and ack[0].t_ms - ep.back_ms >= 1_000
    assert d.face.current is None


def test_face_back_before_she_spoke_gets_the_past_tense() -> None:
    d = Driver(line_ms=1_500)
    # she is busy talking when the face goes; it is back before her line could cut in
    d.run(12_000, lambda t: 0 if 5_000 <= t < 6_600 else 1, lexy_at=lambda t: 5_000 <= t < 8_000)
    assert [s.kind for s in d.said] == ["past"]


def test_lost_again_within_3_s_is_the_same_episode() -> None:
    d = Driver()
    d.run(40_000, lambda t: 0 if (5_000 <= t < 10_000 or 11_600 <= t < 18_000) else 1)
    assert len(d.face.episodes) == 1 and d.face.episodes[0].merges == 1
    assert [s.kind for s in d.said].count("first") == 1


def test_she_waits_1_s_then_cuts_her_own_reply() -> None:
    d = Driver()
    d.run(15_000, lambda t: 0 if t >= 5_000 else 1, lexy_at=lambda t: t < 30_000 and d.playing is None)
    first = d.said[0]
    assert first.kind == "first" and first.cut_lexy and first.waited_ms == 1_000


def test_she_waits_1_s_for_a_pause_then_speaks_over_him() -> None:
    d = Driver()
    d.run(15_000, lambda t: 0 if t >= 5_000 else 1, cand_at=lambda t: 6_000 <= t < 14_000)
    first = d.said[0]
    assert first.over_candidate and first.waited_ms == 1_000 and not first.cut_lexy


def test_he_pauses_within_the_wait_and_she_speaks_in_the_gap() -> None:
    d = Driver()
    d.run(15_000, lambda t: 0 if t >= 5_000 else 1, cand_at=lambda t: 6_000 <= t < 6_900)
    first = d.said[0]
    assert not first.over_candidate and first.waited_ms < 1_000


def test_a_question_during_an_episode_is_answered_and_nothing_else() -> None:
    speech = [(24_000, 25_500, "I was saying the targets were hard."), (32_000, 33_500, "How long will this take?")]
    session, player, _f = run(speech, lambda t: 0 if 20_000 <= t < 45_000 else 1, 50_000)
    held = kinds(session.records, "held")
    assert [h["heard"] for h in held] == [s[2] for s in speech]
    assert not held[0].get("answer") and not held[0]["question"] and held[1]["question"] and held[1]["answer"]
    answer = [t for _x, k, t in player.played if k == "answer"]
    assert len(answer) == 1 and "move back into view" in answer[0]
    assert not [r for r in kinds(session.records, "reply") if r.get("heard")]


def test_video_stalled_pauses_repeats_then_one_stalled_line() -> None:
    d = Driver()
    d.run(8_000, lambda t: 0 if t >= 5_000 else 1)
    assert [s.kind for s in d.said] == ["first"]
    for t in range(8_000, 40_000, 100):  # no samples: the video stopped
        if d.playing is not None and t >= d.playing_until:
            d.face.on_line_done(d.playing.episode, d.playing_until)
            d.playing = None
        for say in d.face.tick(t, d.playing is not None, False, video_ok=False):
            d.said.append(say)
            d.playing, d.playing_until = say, t + 2_000
    assert [s.kind for s in d.said] == ["first", "stalled", "close"]


# ── second person ───────────────────────────────────────────────────────────


def test_second_person_is_asked_once_per_appearance() -> None:
    sp = SecondPerson()
    note = {"other_people": "yes"}
    wanted = [t for t in range(0, 4_000, 200) if sp.on_sample(t, 2)]
    assert wanted == [2_000]
    assert sp.should_ask(2_400, note, 2_100)
    assert not sp.should_ask(2_400, note, -100)  # a note from before the appearance does not count
    sp.mark_asked()
    assert not sp.should_ask(3_000, note, 2_100)
    for t in range(4_000, 8_000, 200):
        sp.on_sample(t, 1)
    for t in range(8_000, 10_400, 200):
        sp.on_sample(t, 2)
    assert sp.appearances == 2 and sp.should_ask(10_400, note, 10_100)
    assert not sp.should_ask(10_400, {"other_people": "no"}, 10_100)


def test_second_person_in_a_session() -> None:
    session, player, _f = run([], lambda t: 2 if 3_000 <= t < 9_000 else 1, 12_000, note_script=lambda: {"other_people": "yes"})
    asked = [t for _x, k, t in player.played if k == "second_person"]
    assert len(asked) == 1 and asked[0].endswith("?")


# ── the line pool ───────────────────────────────────────────────────────────

GOOD_POOL = {
    "first": ["I can't see you on camera right now. Could you move back into view?"],
    "repeat": ["I still can't see you. Could you come back in front of the camera?", "Could you please step back into the frame?"],
    "past": ["Looks like you were out of view for a second there, thanks."],
    "ack": ["There you are, thanks."],
    "stalled": ["Your video seems to have stopped. Could you check it's on?"],
    "second_person": ["Is someone there with you?"],
}


@pytest.mark.parametrize(
    ("kind", "line", "reason"),
    [
        ("first", "I can't see you right now.", "no_request"),
        ("repeat", "Could you come back? " + "word " * 15, "too_long"),
        ("repeat", "Are you cheating? Please come back into view.", "accusation"),
        ("first", "Nice glasses! Could you move back into view?", "appearance"),
        ("repeat", "Is your camera audio only? Please come back.", "audio_only"),
        ("ack", "I can't see you, thanks.", "false_claim"),
        ("first", "I can see you. Could you move back?", "false_claim"),
        ("past", "Thanks.", "not_past"),
        ("second_person", "Someone may be there with you.", "not_a_question"),
        ("first", "Could you move back into view?", None),
    ],
)
def test_each_pool_line_is_checked(kind: str, line: str, reason: str | None) -> None:
    assert check_line(kind, line) == reason


def test_pool_parsing_keeps_good_lines_and_reports_the_rest() -> None:
    raw = dict(GOOD_POOL)
    raw["repeat"] = raw["repeat"] + [raw["repeat"][0], "You must not leave, this is a warning. Come back."]
    kept, dropped, status = parse_pool(json.dumps(raw))
    assert status == "ok" and len(kept["repeat"]) == 2
    assert {r for _k, r, _l in dropped} == {"duplicate", "accusation"}
    assert parse_pool("not json")[2] == "not_json"


class _PoolCaller:
    def __init__(self, result: CallResult) -> None:
        self.result = result
        self.calls = 0

    async def call(self, messages: list[dict[str, Any]], **kw: Any) -> CallResult:
        self.calls += 1
        assert kw["json_mode"] is True
        return self.result


def test_pool_generation_is_one_call_and_falls_back_per_kind() -> None:
    caller = _PoolCaller(CallResult(True, json.dumps({"first": GOOD_POOL["first"], "repeat": GOOD_POOL["repeat"]}), 800))
    kept, report = asyncio.run(generate_pool(caller))
    pool = LinePool()
    pool.install(kept)
    assert caller.calls == 1 and report.ok
    assert pool.source("first") == "generated" and pool.source("ack") == "fixed"
    line, source = pool.take("repeat")
    assert source == "generated" and line in GOOD_POOL["repeat"]
    failed = _PoolCaller(CallResult(False, error="timeout"))
    kept, report = asyncio.run(generate_pool(failed))
    assert not report.ok and report.error == "timeout" and kept == {}


def test_pool_take_avoids_lines_already_used_in_the_episode() -> None:
    pool = LinePool()
    pool.install({"repeat": ["Could you come back, please?", "Please move back into view.", "Could you step into the frame?"]})
    used: set[str] = set()
    for _ in range(3):
        line, _s = pool.take("repeat", used)
        assert line not in used
        used.add(line)


def test_fixed_lines_pass_their_own_checks() -> None:
    pool = LinePool()
    for kind, line in pool.all_lines():
        assert check_line(kind, line) is None, (kind, line)


# ── streaming, sentences and the reply check ────────────────────────────────


def test_sse_lines_and_sentences() -> None:
    assert parse_sse_line(b'data: {"choices":[{"delta":{"content":"Hi"}}]}') == ("Hi", False, False)
    assert parse_sse_line(b"data: [DONE]") == ("", True, False)
    assert parse_sse_line(b'data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}')[2] is True
    assert parse_sse_line(b": keep-alive") == ("", False, False)
    sp = talk_llm.SentenceSplitter()
    out = sp.feed("Hello there. How") + sp.feed(" are you? I'm") + sp.feed(" fine")
    assert out == ["Hello there.", "How are you?"] and sp.flush() == ["I'm fine"]


def test_the_reply_check_replaces_a_false_seeing_claim_sentence() -> None:
    session, clock, player, fakes = virtual_session([(4000, 5000, "Tell me about the role.")])

    async def lying(messages: list[dict[str, Any]], on_delta: Any, **kw: Any) -> Any:
        text = "I can't see you at all. Let's talk about the role."
        on_delta(text)
        return talk_llm.StreamResult(True, text, 100, 200)

    fakes["llm"].stream = lying  # type: ignore[method-assign]
    asyncio.run(run_virtual(session, clock, player, until_ms=9_000, speech=[(4000, 5000, "Tell me about the role.")], faces_at=lambda t: 1))
    turn = kinds(session.records, "reply")[0]
    assert turn["replaced"] == ["not_sees_while_present"]
    assert turn["said"][0] == "Yes, I can see you on camera."


# ── providers against fake servers, and the key ─────────────────────────────


class _Content:
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks

    async def iter_any(self) -> Any:
        for c in self.chunks:
            yield c


class _Resp:
    def __init__(self, status: int, chunks: list[bytes]) -> None:
        self.status = status
        self.content = _Content(chunks)
        self._raw = b"".join(chunks)

    async def read(self) -> bytes:
        return self._raw

    async def __aenter__(self) -> _Resp:
        return self

    async def __aexit__(self, *a: Any) -> None:
        return None


class _Session:
    def __init__(self, resp: _Resp) -> None:
        self.resp = resp
        self.seen: list[dict[str, Any]] = []

    def post(self, url: str, **kw: Any) -> _Resp:
        self.seen.append({"url": url, **kw})
        return self.resp


def _utt() -> Utterance:
    return Utterance(np.zeros(16_000, dtype=np.int16), 0, 1000, 800, 1700)


def test_sarvam_request_and_answer_on_a_fake_server() -> None:
    sess = _Session(_Resp(200, [json.dumps({"transcript": " Can you see me? ", "request_id": "r1"}).encode()]))
    stt = talk_speech.SarvamStt(CANARY, sess)
    res = asyncio.run(stt.transcribe(_utt()))
    assert res.ok and res.text == "Can you see me?"
    call = sess.seen[0]
    assert call["url"] == "https://api.sarvam.ai/speech-to-text" and call["headers"] == {"api-subscription-key": CANARY}
    fields = {f[0]["name"]: f[2] for f in call["data"]._fields}
    assert fields["model"] == "saaras:v4" and fields["language_code"] == "en-IN" and fields["mode"] == "transcribe"
    assert CANARY not in repr(stt)


def test_sarvam_rejection_is_a_closed_word_and_never_echoes_the_key() -> None:
    sess = _Session(_Resp(403, [("x" * 190 + CANARY).encode()]))
    res = asyncio.run(talk_speech.SarvamStt(CANARY, sess).transcribe(_utt()))
    assert not res.ok and res.error == "refused" and res.error_detail.startswith("http 403")
    assert "canary" not in res.error_detail


def _pcm_chunk(n: int, wav_header: bool = False) -> bytes:
    pcm = (np.arange(n, dtype=np.int16) % 100).tobytes()
    if wav_header:
        fmt = struct.pack("<HHIIHH", 1, 1, 24_000, 48_000, 2, 16)
        pcm = (
            b"RIFF"
            + struct.pack("<I", 36 + len(pcm))
            + b"WAVEfmt "
            + struct.pack("<I", 16)
            + fmt
            + b"data"
            + struct.pack("<I", len(pcm))
            + pcm
        )
    return json.dumps({"result": {"audioContent": base64.b64encode(pcm).decode()}}).encode() + b"\n"


def test_inworld_request_and_streamed_audio_on_a_fake_server() -> None:
    body = _pcm_chunk(2400) + _pcm_chunk(2400, wav_header=True)
    sess = _Session(_Resp(200, [body[:50], body[50:]]))
    tts = talk_speech.InworldTts(CANARY, sess)
    res = asyncio.run(tts.synth("Hi, I'm Lexy. Price 1/2 [ok]"))
    assert res.ok and res.rate == 24_000 and res.pcm is not None and res.pcm.size == 4800 and res.first_audio_ms is not None
    call = sess.seen[0]
    assert call["url"] == "https://api.inworld.ai/tts/v1/voice:stream" and call["headers"]["Authorization"] == f"Basic {CANARY}"
    sent = call["json"]
    assert sent["voiceId"] == "Sarah" and sent["modelId"] == "inworld-tts-2" and sent["deliveryMode"] == "STABLE"
    assert sent["audioConfig"] == {"audioEncoding": "PCM", "sampleRateHertz": 24_000, "speakingRate": 1.0}
    assert sent["text"].startswith("[speak in a warm friendly professional tone") and "1/2 ok" in sent["text"]
    assert CANARY not in repr(tts)


def test_inworld_rejection_is_a_closed_word_and_never_echoes_the_key() -> None:
    sess = _Session(_Resp(401, [json.dumps({"error": {"message": "bad key " + CANARY}}).encode()]))
    res = asyncio.run(talk_speech.InworldTts(CANARY, sess).synth("hello"))
    assert not res.ok and res.error == "refused" and "canary" not in res.error_detail


def test_deepseek_stream_on_a_fake_server_and_the_key() -> None:
    lines = [
        b'data: {"choices":[{"delta":{"content":"Hello there. "}}]}\n',
        b'data: {"choices":[{"delta":{"content":"How are you?"}}]}\n',
        b"data: [DONE]\n",
    ]
    sess = _Session(_Resp(200, lines))
    caller = StreamingCaller(PROVIDERS["deepseek"], CANARY, sess)
    got: list[str] = []
    res = asyncio.run(caller.stream([{"role": "user", "content": "hi"}], got.append))
    assert res.ok and res.text == "Hello there. How are you?" and res.first_token_ms is not None
    sent = sess.seen[0]["json"]
    assert sent["stream"] is True and sent["model"] == PROVIDERS["deepseek"].model and sent["thinking"] == {"type": "disabled"}
    assert CANARY not in repr(caller)
    bad = StreamingCaller(PROVIDERS["deepseek"], CANARY, _Session(_Resp(401, [("y" * 290 + CANARY).encode()])))
    res = asyncio.run(bad.stream([], got.append))
    assert res.error == "refused" and "canary" not in res.error_detail
    think = StreamingCaller(
        PROVIDERS["deepseek"], CANARY, _Session(_Resp(200, [b'data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\n']))
    )
    assert asyncio.run(think.stream([], got.append)).error == "reasoning_tokens"


def test_the_key_is_never_in_the_transcript(tmp_path: Path) -> None:
    log = JsonlWriter(tmp_path / "t.jsonl")
    session, clock, player, fakes = virtual_session([(4000, 5000, "Can you see me?")], log=log)
    session.secrets = [CANARY]

    async def echo(utt: Any) -> Any:
        return talk_speech.SttResult(True, "my key is " + CANARY, 10)

    fakes["stt"].transcribe = echo  # type: ignore[method-assign]
    asyncio.run(run_virtual(session, clock, player, until_ms=8_000, speech=[(4000, 5000, "x")], faces_at=lambda t: 1))
    log.close()
    text = (tmp_path / "t.jsonl").read_text(encoding="utf-8")
    assert CANARY not in text and "[key]" in text


def test_provider_choice_follows_the_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    from lexy_lab import talk_run

    monkeypatch.delenv("SARVAM_API_KEY", raising=False)
    monkeypatch.delenv("INWORLD_API_KEY", raising=False)
    assert talk_run.choose(None, None) == ("windows", "windows")
    monkeypatch.setenv("SARVAM_API_KEY", CANARY)
    monkeypatch.setenv("INWORLD_API_KEY", CANARY)
    assert talk_run.choose(None, None) == ("sarvam", "inworld")
    assert talk_run.choose("windows", None) == ("windows", "inworld")
    lines = " ".join(talk_run.provider_lines("sarvam", "inworld"))
    assert "DeepSeek" in lines and "Sarvam" in lines and "Inworld" in lines and CANARY not in lines


def test_talk_options_parse(tmp_path: Path) -> None:
    from lexy_lab.cli import build_parser

    a = build_parser().parse_args(
        ["talk", "--stt", "windows", "--tts", "windows", "--seconds", "30", "--no-meet-like", "--meet-kbps", "500"]
    )
    assert a.stt == "windows" and a.tts == "windows" and a.seconds == 30 and a.meet_like is False and a.meet_kbps == 500
    b = build_parser().parse_args(["talk"])
    assert b.meet_like is True and b.headphones is False and b.note_every == 10.0 and b.repeat_s == 10.0


# ── --mute and --clip: no audio device ──────────────────────────────────────


def test_the_silent_player_times_and_reports_without_a_device() -> None:
    import sys
    import threading

    from lexy_lab.talk_audio import Segment, SilentPlayer

    had_sd = "sounddevice" in sys.modules
    events: list[tuple[str, int, float]] = []
    done = threading.Event()

    def on_event(kind: str, seg: Segment, t: float) -> None:
        events.append((kind, seg.seg_id, t))
        if kind == "done" and seg.seg_id == 2:
            done.set()

    player = SilentPlayer(on_event)
    player.start()
    try:
        player.enqueue(Segment(1, "a", "reply", True, np.zeros(1_600, dtype=np.float32), 16_000))  # 0.1 s
        player.enqueue(Segment(2, "b", "reply", True, np.zeros(3_200, dtype=np.float32), 16_000))  # 0.2 s
        assert done.wait(3.0)
    finally:
        player.stop_stream()
    assert [(k, i) for k, i, _ in events] == [("start", 1), ("done", 1), ("start", 2), ("done", 2)]
    played = events[-1][2] - events[0][2]
    assert 0.25 <= played <= 1.0
    assert ("sounddevice" in sys.modules) == had_sd


def test_a_wav_clip_becomes_a_16_khz_utterance(tmp_path: Path) -> None:
    import wave

    from lexy_lab.talk_run import clip_utterance

    path = tmp_path / "c.wav"
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(48_000)
        w.writeframes(np.zeros(48_000 * 2, dtype=np.int16).tobytes())
    utt = clip_utterance(path)
    assert utt.pcm.dtype == np.int16 and abs(utt.pcm.size - 16_000) <= 2 and utt.duration_ms in (999, 1000)


def test_mute_and_clip_options_parse() -> None:
    from lexy_lab.cli import build_parser

    a = build_parser().parse_args(["talk", "--mute", "--check-stt", "--clip", "x.wav"])
    assert a.mute and a.check_stt and a.clip == "x.wav"
    assert build_parser().parse_args(["talk"]).mute is False


# ── review fixes (pr647-review.md) ──────────────────────────────────────────


class GatedLlm(talk_mode.FakeLlm):
    """Ordinary turns: ``first`` at once, the rest only once ``release()`` is true (a slow model)."""

    def __init__(self, release: Any, first: str, rest: str) -> None:
        super().__init__()
        self.release, self.first, self.rest = release, first, rest

    async def stream(self, messages: list[dict[str, Any]], on_delta: Any, **kw: Any) -> Any:
        last = messages[-1]["content"]
        if messages[0]["content"] == talk_llm.ANSWER_PROMPT or "(The call has just connected" in last or "[camera check:" in last:
            return await super().stream(messages, on_delta, **kw)
        self.calls.append(messages)
        if self.first:
            on_delta(self.first)
        while not self.release():
            await asyncio.sleep(0)
        on_delta(self.rest)
        return talk_llm.StreamResult(True, self.first + self.rest, 100, 400)


async def step_run(session: Any, clock: Any, player: Any, until: int, speech: list[tuple[int, int, str]], faces_at: Any) -> None:
    """``run_virtual`` without the full drain: a slow model call stays open across frames."""
    player.on_event = session.on_player_event
    await session.start()
    t = 0
    while t < until:
        clock.t = t
        player.advance()
        session.feed_audio(talk_mode.speech_frame(any(s <= t < e for s, e, _ in speech)), t)
        if t % 200 < talk_mode.FRAME_MS:
            session.feed_faces(t, [FACE] * faces_at(t))
        session.tick(t)
        for _ in range(60):
            await asyncio.sleep(0)
        t += talk_mode.FRAME_MS
    clock.t = until
    await session.stop()


LONG_FIRST = (
    "That's great to hear, and thanks for sharing all of that with me, it really helps me understand where you are "
    "coming from and how you have been working with your customers over the last few years in that sales role of yours. You"
)


def test_mf1_the_rest_of_a_reply_is_not_said_once_the_face_has_gone() -> None:
    speech = [(4000, 5000, "I worked in sales for five years.")]
    box: dict[str, Any] = {}
    llm = GatedLlm(lambda: box["s"].face.current is not None, LONG_FIRST, " clearly know the field well. What did you enjoy most?")
    session, clock, player, _f = virtual_session(speech, llm=llm)
    box["s"] = session
    asyncio.run(step_run(session, clock, player, 20_000, speech, lambda t: 0 if t >= 5_800 else 1))
    turn = [r for r in kinds(session.records, "reply") if r.get("heard")][0]
    assert turn["said"] and turn["said"][0].startswith("That's great to hear")
    assert not any("know the field" in s for s in turn["said"])
    assert not any("know the field" in text for _t, _k, text in player.played)
    assert kinds(session.records, "reply_dropped")[0]["why"] == "face_missing"
    # what was said stays in the history; nothing else of that reply does
    assert session.history[-1]["role"] == "assistant" and "know the field" not in session.history[-1]["content"]


def test_mf1_a_queued_sentence_is_dropped_when_the_face_goes() -> None:
    speech = [(4000, 5000, "I worked in sales for five years.")]
    session, clock, player, fakes = virtual_session(speech)

    async def three(messages: list[dict[str, Any]], on_delta: Any, **kw: Any) -> Any:
        if "(The call has just connected" in messages[-1]["content"]:
            text = "Hi, I'm Lexy."
        else:
            text = LONG_FIRST[:-4] + ". That is useful. What did you enjoy most?"
        on_delta(text)
        return talk_llm.StreamResult(True, text, 100, 200)

    fakes["llm"].stream = three  # type: ignore[method-assign]
    asyncio.run(run_virtual(session, clock, player, until_ms=20_000, speech=speech, faces_at=lambda t: 0 if t >= 5_800 else 1))
    cut = [c for c in kinds(session.records, "cut") if c["why"] == "face_missing"]
    assert cut and "What did you enjoy most?" in cut[0]["segments"]
    assert "What did you enjoy most?" not in [text for _t, _k, text in player.played]


def _failing_refresh() -> Any:
    calls = {"n": 0}

    async def take() -> tuple[dict[str, Any] | None, str]:
        calls["n"] += 1
        if calls["n"] > 1:
            return None, "timeout"
        return (await talk_mode.fake_noter()())[0], "ok"

    return take


def test_mf2_a_failed_refresh_means_no_note_and_the_facts_stay_out_of_the_history() -> None:
    speech = [(4000, 5000, "Am I wearing glasses?"), (12_000, 13_000, "Okay, thanks.")]
    session, player, fakes = run(speech, lambda t: 1, 20_000, noter=_failing_refresh())
    turn = kinds(session.records, "reply")[0]
    assert turn["camera"] and turn["note_stale"] and "fresh_note_ms" in turn
    assert "glasses" not in turn["facts"] and "note=" not in turn["facts"] and "face=present" in turn["facts"]
    assert all("[camera check" not in m["content"] for m in session.history)
    # the next turn's call carries his words, not the old facts
    assert all("[camera check" not in m["content"] for m in fakes["llm"].calls[-1][1:])
    assert "Nice glasses, by the way!" not in [t for _x, _k, t in player.played]


@pytest.mark.parametrize(
    "text",
    [
        "He was a short guy but very quick.",
        "My old manager was happy and calm about it.",
        "Could you tell me about your old job?",
        "She said you were the best at it.",
        "That sounds like a lovely team.",
    ],
)
def test_mf3_ordinary_conversation_is_not_forbidden(text: str) -> None:
    assert talk_llm.reply_forbidden(text) == []


@pytest.mark.parametrize(
    "text",
    [
        "You look young for your age.",
        "Nice hat!",
        "I love your figure.",
        "You look so beautiful.",
        "Your skin looks great.",
        "You look nervous.",
        "As a woman in sales, that is impressive.",
        "You look Indian.",
    ],
)
def test_mf3_personal_remarks_are_forbidden(text: str) -> None:
    assert talk_llm.reply_forbidden(text)


def test_mf3_a_camera_answer_is_never_silent() -> None:
    speech = [(4000, 5000, "Can you see me?")]
    session, clock, player, fakes = virtual_session(speech)

    async def bad(messages: list[dict[str, Any]], on_delta: Any, **kw: Any) -> Any:
        text = "Hi, I'm Lexy." if "(The call has just" in messages[-1]["content"] else "You look gorgeous today, and your skin looks great."
        on_delta(text)
        return talk_llm.StreamResult(True, text, 100, 200)

    fakes["llm"].stream = bad  # type: ignore[method-assign]
    asyncio.run(run_virtual(session, clock, player, until_ms=10_000, speech=speech, faces_at=lambda t: 1))
    turn = kinds(session.records, "reply")[0]
    assert turn["said"] == ["Yes, I can see you on camera."] and turn["fallback"]
    assert any(str(r).startswith("forbidden:") for r in turn["replaced"])


def test_mf3_only_the_offending_clause_goes() -> None:
    out, cut = talk_llm.strip_clauses("Great answer, and you look so young.", lambda c: bool(talk_llm.reply_forbidden(c)))
    assert cut and out == "Great answer."
    comp = Compliments()
    note = {**NOTE, "overall_look": "unsure"}
    said, kept, why = comp.judge(
        "Yes, I can see you on camera, and you look calm and ready.",
        offered=note_subjects(note),
        note=note,
        unprompted=False,
        presence="present",
        episode_open=False,
        taken=False,
    )
    assert said == "Yes, I can see you on camera." and kept is None and why == ["not_offered"]


def test_sf4_after_a_stall_closes_the_episode_a_missing_face_gets_a_new_line() -> None:
    d = Driver()
    d.run(8_000, lambda t: 0 if t >= 5_000 else 1)
    for t in range(8_000, 30_000, 100):  # the video stops
        if d.playing is not None and t >= d.playing_until:
            d.face.on_line_done(d.playing.episode, d.playing_until)
            d.playing = None
        for say in d.face.tick(t, d.playing is not None, False, video_ok=False):
            d.said.append(say)
            d.playing, d.playing_until = say, t + 2_000
    assert [s.kind for s in d.said] == ["first", "stalled", "close"]
    d.run(40_000, lambda t: 0, start=30_000)  # the video is back, still without his face
    later = [s for s in d.said if s.t_ms >= 30_000]
    assert later and later[0].kind == "first" and later[0].t_ms - 30_000 <= 3_000
    assert len(d.face.episodes) == 2


@pytest.mark.parametrize("delta", [500, 2_500])  # while the thank-you plays, and just after it
def test_sf5_lost_again_right_after_the_thank_you_gets_a_line_at_once(delta: int) -> None:
    d = Driver()
    ack: dict[str, int] = {}

    def faces(t: int) -> int:
        if "t" not in ack:
            hit = [s.t_ms for s in d.said if s.kind == "ack"]
            if hit:
                ack["t"] = hit[0]
        if 5_000 <= t < 12_000:
            return 0
        return 0 if "t" in ack and t >= ack["t"] + delta else 1

    d.run(40_000, faces)
    lost = ack["t"] + delta
    after = [s for s in d.said if s.t_ms > ack["t"]]
    assert after and after[0].kind == "repeat" and after[0].t_ms - lost <= 3_000
    assert len(d.face.episodes) == 1


def test_sf6_a_short_generated_pool_still_gives_different_lines() -> None:
    pool = LinePool()
    pool.install({"repeat": ["Could you come back into view, please?"]})
    used: set[str] = set()
    takes = []
    for _ in range(4):
        line, _s = pool.take("repeat", used)
        used.add(line)
        takes.append(line)
    assert len(set(takes)) == 4 and takes[0] == "Could you come back into view, please?"
    again = [pool.take("repeat")[0] for _ in range(6)]
    assert all(a != b for a, b in zip(again, again[1:], strict=False))


def test_sf7_her_audio_is_stamped_when_heard_and_his_when_captured(monkeypatch: pytest.MonkeyPatch) -> None:
    import time
    from types import SimpleNamespace

    from lexy_lab.talk_audio import Microphone, Segment, SoundPlayer

    monkeypatch.setattr(time, "monotonic", lambda: 100.0)
    events: list[tuple[str, float]] = []
    player = SoundPlayer(lambda kind, seg, t: events.append((kind, t)))
    player.rate = 16_000
    player.enqueue(Segment(1, "a", "reply", True, np.zeros(800, dtype=np.float32), 16_000))  # 50 ms
    out = np.zeros((3_200, 1), dtype=np.float32)
    player._callback(out, 3_200, SimpleNamespace(currentTime=10.0, outputBufferDacTime=10.08), None)
    assert events[0] == ("start", pytest.approx(100.08)) and events[1] == ("done", pytest.approx(100.13))
    assert player.delay_ms == 80
    # a driver without times (or a nonsense one) adds nothing
    player.enqueue(Segment(2, "b", "reply", True, np.zeros(800, dtype=np.float32), 16_000))
    player._callback(out, 3_200, SimpleNamespace(currentTime=0.0, outputBufferDacTime=0.0), None)
    assert events[2] == ("start", pytest.approx(100.0)) and player.delay_ms == 0
    got: list[float] = []
    mic = Microphone(lambda frame, t: got.append(t))
    mic._on_block(np.zeros((512, 1), dtype=np.float32), 512, SimpleNamespace(currentTime=10.0, inputBufferAdcTime=9.94))
    assert got[0] == pytest.approx(100.0 - 0.028) and mic.delay_ms == 28


def test_sf7_the_summary_separates_camera_turns_and_leaves_false_episodes_out() -> None:
    records = [
        {"kind": "reply", "heard": "a", "end_to_first_audio_ms": 1_000, "end_to_first_token_ms": 800},
        {"kind": "reply", "heard": "b", "end_to_first_audio_ms": 1_200, "end_to_first_token_ms": 900},
        {"kind": "reply", "heard": "c", "camera": "see_me", "end_to_first_audio_ms": 4_000, "fresh_note_ms": 2_500},
        {"kind": "reply", "heard": "d", "compliment": {"subject": "glasses", "unprompted": True}, "replaced": ["compliment:wrong_value"]},
    ]
    episodes = [{"leave_to_voice_ms": 1_500, "back_to_ack_ms": 1_100}, {"leave_to_voice_ms": 9_000, "false_mark": True}]
    md = talk_mode.summarise(records, episodes, {"false": 1, "miss": 0}, {})
    assert "| End of his speech -> her first audio, ordinary turns, median | 1.10 s (n=2) |" in md
    assert "| End of his speech -> her first audio, camera turns (incl. a fresh note), median | 4.00 s (n=1) |" in md
    assert "| Face-missing episodes (marked false) | 2 (1) |" in md
    assert "| Face left -> her voice, median (episodes not marked false) | 1.50 s (n=1) |" in md
    assert "| Compliments: unprompted / on a camera question (removed by the check) | 1 / 0 (1) |" in md
    assert "output latency" in md


def test_nit_the_start_up_notice_names_the_second_person_note() -> None:
    from lexy_lab import talk_run

    assert "second face" in " ".join(talk_run.provider_lines("sarvam", "inworld"))


def test_nit_helping_with_the_answers_is_an_accusation_and_camera_turns_are_checked() -> None:
    assert talk_llm.accuses("Is someone there helping you with the answers?")
    assert talk_llm.accuses("Is anyone feeding you the answers?")
    assert not talk_llm.accuses("Is anyone there with you?")
    speech = [(4000, 5000, "Is there anyone else in the frame?")]
    session, clock, player, fakes = virtual_session(speech)

    async def accusing(messages: list[dict[str, Any]], on_delta: Any, **kw: Any) -> Any:
        text = "Hi, I'm Lexy." if "(The call has just" in messages[-1]["content"] else "Is someone there helping you with the answers?"
        on_delta(text)
        return talk_llm.StreamResult(True, text, 100, 200)

    fakes["llm"].stream = accusing  # type: ignore[method-assign]
    asyncio.run(run_virtual(session, clock, player, until_ms=10_000, speech=speech, faces_at=lambda t: 1))
    turn = kinds(session.records, "reply")[0]
    assert "accusation" in turn["replaced"] and turn["said"] == ["Yes, I can see you on camera."]


def test_nit_a_failed_episode_answer_does_not_pause_the_repeats() -> None:
    speech = [(32_000, 33_500, "How long will this take?")]
    session, clock, player, fakes = virtual_session(speech)
    real = fakes["llm"].stream

    async def broken(messages: list[dict[str, Any]], on_delta: Any, **kw: Any) -> Any:
        if messages[0]["content"] == talk_llm.ANSWER_PROMPT:
            raise RuntimeError("boom")
        return await real(messages, on_delta, **kw)

    fakes["llm"].stream = broken  # type: ignore[method-assign]
    asyncio.run(run_virtual(session, clock, player, until_ms=55_000, speech=speech, faces_at=lambda t: 0 if t >= 20_000 else 1))
    held = kinds(session.records, "held")[0]
    assert held["answer_error"] == "RuntimeError" and held["answer"] is None
    assert not session.face.episodes[0].answer_pending
    # the repeats went on: a repeat after the question, not 10 s of silence and then nothing
    assert [t for t, k, _x in player.played if k == "repeat" and t > 33_500]


def test_nit_a_helper_that_fails_its_start_check_is_still_closed() -> None:
    from lexy_lab import talk_run

    closed: list[int] = []

    class Bad:
        def start(self) -> None:
            raise RuntimeError("no PING")

        def close(self) -> None:
            closed.append(1)

    helpers = talk_run.Helpers(Bad)
    with pytest.raises(RuntimeError):
        helpers.get()
    helpers.close_all()
    assert closed == [1]


def test_nit_the_camera_loop_waits_when_there_is_no_frame() -> None:
    from lexy_lab import talk_run

    waits: list[float] = []

    class Stop:
        def wait(self, s: float) -> bool:
            waits.append(s)
            return False

    assert talk_run.next_frame(None, Stop(), read=lambda cap: None) is None and waits == [0.01]
    assert talk_run.next_frame(None, Stop(), read=lambda cap: "frame") == "frame" and waits == [0.01]


def test_nit_ctrl_c_ends_quietly_with_130(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    from lexy_lab import talk_run

    async def interrupted(args: Any) -> int:
        raise KeyboardInterrupt

    monkeypatch.setattr(talk_run, "run_talk_async", interrupted)
    assert talk_run.run_talk(object()) == 130
    assert "Traceback" not in capsys.readouterr().err


def test_nit_back_ms_survives_a_one_sample_gap() -> None:
    d = Driver()
    d.run(20_000, lambda t: 0 if 5_000 <= t < 12_000 or t == 12_400 else 1)
    assert d.face.episodes[0].back_ms == 12_000


def test_nit_a_dropped_reply_leaves_his_words_in_one_place() -> None:
    speech = [(4000, 5000, "I worked in sales."), (6200, 7000, "Mostly B2B.")]
    box: dict[str, Any] = {}
    llm = GatedLlm(lambda: box["c"].t > 8_500, "", "Nice. What did you enjoy most?")
    session, clock, player, _f = virtual_session(speech, llm=llm, headphones=True)
    box["c"] = clock
    asyncio.run(step_run(session, clock, player, 14_000, speech, lambda t: 1))
    assert kinds(session.records, "reply_dropped")[0]["why"] == "more_speech"
    users = [m["content"] for m in session.history if m["role"] == "user"]
    assert users == ["I worked in sales. Mostly B2B."]


# ── compliments (briefs/pr12-notes.md) ──────────────────────────────────────


NOTE = {
    "faces": "1",
    "main_face_visible": "yes",
    "glasses": "yes",
    "facial_hair": "beard",
    "top_colour": "black",
    "top_type": "collared_shirt",
    "background_kind": "shelves",
    "objects": ["plant"],
    "lighting": "good",
    "other_people": "no",
    "smiling": "yes",
    "hair": "short",
    "accessories": ["watch"],
    "overall_look": "smart_casual",
    "confidence": "high",
}


def _judge(comp: Compliments, sentence: str, note: dict[str, Any] = NOTE, unprompted: bool = True, **kw: Any) -> Any:
    args = {"offered": note_subjects(note), "note": note, "unprompted": unprompted, "presence": "present", "episode_open": False}
    args.update(kw)
    return comp.judge(sentence, taken=args.pop("taken", False), **args)


@pytest.mark.parametrize(
    ("sentence", "subject"),
    [
        ("I like your glasses.", "glasses"),
        ("That black shirt looks sharp.", "top"),
        ("Nice shelves behind you.", "background"),
        ("Your lighting is great.", "lighting"),
        ("Lovely smile!", "smile"),
        ("You look bright and fresh.", "smile"),
        ("Nice short hair.", "hair"),
        ("That beard suits you.", "facial_hair"),
        ("Nice watch.", "accessories"),
        ("You look sharp.", "overall_look"),
        ("Great posture, by the way.", "overall_look"),
    ],
)
def test_a_compliment_backed_by_the_note_is_kept(sentence: str, subject: str) -> None:
    said, kept, why = _judge(Compliments(), sentence)
    assert said == sentence and kept == subject and why == []


@pytest.mark.parametrize(
    ("sentence", "note", "reason"),
    [
        ("I love your blue shirt.", NOTE, "wrong_value"),  # the note says black
        ("Nice sunglasses.", NOTE, "wrong_value"),
        ("Nice long hair.", NOTE, "wrong_value"),
        ("Nice curly hair.", NOTE, "wrong_value"),
        ("Lovely earrings.", NOTE, "wrong_value"),  # only a watch is listed
        ("Nice moustache.", NOTE, "wrong_value"),
        ("Nice hair.", {**NOTE, "hair": "covered"}, "not_offered"),
        ("Nice hair.", {**NOTE, "hair": "unsure"}, "not_offered"),
        ("Lovely smile!", {**NOTE, "smiling": "unsure"}, "not_offered"),
        ("Nice watch.", {**NOTE, "accessories": ["none"]}, "not_offered"),
        ("Nice glasses and a lovely smile.", NOTE, "two_subjects"),
    ],
)
def test_a_compliment_the_note_does_not_back_is_removed(sentence: str, note: dict[str, Any], reason: str) -> None:
    said, kept, why = _judge(Compliments(), sentence, note)
    assert kept is None and why == [reason] and said == ""


def test_a_removed_compliment_takes_only_its_clause() -> None:
    said, kept, why = _judge(Compliments(), "That's a strong answer, and I love your blue shirt.")
    assert said == "That's a strong answer." and kept is None and why == ["wrong_value"]


def test_ordinary_words_are_not_compliments() -> None:
    for text in (
        "That was your top priority.",
        "Your background in sales helps.",
        "Let's look at the numbers.",
        "Is there room for growth?",
        "Nice! What was the big picture?",
        "Great answer.",
    ):
        assert find(text) == [], text


def test_one_unprompted_then_one_on_a_camera_question_on_another_subject() -> None:
    comp = Compliments()
    offered, why = comp.options(camera=None, note=NOTE, note_age_ms=2_000, presence="present", faces=1, episode_open=False)
    assert why == "" and "glasses" in offered and "hair" in offered
    said, kept, _w = _judge(comp, "I like your glasses.", offered=offered)
    assert kept == "glasses"
    comp.record("glasses", True, 5_000, "n1")
    assert comp.options(camera=None, note=NOTE, note_age_ms=1_000, presence="present", faces=1, episode_open=False) == ({}, "done")
    cam, _ = comp.options(camera="see_me", note=NOTE, note_age_ms=1_000, presence="present", faces=1, episode_open=False)
    assert "glasses" not in cam and "accessories" in cam
    assert _judge(comp, "Nice glasses!", offered=cam, unprompted=False)[2] == ["repeat"]
    assert _judge(comp, "Nice watch, and nice shelves.", offered=cam, unprompted=False)[2] == ["second_compliment"]
    comp.record("accessories", False, 9_000, "n2")
    assert (
        comp.options(camera="see_me", note=NOTE, note_age_ms=1_000, presence="present", faces=1, episode_open=False)[1] == "prompted_done"
    )
    assert (
        comp.options(camera="people", note=NOTE, note_age_ms=1_000, presence="present", faces=1, episode_open=False)[1] == "people_question"
    )


def test_an_unprompted_compliment_is_offered_on_three_turns_at_most() -> None:
    comp = Compliments()
    for _ in range(3):
        assert comp.options(camera=None, note=NOTE, note_age_ms=1, presence="present", faces=1, episode_open=False)[0]
    assert comp.options(camera=None, note=NOTE, note_age_ms=1, presence="present", faces=1, episode_open=False) == ({}, "offers_used")


@pytest.mark.parametrize(
    ("kw", "reason"),
    [
        ({"episode_open": True}, "face_missing"),
        ({"other_line": True}, "face_line"),
        ({"note": None}, "no_note"),
        ({"note_age_ms": 10_001}, "stale_note"),
        ({"note": {**NOTE, "confidence": "low"}}, "low_confidence"),
        ({"presence": "absent"}, "no_face"),
        ({"note": {**NOTE, "main_face_visible": "no"}}, "no_face"),
        ({"faces": 2}, "others_in_view"),
        ({"note": {**NOTE, "other_people": "yes"}}, "others_in_view"),
    ],
)
def test_no_compliment_unless_the_moment_is_right(kw: dict[str, Any], reason: str) -> None:
    base = {"note": NOTE, "note_age_ms": 2_000, "presence": "present", "faces": 1, "episode_open": False, "other_line": False}
    assert eligible(**{**base, **kw}) == reason
    assert Compliments().options(camera=None, **{**base, **kw}) == ({}, reason)


def test_a_compliment_is_never_given_while_the_face_is_away() -> None:
    said, kept, why = _judge(Compliments(), "Nice glasses.", episode_open=True)
    assert kept is None and why == ["no_face"] and said == ""


def test_in_a_session_she_gives_one_unprompted_compliment(tmp_path: Path) -> None:
    speech = [(4000, 5000, "I worked in sales."), (12_000, 13_000, "Mostly B2B."), (18_000, 19_000, "I liked the people.")]
    log = JsonlWriter(tmp_path / "t.jsonl")
    session, player, fakes = run(speech, lambda t: 1, 25_000, log=log)
    log.close()
    turns = kinds(session.records, "reply")
    given = [r["compliment"] for r in turns if "compliment" in r]
    assert given == [{"subject": "glasses", "unprompted": True}]
    assert "glasses" in turns[0]["compliment_offer"] and "compliment_offer" not in turns[1]
    assert any("I like your glasses" in t for _x, _k, t in player.played)
    offered_calls = [c for c in fakes["llm"].calls if "[compliment option:" in c[-1]["content"]]
    assert len(offered_calls) == 1
    assert all("[compliment option" not in m["content"] for m in session.history)
    md = talk_mode.summarise(session.records, [], {}, {})
    assert "| Compliments: unprompted / on a camera question (removed by the check) | 1 / 0 (0) |" in md
    lines = [json.loads(x) for x in (tmp_path / "t.jsonl").read_text(encoding="utf-8").splitlines()]
    assert any(x.get("compliment") == {"subject": "glasses", "unprompted": True} for x in lines)


def test_no_compliments_switches_them_off() -> None:
    speech = [(4000, 5000, "I worked in sales."), (12_000, 13_000, "Can you see me?")]
    session, player, fakes = run(speech, lambda t: 1, 18_000, compliments=False)
    assert not [r for r in session.records if "compliment" in r or "compliment_offer" in r]
    assert all("[compliment option:" not in c[-1]["content"] for c in fakes["llm"].calls)
    played = [t for _x, _k, t in player.played]
    assert "Nice glasses, by the way!" not in played and "Yes, I can see you on camera." in played
    from lexy_lab.cli import build_parser

    assert build_parser().parse_args(["talk", "--no-compliments"]).no_compliments is True
    assert build_parser().parse_args(["talk"]).no_compliments is False


def test_no_compliment_with_someone_else_in_view() -> None:
    session, _p, fakes = run([(4000, 5000, "I worked in sales.")], lambda t: 2, 10_000)
    turn = kinds(session.records, "reply")[0]
    assert turn["compliment_skip"] == "others_in_view" and "compliment" not in turn
    assert all("[compliment option:" not in c[-1]["content"] for c in fakes["llm"].calls)


def test_the_camera_facts_carry_the_new_fields() -> None:
    block = talk_facts("present", 1, "on", "n1", NOTE)
    for part in ("hair=short", "smiling=yes", "accessories=watch", "overall_look=smart_casual", "facial_hair=beard"):
        assert part in block
    assert "hair" not in talk_facts("present", 1, "on", "n1", {**NOTE, "hair": "not_visible", "facial_hair": "unsure"}).split("note=")[1]
