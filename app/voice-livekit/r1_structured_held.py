"""Structured Lexy bots: an answer given around a proctoring remark (owner call 2026-12-28).

A media, face, identity or integrity hold keeps every word said during it from the conductor.  That is
right for a reply to her remark ("yes, it's me") and wrong for an answer, so in a structured topic the
words are kept here and READ once, when the hold is over, by the judge with her remark beside them:

* read as an answer: it counts, and the interview goes straight on (no thanks, no "carry on", no
  second ask);
* not read as an answer: the hold ends as it always did, with the open question asked once.

Which words may count is decided by state alone, never by a word list:

===============================================  =====================================
words                                            rule
===============================================  =====================================
begun before the audio of her remark             count (also when the text comes after it)
after a remark about the picture or the call     count when the judge reads an answer
after an identity remark, its state still bad    excluded, the question is asked again
after an identity remark, its state good again   count when the judge reads an answer
===============================================  =====================================

The exclusion records (``candidate_held`` rows, the reply list of an integrity report) cannot be taken
back once sent, so they wait for the reading (at most the judge's timeout).  A stop, an exit or a
departure sends them unchanged.  ``HeldAnswers`` is mixed into ``R1StructuredInterview`` in front of
``R1Interview``; the role-play never sees it.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

import r1_session as _base
from observability import StructuredLogger
from r1_face_episode import CARRY_ON_LINE, FACE_AGAIN_MARKER, FACE_MARKER, IDENT_MARKER, _iso_ms
from r1_face_presence import ENDING_KINDS
from r1_identity_presence import KINDS, LINE_ACK
from r1_latency import endpoint_max_delay_sec
from r1_meet_integrity import ATTRIBUTE_PREFIX, LINES, ROUTINE_CHECK_RULES, SPOKEN, THANKS_LINE, marker_for, parse_value
from r1_phases import R1Phase
from r1_structured_conductor import JUDGE_TIMEOUT_SECONDS, CallRequest
from r1_tts import INTERVIEWER

_log = StructuredLogger("r1")

TOPIC_PHASES = frozenset({R1Phase.INTRO, R1Phase.QUALIFY, R1Phase.CORE, R1Phase.WRAPUP})
# Words said while the held ones were being read are read with them: at most this many readings.
READINGS_MAX = 3
# Speech that starts again within this has the same words still on their way (a transcript is about a
# second behind a pause); later, with none come, what was heard before was a noise.
SAME_SPEECH_SECONDS = 1.5
_IDENTITY = "identity"
_RULE_OF_MARKER = {marker_for(rule): rule for rule in LINES}
_NOT_REMARKS = frozenset({
    IDENT_MARKER + LINE_ACK.upper(), "L-MEDIA-RESUME", "L-MEDIA-REPEAT", "L-MEDIA-END",
    *(FACE_MARKER + kind.upper() for kind in ENDING_KINDS), FACE_MARKER + "END",
})


def is_remark(marker: str) -> bool:
    """A line that interrupts the interview about the call itself (not its thanks or its resume line)."""
    return marker in _RULE_OF_MARKER or (
        marker.startswith((IDENT_MARKER, FACE_MARKER, "L-MEDIA-")) and marker not in _NOT_REMARKS
    )


@dataclass
class HeldWords:
    """One candidate row (or committed turn) a hold kept from an answer."""

    index: int | None
    text: str
    before: bool  # begun before her remark's audio
    excluded: bool  # said to an identity remark whose state was still bad
    mark: int | None  # what had been heard when they began (``Conductor.heard_topic``)
    live: bool  # held outside the pause phase: noted on the topic, as before


class HeldAnswers:
    """See the module text.  Uses the session's own members; every hook falls back to ``super()``."""

    def _held_init(self) -> None:
        self._held_words: list[HeldWords] = []
        self._held_records: list[tuple[dict[str, Any], Any]] = []
        self._held_reports: list[tuple[Any, str, Any]] = []
        self._held_restate_owed = False
        self._held_closed = False
        self._held_edge = False  # the row that ends as an integrity remark begins is held too
        self._held_lock = asyncio.Lock()  # one decision at a time: the turn hook's or the held reading
        self._held_task: tuple[str, asyncio.Future[Any]] | None = None
        self._held_answered: set[int] = set()  # rows already counted: a late commit decides nothing
        self._held_remark_handles: dict[str, tuple[str, str]] = {}
        self._held_quiet_at = 0.0  # when the candidate last stopped speaking
        self._held_no_text = False  # neither text nor commit has come for the speech last heard
        self._held_new_remarks()

    def _held_new_remarks(self) -> None:
        self._held_remark = ""
        self._held_remarked = False
        self._held_carry = False  # the speech in progress began before the remark
        self._held_checks: set[str] = set()  # the identity remarks said (``identity`` or a rule)

    # ------------------------------------------------------------------ where we are

    def _held_topic_phase(self) -> bool:
        machine = self.machine  # type: ignore[attr-defined]
        phase = machine._resume_phase if machine.phase is R1Phase.PAUSED_MEDIA else machine.phase
        conductor = self._conductor  # type: ignore[attr-defined]
        return conductor is not None and phase in TOPIC_PHASES and not self._held_closed

    def _held_holding(self) -> bool:
        return bool(self._held_edge or getattr(self, "_media_holding", False)) or any(
            getattr(getattr(self, name, None), "holding", False) for name in ("_face", "_ident", "_integrity")
        )

    def _held_waiting(self) -> bool:
        return bool(self._held_words or self._held_records or self._held_reports)

    def _held_ready(self) -> bool:
        """Held words no hold's own ending read (it ended early): the driver reads them."""
        return (
            self._held_waiting() and not self._held_holding() and self._held_topic_phase()
            and not self._held_stopped()  # the exit or the departure sends them
        )

    # ------------------------------------------------------------------ her remark

    def _start_text(self, text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
        handle = super()._start_text(  # type: ignore[misc]
            text, interruptible=interruptible, marker=marker, voice=voice
        )
        handle_id = getattr(handle, "id", None)
        if handle_id is not None and is_remark(marker) and self._held_topic_phase():
            self._held_remark_handles[str(handle_id)] = (text, marker)
        return handle

    def _claim_current_speech_slot(self, started_at: float | None = None) -> None:
        # Before the base closes the open row for this line: that row began before it.
        speech = getattr(self.session, "current_speech", None)  # type: ignore[attr-defined]
        handle_id = str(getattr(speech, "id", "") or "")
        row = self._open_row  # type: ignore[attr-defined]
        speaking = self._user_state == "speaking" or bool(row is not None and row.parts)  # type: ignore[attr-defined]
        self._held_remark_begins(handle_id, carry=speaking or self._held_text_due())
        super()._claim_current_speech_slot(started_at)  # type: ignore[misc]

    def _claim_slot(self, slot: Any, started_at: float | None = None) -> None:
        # A line whose audio start was never reported: nobody can be shown to have begun before it.
        self._held_remark_begins(str(getattr(getattr(slot, "handle", None), "id", "") or ""), carry=False)
        super()._claim_slot(slot, started_at)  # type: ignore[misc]

    def _held_remark_begins(self, handle_id: str, *, carry: bool) -> None:
        said = self._held_remark_handles.pop(handle_id, None)
        if said is None:
            return
        self._held_remark, marker = said
        if marker.startswith(IDENT_MARKER):
            self._held_checks.add(_IDENTITY)
        elif _RULE_OF_MARKER.get(marker) in ROUTINE_CHECK_RULES:
            self._held_checks.add(_RULE_OF_MARKER[marker])
        if not self._held_remarked:
            self._held_remarked, self._held_carry = True, carry

    def _on_user_state_changed(self, event: Any) -> None:
        was_speaking = self._user_state == "speaking"  # type: ignore[has-type]
        super()._on_user_state_changed(event)  # type: ignore[misc]
        speaking = self._user_state == "speaking"
        if was_speaking and not speaking:
            self._held_quiet_at = self._clock()  # type: ignore[attr-defined]
        elif speaking and not was_speaking:
            row = self._open_row  # type: ignore[attr-defined]
            if self._held_carry and not (row is not None and row.parts) \
                    and self._clock() - self._held_quiet_at > SAME_SPEECH_SECONDS:  # type: ignore[attr-defined]
                self._held_carry = False  # a new speech, begun after the remark
            self._held_no_text = True

    def _on_user_input_transcribed(self, event: Any) -> None:
        if getattr(event, "is_final", False) and str(getattr(event, "transcript", "") or "").strip():
            self._held_no_text = False
        super()._on_user_input_transcribed(event)  # type: ignore[misc]

    def _open_turn(self, text: str) -> Any:
        self._held_no_text = False
        return super()._open_turn(text)  # type: ignore[misc]

    def _held_text_due(self) -> bool:
        """The candidate has just stopped and what they said has not arrived: no text, no commit.  At
        most the endpointing maximum and a second (after that it was a noise)."""
        return (
            self._held_no_text and self._user_state != "speaking"
            and self._clock() - self._held_quiet_at < endpoint_max_delay_sec() + 1.0  # type: ignore[attr-defined]
        )

    def _integrity_turn_in_progress(self, now: float) -> bool:
        return super()._integrity_turn_in_progress(now) or self._held_text_due()  # type: ignore[misc]

    def _held_state_bad(self) -> bool:
        """An identity remark was said and what it was about is still wrong now."""
        ident = getattr(self, "_ident", None)
        engine = getattr(ident, "ident", None)
        if engine is not None and (_IDENTITY in self._held_checks or ident.holding):
            now = self._clock()  # type: ignore[attr-defined]
            if any(engine.effective(kind, now) == "bad" for kind in KINDS):
                return True
        tracker = getattr(self, "_integrity", None)
        for rule in self._held_checks - {_IDENTITY}:
            value = parse_value(getattr(tracker, "_last_raw", {}).get(ATTRIBUTE_PREFIX + rule))
            if value is None or value.kind != "clear":
                return True
        return False

    # ------------------------------------------------------------------ the words

    def _held_keep(self, index: Any, text: str, mark: int | None, *, live: bool, committed: bool) -> HeldWords | None:
        text = str(text or "").strip()
        if not text:
            return None
        index = index if isinstance(index, int) else None
        kept = next((words for words in self._held_words if index is not None and words.index == index), None)
        if kept is not None:
            # The row was closed first (a line began) and its commit came after: one entry.
            if len(text) > len(kept.text):
                kept.text = text
            kept.live = kept.live or live
        else:
            ident = getattr(self, "_ident", None)
            silent = not self._held_remarked and getattr(ident, "holding", False) and ident.hold_kind == "face"
            before = not silent and (not self._held_remarked or self._held_carry)
            kept = HeldWords(index, text, before, not before and self._held_state_bad(), mark, live)
            self._held_words.append(kept)
        self._held_carry = (
            self._held_carry and not committed and self._user_state == "speaking"  # type: ignore[attr-defined]
        )
        self._held_start_reading()
        return kept

    def _held_note_turn(self, turn: Any, mark: int | None) -> None:
        """A committed turn a hold hook kept."""
        if not self._held_topic_phase():
            return
        row = getattr(turn, "row", None)
        text = " ".join(row.parts) if row is not None and row.parts else str(turn.text or "")
        live = self.machine.phase in TOPIC_PHASES  # type: ignore[attr-defined]
        if self._held_keep(turn.index, text, mark, live=live, committed=True) is None and live:
            self._conductor.on_held_turn(turn.index)  # type: ignore[attr-defined]

    def _held_take_row(self) -> bool:
        """A row closed in a hold without a commit (the SDK drops a turn ended under one of her
        lines): kept like a committed one.  False: not in a hold."""
        row = self._open_row  # type: ignore[attr-defined]
        if row is None or not row.parts or row.held_only or not self._held_holding() or not self._held_topic_phase():
            return False
        mark = self._st_heard_mark  # type: ignore[attr-defined]
        kept = self._held_keep(row.index, " ".join(row.parts), mark, live=False, committed=False)
        ident = getattr(self, "_ident", None)
        if kept is not None and kept.excluded and getattr(ident, "holding", False):
            episode = ident.hold_episode_id or ident.last_episode_id
            recorded = any(held.get("transcript_turn_index") == row.index for held, _rt in self._held_records)
            if episode is not None and not recorded:
                # Excluded like a committed turn, or the scorer would read it as an answer.
                self._held_records.append(({
                    "episode_id": episode, "flag_id": None, "transcript_turn_index": row.index,
                    "spoken_at": _iso_ms(self._face_wall()), "speaker": "candidate",  # type: ignore[attr-defined]
                    "kind": "candidate_held",
                }, ident))
        return True

    # ------------------------------------------------------------------ the records wait

    def _face_record(self, row: dict[str, Any], rt: Any = None) -> None:
        if row.get("kind") == "candidate_held" and self._held_holding() and self._held_topic_phase():
            self._held_records.append((row, rt))
            return
        super()._face_record(row, rt)  # type: ignore[misc]

    def _integrity_report(self, ask: Any, outcome: str, active: Any = None) -> None:
        if outcome == SPOKEN and active is not None and self._held_topic_phase():
            self._held_reports.append((ask, outcome, active))
            return
        super()._integrity_report(ask, outcome, active)  # type: ignore[misc]

    def _held_send(self, counted: set[int]) -> None:
        """Send the waiting records without the rows that counted, and start afresh."""
        records, self._held_records = self._held_records, []
        reports, self._held_reports = self._held_reports, []
        words, self._held_words = self._held_words, []
        task, self._held_task = self._held_task, None
        if task is not None and not task[1].done():
            task[1].cancel()
        self._held_restate_owed = False
        self._held_new_remarks()
        for row, rt in records:
            if row.get("transcript_turn_index") not in counted:
                super()._face_record(row, rt)  # type: ignore[misc]
        for ask, outcome, active in reports:
            active.replies = [reply for reply in active.replies if reply[0] not in counted]
            active.heard_rows -= counted
            super()._integrity_report(ask, outcome, active)  # type: ignore[misc]
        for kept in words:
            if kept.live and kept.index not in counted:
                self._conductor.on_held_turn(kept.index)  # type: ignore[attr-defined]

    def _held_flush(self, *, closing: bool = False) -> None:
        """A stop, an exit or a departure: nothing more is read, the records go out as they are.
        ``closing``: the exit waits for them (it waits only for the turn writes)."""
        if not self._held_waiting():
            self._held_new_remarks()
            self._held_closed = self._held_closed or closing
            return
        posts = [getattr(self, "_integrity_posts", set())]
        posts.extend(rt.posts for rt in (self._face, self._ident) if rt is not None)  # type: ignore[attr-defined]
        already = {id(task) for group in posts for task in group}
        self._held_send(set())
        self._held_closed = self._held_closed or closing
        if closing:
            for task in [task for group in posts for task in group if id(task) not in already]:
                self._turn_writes.add(task)  # type: ignore[attr-defined]
                task.add_done_callback(self._turn_writes.discard)  # type: ignore[attr-defined]

    # ------------------------------------------------------------------ the reading

    def _held_of_topic(self) -> list[HeldWords]:
        """The words that may answer the open question."""
        conductor = self._conductor  # type: ignore[attr-defined]
        topic = conductor.position()[0]
        return [words for words in self._held_words if not words.excluded and self._held_topic(words) == topic]

    def _held_topic(self, words: HeldWords) -> str | None:
        """The topic they were said on: an earlier one when the open question was not yet heard."""
        conductor = self._conductor  # type: ignore[attr-defined]
        heard = None if words.mark is None else conductor.heard_topic(words.mark)
        return heard if heard is not None else conductor.position()[0]

    def _held_request(self) -> CallRequest | None:
        text = " ".join(words.text for words in self._held_of_topic())
        return self._conductor.held_call(text, self._held_remark) if text else None  # type: ignore[attr-defined]

    def _held_start_reading(self) -> asyncio.Future[Any] | None:
        """The judge on the words held so far, started at once so it is usually done when the hold ends."""
        try:
            request = self._held_request()
        except Exception as exc:  # noqa: BLE001 - a failed reading never breaks the turn hook
            _log.warn("unknown_event", error_type="r1_structured_held_failed",
                      error_category=_base._error_type_of(exc))
            return None
        if request is None:
            return None
        if self._held_task is not None:
            if self._held_task[0] == request.key:
                return self._held_task[1]
            self._held_task[1].cancel()
        task = self._spawn(self._st_model(request.kind, request.messages))  # type: ignore[attr-defined]
        self._held_task = (request.key, task)
        return task

    async def _held_settle(self) -> bool:
        """The hold is over: read what it kept, count it or not, send the records.  True when it was the
        answer (the conductor's next move is staged)."""
        async with self._held_lock:
            counted: set[int] = set()
            answered = False
            if self._held_words and not self._held_stopped():
                try:
                    answered = await self._held_read(counted)
                except Exception as exc:  # noqa: BLE001 - never the end of the interview: read as no answer
                    _log.warn("unknown_event", error_type="r1_structured_held_failed",
                              error_category=_base._error_type_of(exc))
            if not self._held_stopped():  # else the exit or the departure sends them
                self._held_send(counted)
        return answered

    def _held_stopped(self) -> bool:
        gone = self._candidate_departed or not self._candidate_present  # type: ignore[attr-defined]
        return gone or self._stop_outcome() is not None  # type: ignore[attr-defined]

    async def _held_read(self, counted: set[int]) -> bool:
        conductor = self._conductor  # type: ignore[attr-defined]
        raw: Any = None
        for _ in range(READINGS_MAX):
            task = self._held_start_reading()
            if task is None:
                break
            before, seen = conductor.position(), len(self._held_words)
            raw = await self._held_result(task)
            if self._held_stopped() or conductor.finished or conductor.position() != before:
                return False
            replaced = self._held_task is not None and self._held_task[1] is not task
            if len(self._held_words) == seen and not replaced:
                break  # else more words came: a new entry, or a commit that made one longer
        words = self._held_of_topic()
        for kept in self._held_words:
            if kept.before and kept.index is not None:
                counted.add(kept.index)  # begun before her remark: never excluded
            if kept.before and kept not in words:
                conductor.late_turn(kept.text, kept.index, self._held_topic(kept))
        answered = conductor.held_answer([(kept.text, kept.index, kept.before) for kept in words], raw)
        if answered:
            counted.update(kept.index for kept in words if kept.index is not None)
            self._held_answered.update(kept.index for kept in words if kept.index is not None)
            self._st_cancel_spec()  # type: ignore[attr-defined]
            self._st_commit_at = asyncio.get_running_loop().time()
            self._st_cut_version = None
        if self._open_row is None and self._user_state != "speaking":  # type: ignore[attr-defined]
            self._st_heard_mark = None  # those words are dealt with: the next turn has its own mark
        self._restart_silence_window()  # type: ignore[attr-defined]
        _log.info(
            "unknown_event", error_type="r1_structured_held_words",
            error_category="answer" if answered else "late" if raw is None and words else "no_answer",
            option_count=len(self._held_words),
        )
        return answered

    async def _held_result(self, task: asyncio.Future[Any]) -> Any:
        try:
            return await asyncio.wait_for(asyncio.shield(task), JUDGE_TIMEOUT_SECONDS)
        except asyncio.CancelledError:
            if task.cancelled() and not asyncio.current_task().cancelling():  # type: ignore[union-attr]
                return None  # replaced by a reading of more words
            raise
        except Exception as exc:  # noqa: BLE001 - late or failed: the words are not read as an answer
            _log.warn("unknown_event", error_type="r1_structured_judge_failed",
                      error_category=_base._error_type_of(exc), schema="held")
            return None

    # ------------------------------------------------------------------ how each hold ends

    def _held_ask_again(self) -> None:
        """No answer in the held words: the one question after a hold, unless a turn is under way."""
        if not self._st_deciding:  # type: ignore[attr-defined]
            self._conductor.restate_after_hold()  # type: ignore[attr-defined]

    def _held_question_replayed(self) -> None:
        """A face or identity hold is saying her cut lines again: the question is settled now, before
        they are heard, and the held words are read after them (``_held_ready``)."""
        if self._held_restate_owed:
            self._held_restate_owed = False
            self._held_ask_again()
        if not self._held_waiting():
            self._held_new_remarks()  # no reading comes that would end this hold's remark

    async def _held_finish(self) -> bool:
        """The reading at a hold's own ending, before it says anything.  True: say nothing more."""
        if not self._held_waiting():
            self._held_new_remarks()
            return False
        owed = self._held_restate_owed
        if await self._held_settle():
            return True
        if owed and not self._held_stopped():
            self._held_ask_again()
        return False

    async def _media_before_resume(self) -> bool:
        return await self._held_finish() or self._stop_outcome() is not None  # type: ignore[attr-defined]

    async def _integrity_intervene(self, ask: Any) -> str | None:
        """Words the SDK never committed that end as the remark begins are held with it."""
        self._held_edge = True
        try:
            self._flush_candidate_row()  # type: ignore[attr-defined]
        finally:
            self._held_edge = False
        return await super()._integrity_intervene(ask)  # type: ignore[misc]

    async def _integrity_resume(self, active: Any, phase: R1Phase) -> None:
        """The remark's window is over.  An answer in it: nothing is said, the interview goes on.
        Otherwise "Thank you." to a reply, then the open question once (the shared code asks nothing
        in a structured topic), or "carry on" to a candidate the remark cut into."""
        if self._conductor is None or phase not in TOPIC_PHASES:  # type: ignore[attr-defined]
            await super()._integrity_resume(active, phase)  # type: ignore[misc]
            return
        cut_in = any(words.before for words in self._held_of_topic())
        replied = any(not words.before for words in self._held_words)
        if await self._held_settle() or self._integrity_interrupted() is not None:  # type: ignore[attr-defined]
            return
        if replied:
            await self._integrity_say(THANKS_LINE, "L-INT-THANKS", "thanks")  # type: ignore[attr-defined]
        if self._integrity_interrupted() is not None or self._st_deciding:  # type: ignore[attr-defined]
            return
        if cut_in and self._conductor.prompt_heard:  # type: ignore[attr-defined]
            await self._say_text(  # type: ignore[attr-defined]
                CARRY_ON_LINE, interruptible=False, marker=FACE_AGAIN_MARKER, voice=INTERVIEWER
            )
            return
        self._held_ask_again()
