"""``talk``: a hands-free spoken conversation with Lexy while the camera watches, like a Meet call.

``TalkSession`` is the whole conversation logic with everything outside injected (clock, speech to
text, her model, text to speech, the scene-note taker, the speakers), so it runs the same on the
laptop and in a virtual-time test:

- his speech: 32 ms microphone frames -> ``Endpointer`` (Silero VAD) -> an utterance -> text.
  Without ``headphones`` the microphone is ignored while she speaks and for 250 ms after (her own
  voice from the speakers); with headphones he may talk over her and an interruptible reply stops;
- her reply: streamed from her model, cut into sentences, each sentence checked against the
  presence AT THAT MOMENT (``ask.check_reply``), the conversation-safe forbidden list
  (``talk_llm.reply_forbidden``; only the offending clause goes), on camera turns the accusation
  check, and the compliment check (``talk_compliment``), then spoken as soon as it is ready. Once
  the face goes away nothing more of the reply is said. A camera question adds the camera facts
  (presence AND the scene note, only when it is fresh: a note older than 3 s is refreshed first and
  a failed refresh means no note); the facts go with that one message, never into the history. A
  camera answer that the checks empty becomes the true line for the presence;
- her eyes: ``talk_face.FaceTalk`` (the real ``FaceAbsentRule`` plus the challenge's M-E
  hysteresis) decides every face line; ``SecondPerson`` decides the once-per-appearance question;
- everything is logged in ``transcript.jsonl``; ``summary.md`` gives medians and counts.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from . import scene
from .ask import check_reply, facts_block, offline_answer
from .common import JsonlWriter, median, redact
from .talk_audio import FRAME_MS, Endpointer, Segment, Utterance
from .talk_compliment import Compliments, option_block
from .talk_face import FaceTalk, Say, SecondPerson, TalkFaceConfig
from .talk_llm import (
    ANSWER_PROMPT,
    OPENER_USER,
    PERSONA,
    LinePool,
    SentenceSplitter,
    accuses,
    answer_ok,
    camera_question,
    is_question,
    last_question,
    reply_forbidden,
    strip_clauses,
)
from .talk_speech import SttResult, TtsResult

REPLY_FALLBACK = "Sorry, I didn't catch that. Could you say it again?"
REPLY_CONTINUE = "Thanks for that. Could you tell me a little more?"
GO_ON = "You were saying something, please go on."
FACE_KINDS = ("first", "repeat", "past", "ack", "stalled", "close", "answer", "second_person", "reentry")
#: the facts the talk camera block carries (``ask.NOTE_ITEMS`` plus the fields for compliments)
TALK_NOTE_ITEMS = (
    "glasses",
    "top_colour",
    "top_type",
    "facial_hair",
    "hair",
    "smiling",
    "accessories",
    "overall_look",
    "background_kind",
    "lighting",
)


@dataclass
class TalkConfig:
    headphones: bool = False
    echo_tail_ms: int = 250
    note_every_ms: int = 10_000
    note_fresh_ms: int = 3_000
    answer_deadline_ms: int = 2_500
    reply_timeout_s: float = 10.0
    video_stall_ms: int = 2_000
    pause_ms: int = 200  # his "pause": no voiced frame for this long
    history_turns: int = 12
    compliments: bool = True


def talk_facts(presence: str, faces: int | None, video: str, note_id: str | None, note: dict[str, Any] | None) -> str:
    """``ask.facts_block`` plus the people count from a confident note (``others_in_view``)."""
    block = facts_block(presence, faces, video, note_id, note, TALK_NOTE_ITEMS)
    if presence == "present" and note and note.get("confidence") == "high" and note.get("other_people") in ("yes", "no"):
        block = block[:-1] + f"; others_in_view={note['other_people']}]"
    return block


class TalkSession:
    def __init__(
        self,
        cfg: TalkConfig,
        *,
        clock: Callable[[], int],
        endpointer: Endpointer,
        stt: Any,
        tts: Any,
        llm: Any,
        noter: Callable[[], Awaitable[tuple[dict[str, Any] | None, str]]],
        player: Any,
        face: FaceTalk,
        pool: LinePool,
        log: JsonlWriter | None = None,
        say: Callable[[str], None] = print,
        audio_cache: dict[str, TtsResult] | None = None,
        secrets: list[str] | None = None,
        save_utterance: Callable[[Utterance, int], None] | None = None,
    ) -> None:
        self.cfg = cfg
        self.now = clock
        self.ep = endpointer
        self.stt = stt
        self.tts = tts
        self.llm = llm
        self.noter = noter
        self.player = player
        self.face = face
        self.second = SecondPerson()
        self.pool = pool
        self.log = log
        self.say_out = say
        self.audio = dict(audio_cache or {})
        self.secrets = secrets or []
        self.save_utterance = save_utterance
        self.history: list[dict[str, str]] = []
        self.tasks: set[asyncio.Task[Any]] = set()
        self.reply_task: asyncio.Task[Any] | None = None
        self.mute_until = 0
        self.seg_n = 0
        self.turn_n = 0
        self.turns: dict[int, dict[str, Any]] = {}
        self.records: list[dict[str, Any]] = []
        self.face_lines: list[dict[str, Any]] = []
        self.note: dict[str, Any] | None = None
        self.note_t: int | None = None
        self.note_n = 0
        self.note_lock = asyncio.Lock()
        self.last_note_request = -(10**9)
        self.last_question: str | None = None
        self.carry = ""
        self.faces = 0
        self.last_sample_t: int | None = None
        self.known_episode: tuple[int, str] | None = None
        self.second_pending = False
        self.last_heard = ""
        self.last_said = ""
        self.marks = {"false": 0, "miss": 0}
        self.stopped = False
        self.compliments = Compliments(enabled=cfg.compliments)

    # ── small helpers ───────────────────────────────────────────────────────

    def note_age(self) -> int | None:
        return None if self.note_t is None else self.now() - self.note_t

    def other_line_playing(self) -> bool:
        current = self.player.current
        return current is not None and current.kind in FACE_KINDS

    def _spawn(self, coro: Awaitable[Any]) -> asyncio.Task[Any]:
        task = asyncio.ensure_future(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def drain(self) -> None:
        """Wait until every running task is done (used by the virtual-time runs)."""
        for _ in range(50):
            await asyncio.sleep(0)
        while self.tasks:
            await asyncio.gather(*list(self.tasks), return_exceptions=True)
            for _ in range(5):
                await asyncio.sleep(0)

    def _write(self, record: dict[str, Any]) -> None:
        record = {"t_ms": self.now(), **record}
        self.records.append(record)
        if self.log is not None:
            self.log.write(json.loads(redact(json.dumps(record), self.secrets)))

    def video(self) -> str:
        if self.last_sample_t is None:
            return "unknown"
        return "on" if self.now() - self.last_sample_t <= self.cfg.video_stall_ms else "stalled"

    def presence(self) -> str:
        return self.face.presence() if self.video() == "on" else "unknown"

    def candidate_speaking(self, t: int) -> bool:
        last = self.ep.last_voice_ms
        return self.ep.in_speech and last is not None and t - last < self.cfg.pause_ms

    async def _synth(self, text: str) -> TtsResult:
        cached = self.audio.get(text)
        if cached is not None and cached.ok:
            return TtsResult(True, cached.pcm, cached.rate, 0, 0)
        return await self.tts.synth(text)

    def _segment(self, text: str, kind: str, interruptible: bool, tts: TtsResult, meta: dict[str, Any]) -> Segment:
        self.seg_n += 1
        return Segment(self.seg_n, text, kind, interruptible, tts.samples(), tts.rate, meta)

    # ── start ───────────────────────────────────────────────────────────────

    async def start(self) -> None:
        self._write({"kind": "start", "headphones": self.cfg.headphones})
        self.reply_task = self._spawn(self._reply([{"role": "user", "content": OPENER_USER}], turn=None, camera=None))

    # ── inputs ──────────────────────────────────────────────────────────────

    def feed_audio(self, frame: np.ndarray, t: int) -> None:
        if self.stopped:
            return
        if not self.cfg.headphones and (self.player.busy or t < self.mute_until):
            if self.ep.in_speech or self.ep.last_voice_ms is not None:
                self.ep.reset()
            return
        for kind, value in self.ep.feed(frame, t):
            if kind == "start":
                current = self.player.current
                if self.cfg.headphones and current is not None and current.interruptible:
                    self._cut_reply("barge_in")
            elif kind == "end":
                self._on_utterance(value)

    def feed_faces(self, t: int, faces: list[Any] | tuple[Any, ...], src_w: int = 640, src_h: int = 360) -> None:
        from .presence import present_count

        if self.stopped:
            return
        self.last_sample_t = t
        self.face.on_sample(t, list(faces), src_w, src_h)
        self.faces = present_count(list(faces))
        if self.second.on_sample(t, self.faces):
            self._spawn(self._take_note("second_person"))
        ep = self.face.current
        state = (ep.n, ep.state) if ep is not None else None
        prev = self.known_episode
        if state != prev:
            if ep is not None and ep.state == "absent":
                self._on_episode_start()  # a new episode, or the same one lost again within 3 s
            elif prev is not None and prev[1] == "absent":
                self._spawn(self._take_note("episode_end"))
            self.known_episode = state

    def _on_episode_start(self) -> None:
        # the rest of her reply is wrong now, even while its first sentence is still playing: stop
        # writing it, and drop the sentences (and a re-entry) queued but not yet started. What is
        # playing now ends, or is cut by the face line after the 1 s wait.
        if self.reply_task is not None and not self.reply_task.done():
            self.reply_task.cancel()
            self._write({"kind": "reply_dropped", "why": "face_missing"})
        dropped = self.player.drop_queued()
        if dropped:
            self._write({"kind": "cut", "why": "face_missing", "segments": [s.text for s in dropped]})
        self._spawn(self._take_note("episode_start"))

    def on_key(self, key: str) -> None:
        if key == "f":
            n = self.face.mark_false()
            self.marks["false"] += 1
            self._write({"kind": "mark", "mark": "false_trigger", "episode": n})
        elif key == "m":
            self.face.mark_miss(self.now())
            self.marks["miss"] += 1
            self._write({"kind": "mark", "mark": "miss"})

    def on_player_event(self, kind: str, seg: Segment, t: int) -> None:
        meta = seg.meta
        if kind == "start":
            self.last_said = seg.text
            self.say_out(f"Lexy> {seg.text}" + (f"   [{seg.kind}]" if seg.kind != "reply" else ""))
            if "episode" in meta:
                self.face.on_line_started(meta["episode"], seg.kind, t)
                rec = meta.get("record")
                if rec is not None:
                    rec["say_to_voice_ms"] = t - meta["say_t"]
            turn = meta.get("turn")
            if turn is not None and turn in self.turns:
                rec = self.turns[turn]
                if rec.get("first_audio_t") is None:
                    rec["first_audio_t"] = t
                    if rec.get("speech_end_ms") is not None:
                        rec["end_to_first_audio_ms"] = t - rec["speech_end_ms"]
                self._maybe_close_turn(turn)
        elif kind in ("done", "cut"):
            self.mute_until = t + self.cfg.echo_tail_ms
            if "episode" in meta and seg.kind in ("first", "repeat", "past", "ack", "stalled", "close", "answer"):
                self.face.on_line_done(meta["episode"], t)
            turn = meta.get("turn")
            if kind == "cut" and turn is not None and turn in self.turns:
                self.turns[turn]["cut"] = True
                self._maybe_close_turn(turn, force=True)

    # ── the clock tick ──────────────────────────────────────────────────────

    def tick(self, t: int) -> None:
        if self.stopped:
            return
        video_ok = self.video() == "on"
        for say in self.face.tick(t, self.player.busy, self.candidate_speaking(t), video_ok):
            self._spawn(self._speak_face(say))
        if t - self.last_note_request >= self.cfg.note_every_ms and not self.note_lock.locked():
            self._spawn(self._take_note("every"))
        if (
            self.face.current is None
            and not self.player.busy
            and not self.ep.in_speech
            and (self.reply_task is None or self.reply_task.done())
            and self.second.should_ask(t, self.note, self.note_t)
        ):
            self.second.mark_asked()
            self._spawn(self._speak_plain("second_person"))

    # ── notes ───────────────────────────────────────────────────────────────

    async def _take_note(self, reason: str) -> None:
        self.last_note_request = self.now()
        async with self.note_lock:
            t0 = self.now()
            try:
                note, why = await self.noter()
            except Exception as exc:  # noqa: BLE001
                note, why = None, type(exc).__name__
            if note is not None:
                self.note_n += 1
                self.note, self.note_t = note, t0
            self._write(
                {
                    "kind": "note",
                    "reason": reason,
                    "ok": note is not None,
                    "why": why if note is None else "",
                    "ms": self.now() - t0,
                    "note_id": f"n{self.note_n}" if note is not None else None,
                    "note": scene.note_line(note) if note is not None else None,
                }
            )

    # ── face lines ──────────────────────────────────────────────────────────

    async def _speak_face(self, say: Say) -> None:
        t = self.now()
        if say.cut_lexy:
            self._cut_reply("face_line")
        if say.over_candidate:
            utt = self.ep.flush(t)
            if utt is not None:
                self._spawn(self._held(utt, partial=True))
        record = {**say.as_dict(), "kind": "face_line", "line_kind": say.kind}
        self.face_lines.append(record)
        tts = await self._synth(say.text)
        if not tts.ok:
            record["tts_error"] = tts.error
            self._write(record)
            self.face.on_line_done(say.episode, self.now())
            return
        self.player.enqueue(self._segment(say.text, say.kind, False, tts, {"episode": say.episode, "say_t": say.t_ms, "record": record}))
        self._write({k: v for k, v in record.items()})
        if say.reentry:
            ep = self.face.episodes[say.episode - 1]
            text = None
            if ep.mid_answer:
                text = GO_ON
            elif say.kind != "past" or ep.lexy_cut:
                text = (
                    f"So, as I was asking: {self.last_question}"
                    if self.last_question
                    else ("Let's carry on." if say.kind == "ack" else None)
                )
            if text and text != say.text:
                res = await self._synth(text)
                gone = self.face.current is not None  # he went away again while it was being made
                if res.ok and not gone:
                    self.player.enqueue(self._segment(text, "reentry", True, res, {}))
                self._write(
                    {
                        "kind": "reentry",
                        "episode": say.episode,
                        "text": text,
                        "mid_answer": ep.mid_answer,
                        "lexy_cut": ep.lexy_cut,
                        **({"dropped": "face_missing"} if gone else {}),
                    }
                )

    async def _speak_plain(self, kind: str) -> None:
        text, source = self.pool.take(kind)
        tts = await self._synth(text)
        self._write({"kind": "line", "line_kind": kind, "text": text, "source": source, "tts_error": "" if tts.ok else tts.error})
        if tts.ok:
            self.player.enqueue(self._segment(text, kind, False, tts, {}))

    def _cut_reply(self, why: str) -> None:
        task = self.reply_task
        if task is not None and not task.done():
            task.cancel()
        cut = self.player.stop()
        if cut or (task is not None and not task.done()):
            self._write({"kind": "cut", "why": why, "segments": [s.text for s in cut]})

    # ── his speech ──────────────────────────────────────────────────────────

    def _on_utterance(self, utt: Utterance) -> None:
        if self.save_utterance is not None:
            self.save_utterance(utt, self.turn_n + 1)
        if self.face.current is not None:
            self._spawn(self._held(utt, partial=False))
            return
        if self.reply_task is not None and not self.reply_task.done() and not self.player.busy:
            self.reply_task.cancel()  # he went on talking before she started: answer both parts together
            self._write({"kind": "reply_dropped", "why": "more_speech"})
        self.reply_task = self._spawn(self._turn(utt))

    def _new_turn(self, utt: Utterance, kind: str) -> dict[str, Any]:
        self.turn_n += 1
        rec = {
            "kind": kind,
            "turn": self.turn_n,
            "speech_start_ms": utt.start_ms,
            "speech_end_ms": utt.end_ms,
            "voiced_ms": utt.voiced_ms,
            "partial": utt.partial,
            "end_wait_ms": utt.decided_ms - utt.end_ms,
        }
        self.turns[self.turn_n] = rec
        return rec

    async def _hear(self, utt: Utterance, rec: dict[str, Any]) -> str:
        res: SttResult = await self.stt.transcribe(utt)
        t = self.now()
        rec["stt_ms"] = res.ms
        rec["end_to_text_ms"] = t - utt.end_ms
        rec["heard"] = res.text if res.ok else ""
        if not res.ok:
            rec["stt_error"] = res.error
        if res.text:
            self.last_heard = res.text
            self.say_out(f"You>   {res.text}")
        return res.text if res.ok else ""

    async def _held(self, utt: Utterance, partial: bool) -> None:
        """His speech while the face is away: transcribed and logged; only a question is answered."""
        rec = self._new_turn(utt, "held")
        text = await self._hear(utt, rec)
        rec["question"] = bool(text) and is_question(text)
        if rec["question"] and self.face.answer_slot():
            resolved = False
            try:
                ep_n = self.face.current.n if self.face.current else None
                t0 = self.now()
                try:
                    answer = await self._episode_answer(text)
                except Exception as exc:  # noqa: BLE001 - no answer: the next repeat is said instead
                    answer = None
                    rec["answer_error"] = type(exc).__name__
                rec["answer_ms"] = self.now() - t0
                rec["answer"] = answer
                for say in self.face.say_answer(self.now(), answer):
                    rec["said"] = say.text
                    rec["said_kind"] = say.kind
                    rec["episode"] = ep_n
                    self._spawn(self._speak_face(say))
                resolved = True
            finally:
                if not resolved:  # cancelled while waiting: the repeats must not stay paused
                    self.face.release_answer()
        self._close_turn(rec)

    async def _episode_answer(self, text: str) -> str | None:
        parts: list[str] = []
        try:
            res = await asyncio.wait_for(
                self.llm.stream(
                    [{"role": "system", "content": ANSWER_PROMPT}, {"role": "user", "content": text}],
                    parts.append,
                    max_tokens=60,
                    timeout_s=self.cfg.answer_deadline_ms / 1000,
                ),
                timeout=self.cfg.answer_deadline_ms / 1000,
            )
        except TimeoutError:
            return None
        answer = " ".join((res.text if res.ok else "").split())
        return answer if answer_ok(answer) else None

    async def _turn(self, utt: Utterance) -> None:
        rec = self._new_turn(utt, "reply")
        entry: dict[str, str] | None = None
        try:
            text = await self._hear(utt, rec)
            if not text:
                rec["skipped"] = "no_text"
                self._close_turn(rec, no_audio=True)
                return
            if self.face.current is not None:  # the face went while the text was coming back
                rec["kind"] = "held"
                rec["question"] = is_question(text)
                self._close_turn(rec, no_audio=True)
                return
            heard = (self.carry + " " + text).strip()
            self.carry = heard
            cam = camera_question(heard)
            rec["camera"] = cam
            content = heard
            note: dict[str, Any] | None = None
            note_age: int | None = None
            if cam:
                age = self.note_age()
                n_before = self.note_n
                if age is None or age > self.cfg.note_fresh_ms:
                    t0 = self.now()
                    await self._take_note("question")
                    rec["fresh_note_ms"] = self.now() - t0
                    # only a note taken for THIS question counts; a failed refresh means no note
                    note = self.note if self.note_n > n_before else None
                else:
                    note = self.note
                note_age = self.note_age() if note is not None else None
                if note is None and self.note is not None:
                    rec["note_stale"] = True
                facts = talk_facts(self.presence(), self.faces, self.video(), f"n{self.note_n}" if note else None, note)
                rec["facts"] = facts
            else:
                age = self.note_age()
                note, note_age = (self.note, age) if age is not None and age <= 10_000 else (None, None)
            offered, why_not = self.compliments.options(
                camera=cam,
                note=note,
                note_age_ms=note_age,
                presence=self.presence(),
                faces=self.faces,
                episode_open=self.face.current is not None,
                other_line=self.other_line_playing(),
            )
            if offered:
                rec["compliment_offer"] = sorted(offered)
            elif self.compliments.enabled and why_not not in ("done", "prompted_done", "offers_used", "off"):
                rec["compliment_skip"] = why_not
            blocks = ([rec["facts"]] if cam else []) + ([option_block(offered)] if offered else [])
            if blocks:
                content = "\n".join(blocks) + f"\nCandidate: {heard}"
            # the history keeps only what he said; the facts and the option go with this message alone
            entry = {"role": "user", "content": heard}
            self.history.append(entry)
            window = self.history[-self.cfg.history_turns * 2 :]
            messages = [*window[:-1], {"role": "user", "content": content}]
            await self._reply(
                messages, turn=rec["turn"], camera=cam, offered=offered, note=note, note_id=f"n{self.note_n}" if note else None
            )
            self.carry = ""
        except asyncio.CancelledError:
            rec["cancelled"] = True
            if rec.get("said"):
                # part of her reply was said: keep the exchange, start afresh
                self.history.append({"role": "assistant", "content": " ".join(rec["said"])})
                self.carry = ""
            else:
                # nothing was said: his words wait in ``carry`` for the next turn, so they leave the history
                self.history = [m for m in self.history if m is not entry]
            self._close_turn(rec, force=True)
            raise

    async def _reply(
        self,
        messages: list[dict[str, Any]],
        *,
        turn: int | None,
        camera: str | None,
        offered: dict[str, str] | None = None,
        note: dict[str, Any] | None = None,
        note_id: str | None = None,
    ) -> None:
        rec = self.turns.get(turn) if turn is not None else {"kind": "opener", "turn": 0}
        assert rec is not None
        t_start = self.now()
        splitter = SentenceSplitter()
        queue: asyncio.Queue[str | None] = asyncio.Queue()
        said: list[str] = []
        replaced: list[str] = []
        rec["said"] = said  # the same list: a cancelled turn knows what was already queued

        def check(sentence: str) -> str:
            """The sentence as she may say it now, or "" (each reason goes to ``replaced``)."""
            if self.face.current is not None:  # the face went away: nothing more of this reply
                replaced.append("face_missing")
                return ""
            final, reason = check_reply(sentence, self.presence())  # the presence NOW, not at the turn's start
            if reason:
                replaced.append(reason)
            final, cut = strip_clauses(final, lambda c: bool(reply_forbidden(c)))
            if cut:
                replaced.append("forbidden:" + ",".join(reply_forbidden(sentence)))
            if final and camera and accuses(final):
                replaced.append("accusation")
                final = ""
            if final:
                final, subject, why = self.compliments.judge(
                    final,
                    offered=offered or {},
                    note=note,
                    unprompted=not camera,
                    presence=self.presence(),
                    episode_open=self.face.current is not None,
                    taken="compliment" in rec,
                )
                replaced.extend(f"compliment:{w}" for w in why)
                if subject is not None and final:
                    rec["compliment"] = self.compliments.record(subject, not camera, self.now(), note_id)
            return final

        async def say(final: str) -> None:
            said.append(final)
            tts = await self._synth(final)
            if not tts.ok:
                rec["tts_error"] = tts.error
                return
            rec.setdefault("tts_first_ms", tts.first_audio_ms)
            self.player.enqueue(self._segment(final, "reply", True, tts, {"turn": turn} if turn is not None else {}))

        def on_delta(delta: str) -> None:
            if rec.get("first_token_t") is None:
                rec["first_token_t"] = self.now()
                if rec.get("speech_end_ms") is not None:
                    rec["end_to_first_token_ms"] = rec["first_token_t"] - rec["speech_end_ms"]
            for s in splitter.feed(delta):
                queue.put_nowait(s)

        async def speaker() -> None:
            while (sentence := await queue.get()) is not None:
                final = check(sentence)
                if final and final not in said:
                    await say(final)

        consumer = asyncio.ensure_future(speaker())
        try:
            res = await self.llm.stream(
                [{"role": "system", "content": PERSONA}, *messages], on_delta, max_tokens=160, timeout_s=self.cfg.reply_timeout_s
            )
            for s in splitter.flush():
                queue.put_nowait(s)
            rec["llm_ms"] = res.total_ms
            rec["first_token_ms"] = res.first_token_ms
            if not res.ok:
                rec["llm_error"] = res.error
            queue.put_nowait(None)
            await consumer
            if not said and self.face.current is None:
                # never silence: a camera answer the checks emptied (or a failed call) gets the true
                # line for the presence now; an ordinary turn gets a neutral prompt to go on
                fallback = (
                    offline_answer(self.presence())
                    if camera
                    else (REPLY_FALLBACK if not res.ok else (REPLY_CONTINUE if replaced else None))
                )
                if fallback:
                    rec["fallback"] = True
                    await say(fallback)
        except asyncio.CancelledError:
            consumer.cancel()
            rec["replaced"] = replaced
            raise
        rec["replaced"] = replaced
        rec["reply_ms"] = self.now() - t_start
        spoken = " ".join(said)
        if spoken:
            self.history.append({"role": "assistant", "content": spoken})
            q = last_question(spoken)
            if q:
                self.last_question = q
        if turn is None:
            self._write({k: v for k, v in rec.items() if k != "first_token_t"})
        else:
            rec["done"] = True
            self._maybe_close_turn(turn, no_audio=not said)

    def _maybe_close_turn(self, turn: int, force: bool = False, no_audio: bool = False) -> None:
        rec = self.turns.get(turn)
        if rec is None:
            return
        if force or (rec.get("done") and (rec.get("first_audio_t") is not None or no_audio)):
            self._close_turn(rec)

    def _close_turn(self, rec: dict[str, Any], no_audio: bool = False, force: bool = False) -> None:
        if rec.get("written"):
            return
        rec["written"] = True
        self.turns.pop(rec["turn"], None)
        self._write({k: v for k, v in rec.items() if k not in ("written", "first_token_t", "first_audio_t", "done")})

    # ── the end ─────────────────────────────────────────────────────────────

    async def stop(self) -> None:
        self.stopped = True
        for task in list(self.tasks):
            task.cancel()
        await asyncio.gather(*list(self.tasks), return_exceptions=True)
        for rec in list(self.turns.values()):
            self._close_turn(rec)
        for ep in self.face.episodes:
            self._write({"kind": "episode", **ep.as_dict()})
        self._write({"kind": "end", "marks": self.marks})

    def status(self) -> dict[str, Any]:
        ep = self.face.current
        t = self.now()
        return {
            "missing": ep is not None and ep.state == "absent",
            "missing_s": (t - ep.left_ms) / 1000 if ep is not None else 0.0,
            "faces": self.faces,
            "video": self.video(),
            "note": scene.note_line(self.note) if self.note else "",
            "heard": self.last_heard,
            "said": self.last_said,
            "episodes": len(self.face.episodes),
        }


# ── the summary ─────────────────────────────────────────────────────────────


def summarise(records: list[dict[str, Any]], episodes: list[dict[str, Any]], marks: dict[str, int], info: dict[str, str]) -> str:
    replies = [r for r in records if r.get("kind") == "reply" and r.get("heard")]
    plain = [r for r in replies if not r.get("camera")]
    camera = [r for r in replies if r.get("camera")]
    held = [r for r in records if r.get("kind") == "held"]
    lines = [r for r in records if r.get("kind") == "face_line"]
    real = [e for e in episodes if not e.get("false_mark")]  # the ones he marked false (f) are left out
    given = [r["compliment"] for r in records if isinstance(r.get("compliment"), dict)]
    removed = sum(1 for r in records for x in (r.get("replaced") or []) if str(x).startswith("compliment:"))

    def med(key: str, rows: list[dict[str, Any]]) -> str:
        vals = [float(r[key]) for r in rows if isinstance(r.get(key), int | float)]
        m = median(vals)
        return "n/a" if m is None else f"{m / 1000:.2f} s (n={len(vals)})"

    kinds: dict[str, int] = {}
    sources: dict[str, int] = {}
    for r in lines:
        kinds[r["line_kind"]] = kinds.get(r["line_kind"], 0) + 1
        sources[r["source"]] = sources.get(r["source"], 0) + 1
    rows = [
        ("Turns answered", str(len(replies))),
        ("Camera questions", str(sum(1 for r in replies if r.get("camera")))),
        ("Fresh notes taken for a camera question", str(sum(1 for r in replies if "fresh_note_ms" in r))),
        ("Added delay of a fresh note, median", med("fresh_note_ms", replies)),
        ("End of his speech -> text ready, median", med("end_to_text_ms", replies)),
        ("End of his speech -> her first token, ordinary turns, median", med("end_to_first_token_ms", plain)),
        ("End of his speech -> her first audio, ordinary turns, median", med("end_to_first_audio_ms", plain)),
        ("End of his speech -> her first audio, camera turns (incl. a fresh note), median", med("end_to_first_audio_ms", camera)),
        ("Speech-to-text call alone, median", med("stt_ms", replies)),
        ("Replies with a sentence replaced or dropped by the check", str(sum(1 for r in replies if r.get("replaced")))),
        (
            "Compliments: unprompted / on a camera question (removed by the check)",
            f"{sum(1 for g in given if g.get('unprompted'))} / {sum(1 for g in given if not g.get('unprompted'))} ({removed})",
        ),
        ("Compliment subjects", ", ".join(str(g.get("subject")) for g in given) or "-"),
        ("Face-missing episodes (marked false)", f"{len(episodes)} ({len(episodes) - len(real)})"),
        ("Face left -> her voice, median (episodes not marked false)", med("leave_to_voice_ms", real)),
        ("Face back -> her acknowledgement, median (episodes not marked false)", med("back_to_ack_ms", real)),
        ("Face lines (by kind)", ", ".join(f"{k} {v}" for k, v in sorted(kinds.items())) or "0"),
        ("Face lines generated / fixed", f"{sources.get('generated', 0)} / {sources.get('fixed', 0)}"),
        (
            "Said over him / cut her own reply",
            f"{sum(1 for r in lines if r.get('over_candidate'))} / {sum(1 for r in lines if r.get('cut_lexy'))}",
        ),
        ("His speech while the face was away (held) / answered questions", f"{len(held)} / {sum(1 for r in held if r.get('said'))}"),
        ("False triggers marked (f) / misses marked (m)", f"{marks.get('false', 0)} / {marks.get('miss', 0)}"),
    ]
    out = ["# Lexy lab: talk", ""]
    out += [f"- {k}: {v}" for k, v in info.items()]
    out += ["", "| Measure | Value |", "|---|---|"] + [f"| {k} | {v} |" for k, v in rows]
    out += [
        "",
        "End of speech is the last voiced microphone frame, stamped when it was captured; the 0.7 s silence wait before the"
        " turn is decided is inside every 'end of his speech' number. Her audio is stamped when it is heard (the output"
        " latency the audio driver reports is added; a driver that reports none adds nothing). 'Face left' is the first"
        " face-less sample the rule counted.",
    ]
    return "\n".join(out) + "\n"


# ── fakes: the virtual-time run (tests and --dry-run) ───────────────────────


class FakeClock:
    def __init__(self) -> None:
        self.t = 0

    def __call__(self) -> int:
        return self.t


class VirtualPlayer:
    """Speakers on the virtual clock: a segment plays for its duration."""

    def __init__(self, clock: FakeClock) -> None:
        self.clock = clock
        self.on_event: Callable[[str, Segment, int], None] = lambda *_: None
        self.queue: deque[Segment] = deque()
        self.playing: Segment | None = None
        self.started = 0
        self.played: list[tuple[int, str, str]] = []  # (start ms, kind, text)

    @property
    def busy(self) -> bool:
        return self.playing is not None or bool(self.queue)

    @property
    def current(self) -> Segment | None:
        return self.playing or (self.queue[0] if self.queue else None)

    def enqueue(self, seg: Segment) -> None:
        self.queue.append(seg)

    def stop(self) -> list[Segment]:
        cut = ([self.playing] if self.playing else []) + list(self.queue)
        self.playing = None
        self.queue.clear()
        for seg in cut:
            self.on_event("cut", seg, self.clock.t)
        return cut

    def drop_queued(self) -> list[Segment]:
        dropped = [s for s in self.queue if s.interruptible]
        self.queue = deque(s for s in self.queue if not s.interruptible)
        for seg in dropped:
            self.on_event("cut", seg, self.clock.t)
        return dropped

    def advance(self) -> None:
        t = self.clock.t
        while True:
            if self.playing is not None and t - self.started >= self.playing.duration_ms:
                seg, self.playing = self.playing, None
                self.on_event("done", seg, self.started + seg.duration_ms)
            if self.playing is None and self.queue:
                self.playing = self.queue.popleft()
                self.started = t
                self.played.append((t, self.playing.kind, self.playing.text))
                self.on_event("start", self.playing, t)
                continue
            return


class FakeStt:
    """Text by the utterance's start time from a script of (start ms, end ms, text)."""

    name = "fake"
    provider_line = "fake speech to text"

    def __init__(self, script: list[tuple[int, int, str]]) -> None:
        self.script = script
        self.calls = 0

    async def transcribe(self, utt: Utterance) -> SttResult:
        self.calls += 1
        best = min(self.script, key=lambda s: abs(s[0] - utt.start_ms), default=None)
        return SttResult(True, best[2] if best else "", 300)


class FakeTts:
    """Silent audio, 60 ms a word (at least 0.5 s), at 16 kHz."""

    name = "fake"
    provider_line = "fake text to speech"

    def __init__(self) -> None:
        self.calls: list[str] = []

    async def synth(self, text: str) -> TtsResult:
        self.calls.append(text)
        n = int(16_000 * max(0.5, 0.06 * len(text.split())))
        return TtsResult(True, np.zeros(n, dtype=np.int16), 16_000, 120, 200)


class FakeLlm:
    """Her streamed model: camera turns answered from the facts, everything else small talk."""

    def __init__(self) -> None:
        self.calls: list[list[dict[str, Any]]] = []

    async def stream(
        self, messages: list[dict[str, Any]], on_delta: Callable[[str], None], *, max_tokens: int = 160, timeout_s: float = 10.0
    ) -> Any:
        from .talk_llm import StreamResult

        self.calls.append(messages)
        system = messages[0]["content"]
        last = messages[-1]["content"]
        if system == ANSWER_PROMPT:
            text = "Good question, we'll get to that soon. Could you please move back into view first?"
        elif "(The call has just connected" in last:
            text = "Hi, I'm Lexy, thanks for joining. How are you doing today?"
        elif "[camera check:" in last:
            if "face=present" in last:
                text = (
                    "Yes, I can see you on camera. Nice glasses, by the way!" if "glasses=yes" in last else "Yes, I can see you on camera."
                )
            elif "face=absent" in last:
                text = "I can't see you right now. Could you move back into view?"
            else:
                text = "I can't check the camera right now, but I can hear you fine."
        elif "[compliment option:" in last:
            first = last.split("[compliment option:", 1)[1].split(":", 1)[1].split(";")[0].split("]")[0]
            subject, phrase = (x.strip() for x in first.split("=", 1))
            nice = "you look sharp" if subject == "overall_look" else "I like " + phrase.replace("their ", "your ").replace("them", "you")
            text = f"That sounds great, and {nice}. What did you enjoy most about it?"
        else:
            text = "That sounds great. What did you enjoy most about it?"
        for i, word in enumerate(text.split(" ")):
            on_delta(word if i == 0 else " " + word)
            await asyncio.sleep(0)
        return StreamResult(True, text, 150, 400)


def fake_noter(script: Callable[[], dict[str, Any]] | None = None) -> Callable[[], Awaitable[tuple[dict[str, Any] | None, str]]]:
    async def take() -> tuple[dict[str, Any] | None, str]:
        note = {
            "faces": "1",
            "main_face_visible": "yes",
            "glasses": "yes",
            "facial_hair": "unsure",
            "top_colour": "blue",
            "top_type": "collared_shirt",
            "background_kind": "room",
            "objects": [],
            "lighting": "good",
            "other_people": "no",
            "smiling": "yes",
            "hair": "short",
            "accessories": ["watch"],
            "overall_look": "smart_casual",
            "confidence": "high",
        }
        if script is not None:
            note.update(script())
        return note, "ok"

    return take


def speech_frame(on: bool) -> np.ndarray:
    if not on:
        return np.zeros(512, dtype=np.float32)
    return (0.2 * np.sin(np.linspace(0, 64 * np.pi, 512))).astype(np.float32)


async def run_virtual(
    session: TalkSession,
    clock: FakeClock,
    player: VirtualPlayer,
    *,
    until_ms: int,
    speech: list[tuple[int, int, str]],
    faces_at: Callable[[int], int],
    sample_ms: int = 200,
) -> None:
    """Drive a session on the virtual clock: a microphone frame every 32 ms, a face sample every
    ``sample_ms``, a tick and the speakers every frame."""
    from r1_watch.observations import Face

    def face(i: int) -> Face:
        return Face(cx=0.5 - 0.25 * i, cy=0.45, w=0.25, h=0.35, conf=0.95, height_px=120.0)

    player.on_event = session.on_player_event
    await session.start()
    await session.drain()
    t = 0
    while t < until_ms:
        clock.t = t
        player.advance()
        talking = any(s <= t < e for s, e, _ in speech)
        session.feed_audio(speech_frame(talking), t)
        if t % sample_ms < FRAME_MS:
            session.feed_faces(t, [face(i) for i in range(faces_at(t))])
        session.tick(t)
        await session.drain()
        t += FRAME_MS
    clock.t = until_ms
    await session.stop()


def virtual_session(
    speech: list[tuple[int, int, str]],
    *,
    headphones: bool = False,
    log: JsonlWriter | None = None,
    say: Callable[[str], None] = lambda _s: None,
    note_script: Callable[[], dict[str, Any]] | None = None,
    pool: LinePool | None = None,
    compliments: bool = True,
    noter: Callable[[], Awaitable[tuple[dict[str, Any] | None, str]]] | None = None,
    llm: Any = None,
) -> tuple[TalkSession, FakeClock, VirtualPlayer, dict[str, Any]]:
    from r1_watch.vad import EnergyVad

    clock = FakeClock()
    player = VirtualPlayer(clock)
    pool = pool or LinePool()
    fakes = {"stt": FakeStt(speech), "tts": FakeTts(), "llm": llm or FakeLlm()}
    vad = EnergyVad()
    session = TalkSession(
        TalkConfig(headphones=headphones, compliments=compliments),
        clock=clock,
        endpointer=Endpointer(vad.new_stream),
        stt=fakes["stt"],
        tts=fakes["tts"],
        llm=fakes["llm"],
        noter=noter or fake_noter(note_script),
        player=player,
        face=FaceTalk(TalkFaceConfig(), pool),
        pool=pool,
        log=log,
        say=say,
    )
    return session, clock, player, fakes


def ms_or_none(v: Any) -> int | None:
    return int(v) if isinstance(v, int | float) else None


def info_lines(args: Any, stt: str, tts: str) -> dict[str, str]:
    return {
        "Speech to text": stt,
        "Her voice": tts,
        "Headphones": "yes" if getattr(args, "headphones", False) else "no",
        "Face check": f"absent_s {args.absent_s}, fps {args.fps}, coverage {args.coverage}, ratio {args.ratio}, repeat {args.repeat_s} s",
        "Camera picture": f"meet-like 640x360 {args.meet_kbps} kbps" if getattr(args, "meet_like", True) else "raw camera picture",
        "Media saved": "yes" if getattr(args, "save_media", False) else "no",
        "Compliments": "off (--no-compliments)" if getattr(args, "no_compliments", False) else "on",
    }


def write_outputs(out: Path, session: TalkSession, info: dict[str, str]) -> str:
    episodes = [e.as_dict() for e in session.face.episodes]
    md = summarise(session.records, episodes, session.marks, info)
    (out / "summary.md").write_text(md, encoding="utf-8")
    return md


def now_ms_since(t0: float) -> Callable[[], int]:
    return lambda: int((time.monotonic() - t0) * 1000)
