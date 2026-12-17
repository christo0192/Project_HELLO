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
from lexy_lab import talk_llm, talk_speech
from lexy_lab.common import JsonlWriter
from lexy_lab.models import PROVIDERS, CallResult
from lexy_lab.talk_audio import Utterance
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
