"""Lexy sees: scene notes on Meet (``R1_LEXY_SCENE``, default off; brief ``sees-voice.md``).

The watcher writes a closed scene note about the candidate's frame (glasses, top, background, ...)
and the API relays it to this worker on the data topic ``r1scene`` (seam S3).  With it Lexy:

- answers camera and appearance questions from a FRESH note, in her own words, after asking the
  watcher to look now (S4) when her newest note is older than 3 s, and says plainly that she
  cannot make out details when no usable note comes in time (``note=none``);
- gives at most one light unprompted compliment in the opening small talk, and at most one more
  when she answers a camera question, under the rules of ``r1_lexy_compliment``;
- asks kindly, never accusing, when someone else seems to be in view (once per appearance, at
  most three times, spoken only by the driver from ``_handle_attention``);
- records every such line (and a short candidate turn they answer) on the utterances route (S7) so
  the scorer leaves them out, and asks the watcher to keep the frame of every note used (S5).

Everything here is a hook of ``r1_session.R1Interview`` (each marked ``SCENE hook`` there).  With
the switch off, ``R1_LEXY_SIGHT`` off, a browser round or no valid packet ever received, every hook
returns at once and the interview is byte-for-byte as before.  A hook never raises: a failure logs
its error type only and, after ``SCENE_MAX_FAILURES``, the scene is off for the session.  Nothing
logged ever carries a note value, a subject, a sentence or an id (event ``r1_lexy_scene``).
The module owns no logger: it logs through the session's (``_scene_init``'s ``log``).
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import json
import os
import re
import secrets
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

SCENE_TOPIC = "r1scene"
SCENE_SWITCH = "R1_LEXY_SCENE"
COMPLIMENTS_SWITCH = "R1_LEXY_COMPLIMENTS"
SCENE_MAX_PACKET_BYTES = 2048
#: the relay's share of a note's age (API to worker), added to the watcher's ``age_ms``
RELAY_MS = 300
#: a note answers a camera question only this fresh (age, ms)
ANSWER_FRESH_MS = 3_000
#: the look-now wait, from the turn's commit (seconds)
LOOK_WAIT_SECONDS = 2.5
#: the cap on one look or keep call (seconds)
POST_SECONDS = 1.5
#: before the unprompted compliment: a look when the newest note is older than this (ms)
COMPLIMENT_LOOK_AFTER_MS = 6_000
#: ... and once more this far into a turn that is still running (seconds)
COMPLIMENT_LOOK_AGAIN_SECONDS = 8.0
COMPLIMENT_LOOKS_MAX = 6
#: a second-person ask is due only this long after its packet (seconds)
ASK_FRESH_SECONDS = 8.0
ASKS_MAX = 3
#: no ask within this long of an M044 multi-face or participant line (seconds)
ASK_AFTER_M044_SECONDS = 60.0
ASK_DEADLINE_SECONDS = 2.5
#: the window after the ask closes after her reply, or after this long with no turn (seconds)
WINDOW_SECONDS = 30.0
#: a candidate turn is held out of scoring by a vision kind only when this short (words, M8)
HELD_MAX_WORDS = 12
SCENE_MAX_FAILURES = 3
TEXT_LIMIT = 2000
LOOK_PATH = "/api/internal/r1/integrity/v1/scene/look"
KEEP_PATH = "/api/internal/r1/integrity/v1/scene/keep"
ASK_MARKER = "L-SCENE-SECOND"
STEP_OUT_MARKER = "L-SIGHT-STEP-OUT"
M044_RULES = frozenset({"faces_multiple", "still_face_in_view", "participant_joined"})

# --------------------------------------------------------------------------- the shared values

#: ``app/r1-watch/tests/fixtures/scene_enums.json`` (a parity test compares them)
ENUMS: dict[str, tuple[str, ...]] = {
    "faces": ("0", "1", "2", "3+"),
    "main_face_visible": ("yes", "no", "unsure"),
    "glasses": ("yes", "no", "unsure"),
    "facial_hair": ("none", "stubble", "beard", "moustache", "unsure"),
    "top_colour": (
        "black", "white", "grey", "blue", "green", "red", "yellow", "orange", "pink", "purple",
        "brown", "beige", "multicoloured", "unsure",
    ),
    "top_type": (
        "collared_shirt", "t_shirt", "sweater_or_hoodie", "jacket_or_blazer", "kurta_or_tunic",
        "dress_or_top", "other", "not_visible", "unsure",
    ),
    "background_kind": (
        "plain_wall", "room", "shelves", "window", "outdoors", "virtual_or_blurred", "unsure",
    ),
    "lighting": ("good", "dim", "backlit"),
    "other_people": ("yes", "no", "unsure"),
    "smiling": ("yes", "no", "unsure"),
    "hair": ("short", "medium", "long", "tied_back", "covered", "not_visible", "unsure"),
    "overall_look": ("formal", "smart_casual", "casual", "unsure"),
    "confidence": ("high", "low"),
}
LISTS: dict[str, tuple[str, ...]] = {
    "objects": (
        "phone", "headphones_or_earbuds", "papers_or_book", "second_screen", "cup_or_bottle",
        "microphone", "plant", "picture_or_poster", "lamp",
    ),
    "accessories": ("earrings", "necklace", "watch", "ring", "bracelet", "none", "unsure"),
}
SUBJECTS = (
    "glasses", "top", "background", "lighting", "smile", "hair", "facial_hair", "accessories",
    "overall_look",
)
NOTE_KEYS = frozenset({*ENUMS, *LISTS})
REASONS = ("first", "periodic", "change", "look", "second_person")
FAILED = ("timeout", "refused", "bad_note", "forbidden", "no_frame", "no_face", "budget", "error")
#: the items a scene turn's facts carry (the lab's ``TALK_NOTE_ITEMS``)
TALK_NOTE_ITEMS = (
    "glasses", "top_colour", "top_type", "facial_hair", "hair", "smiling", "accessories",
    "overall_look", "background_kind", "lighting",
)
_ID_RE = re.compile(r"^[0-9]{1,6}-[0-9]{1,6}$")
_LOOK_RE = re.compile(r"^[a-z0-9]{1,16}$")
_MACHINE_RE = re.compile(r"^[a-z0-9]{1,32}$")
_ENVELOPE = frozenset({
    "v", "kind", "epoch", "seq", "note_id", "reason", "age_ms", "machine", "look_id", "note",
    "failed", "second_person", "compliments",
})

NOTE_NONE = (
    "note=none (you cannot make out details right now: if asked about details, say so plainly)"
)


def _on(name: str, environ: Mapping[str, str] | None = None) -> bool:
    env = os.environ if environ is None else environ
    try:
        return str(env.get(name, "") or "").strip().lower() == "on"
    except Exception:  # noqa: BLE001 - a hostile value is off
        return False


def scene_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """``R1_LEXY_SCENE``: only ``on`` (trimmed, any case) is on; anything else is off."""
    return _on(SCENE_SWITCH, environ)


def compliments_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """``R1_LEXY_COMPLIMENTS`` (under the scene): only ``on`` is on."""
    return _on(COMPLIMENTS_SWITCH, environ)


# --------------------------------------------------------------------------- the packet (S3)


def _whole(value: Any, low: int, high: int) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        return None
    return value


def validate_note(obj: Any) -> dict[str, Any] | None:
    """The NOTE, strict: exactly the 15 keys, every enum a string from its list, ``objects`` and
    ``accessories`` sorted, distinct lists from theirs, ``accessories`` never empty (and ``none``
    or ``unsure`` only alone)."""
    if not isinstance(obj, dict) or set(obj) != NOTE_KEYS:
        return None
    note: dict[str, Any] = {}
    for key, allowed in ENUMS.items():
        value = obj[key]
        if not isinstance(value, str) or value not in allowed:
            return None
        note[key] = value
    for key, allowed in LISTS.items():
        items = obj[key]
        if (
            not isinstance(items, list)
            or not all(isinstance(x, str) and x in allowed for x in items)
            or len(set(items)) != len(items)
            or items != sorted(items)
        ):
            return None
        if key == "accessories" and (
            not items or (len(items) > 1 and {"none", "unsure"} & set(items))
        ):
            return None
        note[key] = list(items)
    return note


@dataclass
class ScenePacket:
    epoch: int
    seq: int
    note_id: str
    reason: str
    age_ms: int
    machine: str
    look_id: str | None = None
    note: dict[str, Any] | None = None
    failed: str | None = None
    second_person: str | None = None
    compliments: bool = False
    received_at: float = 0.0


def parse_scene_packet(data: Any) -> tuple[ScenePacket | None, str]:
    """``(packet, "ok")`` or ``(None, closed reason)``.  Unknown top-level keys are ignored; the
    NOTE is strict; exactly one of ``note`` and ``failed``; ``second_person`` only with a note."""
    if isinstance(data, str):
        data = data.encode("utf-8", "replace")
    if not isinstance(data, (bytes, bytearray)):
        return None, "payload"
    if len(data) > SCENE_MAX_PACKET_BYTES:
        return None, "size"
    try:
        obj = json.loads(bytes(data).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None, "payload"
    if not isinstance(obj, dict) or type(obj.get("v")) is not int or obj.get("v") != 1:
        return None, "payload"  # D6: an int 1 only (not true, not 1.0)
    if obj.get("kind") != "scene":
        return None, "payload"
    epoch = _whole(obj.get("epoch"), 0, 2**31 - 1)
    seq = _whole(obj.get("seq"), 0, 2**31 - 1)
    age = _whole(obj.get("age_ms"), 0, 60_000)
    note_id, reason, machine = obj.get("note_id"), obj.get("reason"), obj.get("machine")
    if epoch is None or seq is None or age is None:
        return None, "payload"
    if not isinstance(note_id, str) or not _ID_RE.fullmatch(note_id):
        return None, "payload"
    if reason not in REASONS or not isinstance(machine, str) or not _MACHINE_RE.fullmatch(
        machine
    ):
        return None, "payload"
    look_id = obj.get("look_id")
    if look_id is not None and (not isinstance(look_id, str) or not _LOOK_RE.fullmatch(look_id)):
        return None, "payload"
    has_note, has_failed = "note" in obj, "failed" in obj
    if has_note == has_failed:
        return None, "payload"
    note = None
    failed = None
    if has_note:
        note = validate_note(obj["note"])
        if note is None:
            return None, "note"
    else:
        failed = obj["failed"]
        if failed not in FAILED:
            return None, "payload"
    second = obj.get("second_person")
    if second is not None and (
        not isinstance(second, str) or not _ID_RE.fullmatch(second) or note is None
    ):
        return None, "payload"
    return ScenePacket(
        epoch=epoch, seq=seq, note_id=note_id, reason=str(reason), age_ms=age, machine=machine,
        look_id=look_id, note=note, failed=failed, second_person=second,
        compliments=obj.get("compliments") is True,
    ), "ok"


ORIGINS_MAX = 512


class SceneReceiver:
    """The packets of one session, ordered by ``(epoch, seq)``; a note's age is the watcher's
    ``age_ms`` + ``RELAY_MS`` + the time since receipt on the injected monotonic clock."""

    def __init__(self, clock: Callable[[], float]) -> None:
        self._clock = clock
        self.newest: ScenePacket | None = None
        self.last_note: ScenePacket | None = None
        self.previous_note: ScenePacket | None = None
        self.origins: dict[str, tuple[int, str]] = {}
        self.accepted = 0
        self.rejected = 0

    @property
    def active(self) -> bool:
        return self.newest is not None

    def accept(self, data: Any) -> tuple[str, ScenePacket | None]:
        """``("first" | "ok", packet)`` or ``(closed reason, None)``."""
        packet, why = parse_scene_packet(data)
        if packet is None:
            self.rejected += 1
            return why, None
        newest = self.newest
        if newest is not None and (packet.epoch, packet.seq) <= (newest.epoch, newest.seq):
            self.rejected += 1
            return "order", None
        packet.received_at = self._clock()
        if newest is not None and packet.epoch != newest.epoch:
            self.last_note = self.previous_note = None  # another epoch: nothing carries over
        self.newest = packet
        if packet.note_id is not None:  # review m2: where each note came from (bounded)
            self.origins[packet.note_id] = (packet.epoch, packet.machine)
            while len(self.origins) > ORIGINS_MAX:
                self.origins.pop(next(iter(self.origins)))
        if packet.note is not None:
            if self.last_note is not None and self.last_note.epoch == packet.epoch:
                self.previous_note = self.last_note
            self.last_note = packet
        self.accepted += 1
        return ("first" if newest is None else "ok"), packet

    def age_ms(self, packet: ScenePacket, now: float | None = None) -> int:
        now = self._clock() if now is None else now
        return int(packet.age_ms + RELAY_MS + max(0.0, now - packet.received_at) * 1000)

    @staticmethod
    def frame_at(packet: ScenePacket) -> float:
        """When its frame was taken, on the receiver's clock."""
        return packet.received_at - (packet.age_ms + RELAY_MS) / 1000.0

    def usable(
        self, max_ms: int, *, after: float | None = None, now: float | None = None
    ) -> tuple[ScenePacket, int] | None:
        """The newest packet when it carries a note at most ``max_ms`` old, taken after
        ``after`` (a person change); never an older note (``failed`` newest = none)."""
        packet = self.newest
        if packet is None or packet.note is None or packet is not self.last_note:
            return None
        age = self.age_ms(packet, now)
        if age > max_ms:
            return None
        if after is not None and self.frame_at(packet) < after:
            return None
        return packet, age

    def previous_for(self, packet: ScenePacket) -> dict[str, Any] | None:
        """The valid note before ``packet`` of the same epoch, at most 60 s older (M10)."""
        from r1_lexy_compliment import AGREE_WINDOW_MS

        prev = self.previous_note
        if prev is None or prev.epoch != packet.epoch or prev is packet or prev.note is None:
            return None
        if (self.frame_at(packet) - self.frame_at(prev)) * 1000 > AGREE_WINDOW_MS:
            return None
        return prev.note


def _value(v: Any) -> Any:
    if isinstance(v, list):
        return None if not v or v == ["unsure"] else "+".join(v)
    return v


def facts_items(note: Mapping[str, Any]) -> str:
    """``glasses=yes, top_colour=blue, ...`` (the lab's ``facts_block`` items)."""
    items = []
    for key in TALK_NOTE_ITEMS:
        value = _value(note.get(key))
        if value in (None, "unsure", "not_visible", "covered"):  # review B2: covered = not seen
            continue
        items.append(f"{key.replace('_kind', '')}={value}")
    return ", ".join(items)


def facts_line(packet: ScenePacket | None) -> str:
    """The scene half of a camera turn's facts (``talk_facts``): a fresh, confident note's items and
    ``others_in_view``, or ``note=none``."""
    note = None if packet is None else packet.note
    if packet is None or note is None or note.get("confidence") != "high":
        return f"[camera check note: {NOTE_NONE}]"
    items = facts_items(note) or "nothing definite"
    others = note.get("other_people")
    tail = f"; others_in_view={others}" if others in ("yes", "no") else ""
    return f"[camera check note: note={packet.note_id}: {items}{tail}]"


def step_out_ok(text: str, note: Mapping[str, Any] | None) -> bool:
    """The mock-call step-out sentence passes the scene checks: nothing forbidden, nothing
    accusing, no compliment, and every "you/your" value it names is in the note."""
    from r1_lexy_compliment import accuses, find, noun_subjects, reply_forbidden, value_ok

    if reply_forbidden(text) or accuses(text) or find(text):
        return False
    for subject in noun_subjects(text):
        if note is None or not value_ok(subject, text, note):
            return False
    return True


# --------------------------------------------------------------------------- the output guard


@dataclass
class SceneGuard:
    """The guard's scene step for one reply (``GuardContext.scene``; r1_guard ``_vet``)."""

    compliments: Any
    scene_turn: bool = False
    second_person: bool = False
    unprompted: bool = False
    offered: dict[str, str] = field(default_factory=dict)
    note: dict[str, Any] | None = None
    previous: dict[str, Any] | None = None
    block: Callable[[], str | None] = lambda: None
    presence: Callable[[], str] = lambda: "present"
    #: D7: told about a failure inside the step (the session counts it); never raises out
    on_error: Callable[[BaseException], None] | None = None
    #: D7: after a failure the rest of this reply gets the base rules only
    failed: bool = False
    #: review B1: the scene question's category (the fallback's fact) and the code-built
    #: compliment an offer turn says with its reply (``lead``, about ``lead_subject``)
    topic: str | None = None
    lead: str | None = None
    lead_subject: str | None = None
    #: review B1 r2: chooses each code-built phrasing (tests pin it)
    pick: Callable[[Sequence[str]], str] | None = None
    #: the reply hit the never-list or the full accusation list (no offer line then)
    hit: bool = False
    _answer: list[str] | None = None
    #: review B1 r3 (F3): fail closed: the scene could not build this reply's guard, so a scene
    #: turn says the sight truth line only
    closed: bool = False
    #: (the sentence as vetted, the subject) of every compliment the judge kept
    kept: list[tuple[str, str]] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)
    _cache: dict[str, tuple[str, bool, bool]] = field(default_factory=dict)

    @property
    def coded(self) -> bool:
        """Review B1 r2/r3: a reply whose every word is built by code (the camera answer, the
        reply to the second-person ask)."""
        return self.scene_turn or self.second_person

    @property
    def marks_kept(self) -> bool:
        """A turn that carried an offer counts as a scene turn for ``scene_kept`` (rule 5)."""
        return self.scene_turn or bool(self.unprompted and self.offered)

    def vet(self, sentence: str) -> tuple[str, bool, bool]:
        """``(sentence or "", scene_kept, passed_noun_check)``.  A sentence seen before (the
        guard's re-vet of a praise- or summary-dropped one) gets the same answer."""
        if self.coded:  # review B1 r2/r3: no word of the model's reply is spoken
            return "", False, False
        if self.failed:
            return sentence, False, False
        if sentence in self._cache:
            return self._cache[sentence]
        try:
            result = self._vet(sentence)
        except Exception as exc:  # noqa: BLE001 - D7: the base rules carry this reply
            self.failed = True
            with contextlib.suppress(Exception):
                if self.on_error is not None:
                    self.on_error(exc)
            return sentence, False, False
        self._cache[sentence] = result
        if result[0]:
            self._cache.setdefault(result[0], result)
        return result

    def take_lead(self) -> str | None:
        """The offer turn's code-built compliment (the guard places it once, after the reply's
        first spoken sentence; recorded as kept), or None: blocked, switched off, or the reply
        hit the never-list or the full accusation list."""
        if self.failed or self.hit:
            return None
        lead = self.lead
        if lead and (self.block() is not None or not self.compliments.enabled):
            return None  # read live: the kill switch, a face, a hold, the switch off
        if lead and self.lead_subject and (lead, self.lead_subject) not in self.kept:
            self.kept.append((lead, self.lead_subject))
        return lead or None

    def answer_lines(self, truth: str | None) -> list[str]:
        """Review B1 r2: a scene turn's whole answer, built once: opener, facts for the
        question, one compliment when allowed, and a bridge; the truth line without a usable
        note.  Review B1 r3: the reply to the second-person ask is one fixed line."""
        from r1_lexy_compliment import (
            SCENE_BRIDGES, SECOND_PERSON_REPLIES, scene_answer, usable_note,
        )

        if self._answer is not None:
            return []
        pick = self.pick or secrets.choice
        if self.second_person and not self.scene_turn:  # review B1 r3 (M2): one fixed line
            self._answer = [pick(SECOND_PERSON_REPLIES)]
            return list(self._answer)
        if self.closed:  # review B1 r3 (F3): fail closed, the sight truth line only
            self._answer = [truth] if truth else []
            return list(self._answer)
        if usable_note(self.note) is None:
            self._answer = [truth] if truth else []
        else:
            line = self._scene_compliment()
            self._answer = scene_answer(self.note, self.topic, pick, line)
        if self._answer:
            self._answer.append(pick(SCENE_BRIDGES))
        return list(self._answer)

    def _scene_compliment(self) -> str | None:
        """One code-built compliment on a scene turn when the judge's rules allow it: the
        question's own subject, or any offered subject on "how do I look"."""
        from r1_lexy_compliment import (
            compliment_lines, rank_subjects, ranked_pick, small_talk_enabled,
        )

        if not self.offered or self.second_person or self.kept or self.block() is not None:
            return None
        ranked = small_talk_enabled()  # design v2 O9: the fixed order and a fixed pick
        own = {"glasses": "glasses", "facial_hair": "facial_hair", "background": "background",
               "clothing": "top"}.get(self.topic or "")
        if own is not None:
            subjects = [own] if own in self.offered else []
        elif ranked:
            subjects = [subject for subject in rank_subjects(self.offered) if subject != "top"]
        else:  # "can you see me?", "how do I look?": an offered subject the facts did not name
            order = ("smile", "glasses", "background", "lighting", "accessories", "overall_look",
                     "facial_hair", "hair")
            subjects = [subject for subject in order if subject in self.offered]
        for subject in subjects:
            lines = compliment_lines(subject, self.note)
            if not lines:
                continue
            if ranked:
                seed = str((self.note or {}).get("note_id") or "") + ":" + subject
                line = ranked_pick(lines, seed)
            else:
                line = (self.pick or secrets.choice)(lines)
            said, kept, _why = self.compliments.judge(
                line, offered=self.offered, note=self.note, unprompted=False,
                presence=self.presence(), episode_open=False, taken=False,
                previous=self.previous,
            )
            if said == line and kept == subject:
                self.kept.append((line, subject))
                return line
        return None

    def _vet(self, sentence: str) -> tuple[str, bool, bool]:
        from r1_lexy_compliment import (
            accuses, accuses_any_turn, closed_world, find, reply_forbidden, sight_claim,
            strip_clauses, wearing_claim, without_first_person,
        )

        if reply_forbidden(sentence) or accuses(sentence):
            self.hit = True  # no offer line on this reply (review B1 r2)
        # 1. the never-list (D2, every reply): the clause goes, a sentence still on it goes whole
        sentence, cut = strip_clauses(sentence, lambda c: bool(reply_forbidden(c)))
        if cut:
            self.reasons.append("forbidden")
        if not sentence:
            return "", False, False
        # 2. accusing, or someone in view named (D3, review M1): every reply while the scene is on
        # (the full list on a camera answer and on the second-person turn; plain accusations only
        # on other turns, where "failed", "report", "coach" are ordinary sales words)
        full = self.scene_turn or self.second_person
        if (accuses if full else accuses_any_turn)(sentence):
            self.reasons.append("accuses")
            return "", False, False
        # review B1 r2: a clothing or glasses claim about the candidate ("you're wearing a red
        # shirt", "you're dressed in white") is cut on every turn; the model has no note here
        sentence, cut = strip_clauses(sentence, wearing_claim)
        if cut:
            self.reasons.append("wearing")
        if not sentence:
            return "", False, False
        # 3. any other turn (plain, offer, second-person): the rules of before; the model is never
        # invited to compliment (the offer's line is built by code, ``lead``), so a compliment
        # it writes is judged with nothing offered, and nothing here sets ``scene_kept``
        compliment = bool(find(sentence))
        if compliment:
            sentence, _subject, why = self.compliments.judge(
                sentence, offered={}, note=self.note, unprompted=self.unprompted,
                presence=self.presence(), episode_open=False, taken=bool(self.kept),
                previous=self.previous,
            )
            self.reasons += ["not_offered"] if why else []
            if not sentence:
                return "", False, False
        # review B1 r3: her own clothes in the role-play ("I'm wearing ...") are no sight claim
        if compliment or sight_claim(without_first_person(sentence)):
            sentence, wrong, _backed = closed_world(sentence, self.note)
            if wrong:
                self.reasons.append("wrong_value")
        return sentence, False, False


# --------------------------------------------------------------------------- the network (S4, S5)


async def post_scene(path: str, body: Mapping[str, Any]) -> tuple[int | None, dict[str, Any]]:
    """One look or keep call: ``(HTTP status or None, the answer's JSON object or {})``, at most
    ``POST_SECONDS``, off the event loop, with the worker's bearer.  Never raises."""
    from r1_context import _endpoint
    from r1_recorder import HttpClient

    secret = os.getenv("WORKER_CONTEXT_SECRET")
    if not secret:
        return None, {}
    payload = json.dumps(dict(body), separators=(",", ":")).encode("utf-8")

    def send() -> tuple[int | None, dict[str, Any]]:
        try:
            reply = HttpClient().request(
                "POST",
                _endpoint(path),
                headers={"Authorization": "Bearer " + secret, "Content-Type": "application/json"},
                body=payload,
                connect_timeout=POST_SECONDS,
                total_timeout=POST_SECONDS,
            )
        except Exception:  # noqa: BLE001 - a look never reaches the interview
            return None, {}
        try:
            data = json.loads(reply.body.decode("utf-8")) if reply.body else {}
        except Exception:  # noqa: BLE001
            data = {}
        return reply.status, data if isinstance(data, dict) else {}

    try:
        return await asyncio.wait_for(asyncio.to_thread(send), POST_SECONDS + 0.5)
    except Exception:  # noqa: BLE001
        return None, {}


# --------------------------------------------------------------------------- the session side


@dataclass
class _Tag:
    """One of her vision lines said with ``_say_text``, until its transcript row arrives."""

    kind: str
    source: str
    note_id: str | None
    episode_id: str
    #: design v2 O5: the small-talk compliment's subject (its ``compliment`` row carries it)
    subject: str | None = None


@dataclass
class _Ask:
    appearance: str
    note_id: str
    received_at: float
    deferred: bool = False


@dataclass
class _Window:
    appearance: str
    note_id: str
    opened_at: float
    turn_index: int | None = None


def step_out_fixed(state: Any, host: Any) -> str:
    """Review B1 r3 (M1): the sight's own fixed step-out line for ``state`` (the next variant)."""
    from r1_lexy_sight import STEP_OUT_FIXED

    variants = STEP_OUT_FIXED[state.key]
    turns = int(getattr(host, "_sight_fixed_turns", 0) or 0)
    host._sight_fixed_turns = turns + 1
    return variants[turns % len(variants)]


def closed_guard_for(reply: Any) -> SceneGuard | None:
    """Review B1 r3 (F3): fail closed.  A reply marked as a scene turn (or as the reply to the
    second-person ask) whose scene guard could not be built (the scene off or failed, the build
    threw) still speaks no model text: the sight truth line, or one fixed line.  None for every
    other reply (then nothing changes)."""
    info = getattr(reply, "scene", None)
    if not isinstance(info, _ReplyScene):
        return None
    if not info.scene_turn and info.second is None:
        return None
    return SceneGuard(compliments=None, scene_turn=info.scene_turn,
                      second_person=info.second is not None, closed=True)


@dataclass
class _ReplyScene:
    """What one interviewer reply carries for the scene (``Reply.scene``)."""

    scene_turn: bool = False
    category: str | None = None
    note_id: str | None = None
    note: dict[str, Any] | None = None
    previous: dict[str, Any] | None = None
    offered: dict[str, str] = field(default_factory=dict)
    unprompted: bool = False
    counted: bool = False
    second: _Window | None = None
    episode_id: str | None = None
    guard: SceneGuard | None = None
    #: review B1: the offer turn's code-built compliment and its subject
    lead: str | None = None
    lead_subject: str | None = None


@dataclass
class _SceneRuntime:
    receiver: SceneReceiver
    compliments: Any
    poster: Callable[[Mapping[str, Any]], Awaitable[tuple[int | None, str]]]
    looker: Callable[[str, Mapping[str, Any]], Awaitable[tuple[int | None, dict[str, Any]]]]
    wall: Callable[[], float] = time.time
    retry_delays: tuple[float, ...] = (0.5, 1.5, 4.0)
    look_wait_s: float = LOOK_WAIT_SECONDS
    ask_deadline_s: float = ASK_DEADLINE_SECONDS
    compliment_again_s: float = COMPLIMENT_LOOK_AGAIN_SECONDS
    posts: set[asyncio.Future[Any]] = field(default_factory=set)
    look_id: str | None = None
    look_sent: float | None = None
    look_event: asyncio.Event | None = None
    look_ended: str | None = None
    compliment_looks: int = 0
    speaking_turns: int = 0
    again_handle: Any = None
    person_mark: float | None = None
    scene_turns: int = 0
    turn_episodes: dict[int, str] = field(default_factory=dict)
    asked: set[str] = field(default_factory=set)
    asks: int = 0
    ask: _Ask | None = None
    window: _Window | None = None
    m044_at: float | None = None
    tags: dict[str, _Tag] = field(default_factory=dict)
    pending_tag: tuple[str, _Tag] | None = None
    #: the small-talk compliment picked for the acknowledgement: given once it was spoken (O5)
    small_talk_pick: tuple[str, str | None] | None = None
    step_out_note_id: str | None = None
    step_out_source: str = "fixed"
    kept_notes: set[str] = field(default_factory=set)
    counts: dict[str, int] = field(default_factory=dict)


_Hook = Callable[..., Any]
_ANSWER_PHASES = ("opening", "icebreaker", "transition", "wrapup")


def _contained(where: str, default: Any = None) -> Callable[[_Hook], _Hook]:
    """A scene hook that never raises: a failure is counted by ``_scene_fail``."""

    def wrap(fn: _Hook) -> _Hook:
        if asyncio.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def ahook(self: Any, *args: Any, **kwargs: Any) -> Any:
                try:
                    return await fn(self, *args, **kwargs)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - the scene never ends the interview
                    self._scene_fail(where, exc)
                    return default() if isinstance(default, type) else default

            return ahook

        @functools.wraps(fn)
        def hook(self: Any, *args: Any, **kwargs: Any) -> Any:
            try:
                return fn(self, *args, **kwargs)
            except Exception as exc:  # noqa: BLE001 - the scene never ends the interview
                self._scene_fail(where, exc)
                return default() if isinstance(default, type) else default

        return hook

    return wrap


class SceneMixin:
    """Mixed into ``r1_session.R1Interview``.  ``_scene`` is None unless ``R1_LEXY_SCENE=on`` with
    ``R1_LEXY_SIGHT=on`` on a Meet round; every hook is a no-op until the first valid packet."""

    _scene: _SceneRuntime | None = None
    _scene_failures: int = 0
    _scene_log: Any = None

    # ------------------------------------------------------------------------- setup

    def _scene_init(self, meet: Any, log: Any) -> None:
        self._scene = None
        self._scene_log = log
        self._scene_failures = 0
        self._scene_runner: Callable[[list[dict[str, str]]], Awaitable[str]] | None = None
        try:
            if meet is None or getattr(self, "_sight", None) is None or not scene_enabled():
                return
            from r1_face_episode import POST_RETRY_DELAYS, post_utterances
            from r1_lexy_compliment import Compliments

            self._scene = _SceneRuntime(
                receiver=SceneReceiver(self._clock),  # type: ignore[attr-defined]
                compliments=Compliments(enabled=compliments_enabled()),
                poster=post_utterances,
                looker=post_scene,
                retry_delays=POST_RETRY_DELAYS,
            )
        except Exception as exc:  # noqa: BLE001 - the interview runs without the scene
            self._scene = None
            self._scene_fail("init", exc)

    def _scene_note(self, category: str, *, warn: bool = False, **meta: Any) -> None:
        log = self._scene_log
        if log is None:
            return
        with contextlib.suppress(Exception):
            (log.warn if warn else log.info)(
                "unknown_event", error_type="r1_lexy_scene", error_category=category, **meta
            )

    def _scene_fail(self, where: str, exc: BaseException) -> None:
        """One log line (the error's type only); after ``SCENE_MAX_FAILURES`` the scene is off."""
        self._scene_failures = int(getattr(self, "_scene_failures", 0) or 0) + 1
        # D5: the type rides on a key the logger keeps (it keeps ``method`` for HTTP verbs only)
        self._scene_note(
            "failed", warn=True, schema=where, rejection_reason=type(exc).__name__[:64],
            option_count=self._scene_failures,
        )
        if self._scene_failures >= SCENE_MAX_FAILURES and self._scene is not None:
            self._scene_off()

    def _scene_off(self) -> None:
        rt, self._scene = self._scene, None
        if rt is not None and rt.again_handle is not None:
            with contextlib.suppress(Exception):
                rt.again_handle.cancel()
        if rt is not None and rt.look_event is not None:
            rt.look_event.set()
        self._scene_note("off", warn=True)

    def _scene_active(self) -> _SceneRuntime | None:
        rt = self._scene
        return rt if rt is not None and rt.receiver.active else None

    def _scene_count(self, rt: _SceneRuntime, name: str) -> None:
        rt.counts[name] = rt.counts.get(name, 0) + 1

    # ------------------------------------------------------------------------- packets

    @_contained("packet")
    def _scene_packet(self, packet: Any) -> None:
        """One ``r1scene`` packet: server-sent only (no sending participant)."""
        rt = self._scene
        if rt is None:
            return
        if getattr(packet, "participant", None) is not None:
            rt.receiver.rejected += 1
            self._scene_note("rejected", warn=True, schema="sender")
            return
        outcome, pkt = rt.receiver.accept(getattr(packet, "data", None))
        if pkt is None:
            self._scene_note("order" if outcome == "order" else "rejected", warn=True,
                             schema=outcome)
            return
        if outcome == "first":
            self._scene_note("first", schema=pkt.reason)
        if rt.look_id is not None and rt.look_event is not None:
            echo = pkt.look_id is not None and pkt.look_id == rt.look_id
            newer = (
                pkt.note is not None and rt.look_sent is not None
                and rt.receiver.frame_at(pkt) >= rt.look_sent
            )
            if echo or newer:
                rt.look_ended = "answered" if pkt.note is not None else "failed"
                rt.look_event.set()
        if pkt.second_person is not None:
            self._scene_queue_ask(rt, pkt)

    @_contained("presence")
    def _scene_presence(self, state: Any) -> None:
        """From ``_sight_packet``: the face left the frame; a note from before it is not current."""
        rt = self._scene
        if rt is not None and state is not None and getattr(state, "face", None) != "present":
            rt.person_mark = self._clock()  # type: ignore[attr-defined]

    def _scene_usable(self, rt: _SceneRuntime, max_ms: int) -> tuple[ScenePacket, int] | None:
        return rt.receiver.usable(max_ms, after=rt.person_mark)

    @_contained("question", None)
    def _scene_question(self, text: str | None) -> str | None:
        """For ``_sight_camera_turn``: an appearance question while the scene is active."""
        if self._scene_active() is None:
            return None
        from r1_lexy_compliment import scene_question

        return scene_question(text)

    # ------------------------------------------------------------------------- live gates

    def _scene_block(self, rt: _SceneRuntime | None = None) -> str | None:
        """None when a compliment may be said NOW, else the closed reason (read per sentence)."""
        from r1_phases import SCENE_PHASES

        rt = rt or self._scene
        if rt is None or not rt.compliments.enabled:
            return "off"
        newest = rt.receiver.newest
        if newest is None or not newest.compliments:
            return "off"
        face = getattr(self, "_face", None)
        if face is not None and (
            face.holding or face.tagged
            or (face.engine is not None and getattr(face.engine, "episode", None) is not None)
        ):
            return "face"
        if getattr(self, "_media_holding", False):
            return "media"
        integrity = getattr(self, "_integrity", None)
        if integrity is not None and (integrity.holding or integrity.active is not None):
            return "integrity"
        if getattr(self, "_ident", None) is not None and self._ident_blocks_scene():  # type: ignore[attr-defined]
            return "identity"  # IDENTITY hook (design v2 V11, O5)
        phase = self.machine.phase  # type: ignore[attr-defined]
        if phase not in SCENE_PHASES:  # ``r1_phases.SCENE_PHASES`` (the structured phases too)
            return "phase"
        if self._stop_outcome() is not None:  # type: ignore[attr-defined]
            return "stopping"
        window = rt.window
        now = self._clock()  # type: ignore[attr-defined]
        if window is not None and now - window.opened_at > WINDOW_SECONDS:
            rt.window = window = None  # 30 s with no turn: the window is over
        if window is not None or rt.ask is not None:
            return "second_person"
        state = self._sight_state()  # type: ignore[attr-defined]
        if state is None or state.face != "present":
            return "no_face"
        note = newest.note
        if state.faces != 1 or note is None or note.get("faces") != "1" or note.get(
            "other_people"
        ) != "no":
            return "others_in_view"
        return None

    def _scene_presence_now(self) -> str:
        state = self._sight_state()  # type: ignore[attr-defined]
        return "unknown" if state is None else str(state.face)

    # ------------------------------------------------------------------------- the turn (step 1)

    def _scene_turn_index_held(self, rt: _SceneRuntime, turn: Any, episode: str, why: str) -> None:
        text = str(getattr(turn, "text", "") or "")
        index = getattr(turn, "index", None)
        if not isinstance(index, int):
            return
        if len(text.split()) > HELD_MAX_WORDS:
            self._scene_note("window", schema="long_turn", turn_index=index)
            return
        self._scene_note("window", schema="held", rejection_reason=why, turn_index=index)
        self._scene_record({
            "episode_id": episode, "flag_id": None, "transcript_turn_index": index,
            "spoken_at": self._scene_iso(rt.wall()), "speaker": "candidate",
            "kind": "candidate_held",
        })

    @_contained("turn", False)
    async def _scene_turn_wait(self, turn: Any) -> bool:
        """``prepare_turn_async``, before ``_finish_turn``: the second-person window's turn, the
        scene question's turn (held when short), and the look-now wait.  True only after a wait
        (the caller then re-checks the media, face and integrity holds and the stop)."""
        from r1_phases import R1Phase

        rt = self._scene_active()
        if rt is None:
            return False
        now = self._clock()  # type: ignore[attr-defined]
        index = getattr(turn, "index", None)
        text = str(getattr(turn, "text", "") or "")
        window = rt.window
        if window is not None and now - window.opened_at > WINDOW_SECONDS:
            rt.window = window = None
        if window is not None and window.turn_index is None and text:
            window.turn_index = index if isinstance(index, int) else -1
            self._scene_turn_index_held(rt, turn, f"sp-{window.appearance}", "second_person")
            return False
        if not text or self._sight_camera_turn(text) is None:  # type: ignore[attr-defined]
            return False
        rt.scene_turns += 1
        episode = f"sc-{rt.scene_turns}"
        if isinstance(index, int):
            rt.turn_episodes[index] = episode
            while len(rt.turn_episodes) > 32:
                rt.turn_episodes.pop(next(iter(rt.turn_episodes)))
        self._scene_turn_index_held(rt, turn, episode, "question")
        if self.machine.phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE):  # type: ignore[attr-defined]
            return False  # the step-out uses a note only if one is already there
        if self._scene_usable(rt, ANSWER_FRESH_MS) is not None:
            return False
        newest = rt.receiver.newest
        if newest is None:
            return False
        return await self._scene_look(rt, newest, index, now)

    async def _scene_look(
        self, rt: _SceneRuntime, newest: ScenePacket, index: Any, started: float,
        reason: str = "question",
    ) -> bool:
        session_id = self._scene_session_id()
        if session_id is None:
            return False
        look_id = secrets.token_hex(6)
        event = asyncio.Event()
        rt.look_id, rt.look_event, rt.look_ended = look_id, event, None
        rt.look_sent = self._clock()  # type: ignore[attr-defined]
        body = {
            "session_id": session_id, "epoch": newest.epoch, "machine": newest.machine,
            "look_id": look_id, "reason": reason,
        }
        self._scene_note("look", schema="asked", turn_index=index)

        async def ask() -> None:
            status, data = await rt.looker(LOOK_PATH, body)
            if status != 200 or data.get("asked") is not True:
                if rt.look_id == look_id and not event.is_set():
                    rt.look_ended = "refused"
                    event.set()

        task = asyncio.ensure_future(ask())
        rt.posts.add(task)
        task.add_done_callback(rt.posts.discard)
        loop = asyncio.get_running_loop()
        began = loop.time()
        try:
            await asyncio.wait_for(event.wait(), max(0.0, rt.look_wait_s))
        except asyncio.TimeoutError:
            rt.look_ended = rt.look_ended or "timeout"
        finally:
            if rt.look_id == look_id:
                rt.look_id = rt.look_event = None
        waited = max(0.0, loop.time() - began)
        outcome = rt.look_ended or "timeout"
        self._scene_note("look", schema=outcome, turn_index=index,
                         duration_sec=round(waited, 3))
        emit = getattr(self, "_emit_latency", None)
        if callable(emit):
            with contextlib.suppress(Exception):
                emit("look_wait_ms", waited, category=outcome,
                     phase=self.machine.transcript_phase(),  # type: ignore[attr-defined]
                     turn_index=index if isinstance(index, int) else None)
        return True

    def _scene_turn_held(self, turn: Any) -> bool:
        """After a look wait: a media, face or integrity hold, or a stop, that began in it."""
        try:
            if self._media_turn_held(turn):  # type: ignore[attr-defined]
                return True
            face = getattr(self, "_face", None) is not None
            if face and self._face_turn_held(turn):  # type: ignore[attr-defined]
                return True
            ident = getattr(self, "_ident", None) is not None  # IDENTITY hook
            if ident and self._ident_turn_held(turn):  # type: ignore[attr-defined]
                return True
            integrity = getattr(self, "_integrity", None) is not None
            if integrity and self._integrity_turn_held(turn):  # type: ignore[attr-defined]
                return True
            if self._stop_outcome() is not None:  # type: ignore[attr-defined]
                self._write_candidate_row(getattr(turn, "row", None))  # type: ignore[attr-defined]
                return True
        except Exception as exc:  # noqa: BLE001 - a failed re-check answers as before
            self._scene_fail("held", exc)
        return False

    # ------------------------------------------------------------------------- the reply's note

    @_contained("reply_note")
    def _scene_reply_note(
        self, reply: Any, text: str | None, reminder: Callable[[str], str | None]
    ) -> None:
        """``_decide_turn``, after the sight hook, for an interviewer reply (``plan`` None): the
        scene facts on a scene turn, the compliment offer on another small-talk turn, and the
        second-person note on the reply to the ask's window turn."""
        rt = self._scene_active()
        if rt is None:
            return
        info = _ReplyScene()
        index = getattr(reply, "candidate_index", None)
        extra: list[str] = []
        window = rt.window
        if window is not None and window.turn_index is not None and (
            window.turn_index == index or window.turn_index == -1
        ):
            info.second = window  # review B1 r3 (M2): the reply is built by code, no note
            info.episode_id = f"sp-{window.appearance}"
            rt.window = None  # closed after this reply
        elif getattr(reply, "sight_turn", False):
            self._scene_facts(rt, reply, info, text, extra)
        elif not getattr(reply, "scripted", False) and reply.phase in ("opening", "icebreaker"):
            self._scene_offer(rt, info, extra)
        if not extra and not info.scene_turn and not info.unprompted and info.second is None:
            return
        reply.scene = info
        if extra:
            base = reply.note or reminder(reply.phase) or ""
            block = "\n".join(extra)
            reply.note = f"{base}\n{block}" if base else block

    def _scene_facts(
        self, rt: _SceneRuntime, reply: Any, info: _ReplyScene, text: str | None,
        extra: list[str],
    ) -> None:
        from r1_lexy_compliment import scene_question

        # review B1 r3 (F3): the prompt gets no facts, camera rules or options on a scene turn
        # (the model sees what it sees on main; every spoken word is built by code)
        info.scene_turn = True
        info.category = scene_question(text) or "see_me"
        index = getattr(reply, "candidate_index", None)
        info.episode_id = rt.turn_episodes.get(index) if isinstance(index, int) else None
        if info.episode_id is None:
            rt.scene_turns += 1
            info.episode_id = f"sc-{rt.scene_turns}"
        state = self._sight_state()  # type: ignore[attr-defined]
        found = self._scene_usable(rt, ANSWER_FRESH_MS)
        if getattr(self, "_ident", None) is not None and self._ident_truth_key() is not None:  # type: ignore[attr-defined]
            found = None  # IDENTITY hook (design v2 V11): the truth line only, no opener or facts
        packet = None
        if found is not None and state is not None and state.face == "present":
            note = found[0].note or {}
            packet = found[0] if note.get("confidence") == "high" else None
        self._scene_note("facts", schema="note" if packet is not None else "none",
                         turn_index=index)
        if packet is None:
            return
        info.note_id, info.note = packet.note_id, packet.note
        info.previous = rt.receiver.previous_for(packet)
        if self._scene_block(rt) is not None:
            return
        subjects, why = rt.compliments.options(
            camera=info.category, note=packet.note, note_age_ms=rt.receiver.age_ms(packet),
            presence=self._scene_presence_now(), faces=int(getattr(state, "faces", 0) or 0),
            episode_open=False, previous=info.previous,
        )
        if subjects:
            info.offered = dict(subjects)
        elif why:
            self._scene_note("skip", schema=why, turn_index=index)

    def _scene_offer(self, rt: _SceneRuntime, info: _ReplyScene, extra: list[str]) -> None:
        """Review B1: the model is never invited to compliment; an offer turn carries a
        compliment built by code from the note (``SceneGuard.lead``), said with the reply."""
        from r1_lexy_compliment import compliment_lines, small_talk_enabled

        if not rt.compliments.enabled or rt.compliments.given:
            return
        if small_talk_enabled():
            return  # design v2 O9: no mid-reply compliment lead while the small talk is on
        blocked = self._scene_block(rt)
        if blocked is not None:
            if blocked != "off":
                self._scene_note("skip", schema=blocked)
            return
        found = self._scene_usable(rt, 60_000)
        state = self._sight_state()  # type: ignore[attr-defined]
        packet = None if found is None else found[0]
        age = None if found is None else found[1]
        previous = None if packet is None else rt.receiver.previous_for(packet)
        subjects, why = rt.compliments.options(
            camera=None, note=None if packet is None else packet.note, note_age_ms=age,
            presence=self._scene_presence_now(), faces=int(getattr(state, "faces", 0) or 0),
            episode_open=False, previous=previous, count=False,
        )
        if not subjects:
            if why:
                self._scene_note("skip", schema=why)
            return
        assert packet is not None
        choices = [(line, subject) for subject in subjects
                   for line in compliment_lines(subject, packet.note)]
        if not choices:
            self._scene_note("skip", schema="no_line")
            return
        info.unprompted = True
        info.offered = dict(subjects)
        info.lead, info.lead_subject = secrets.choice(choices)
        info.note_id, info.note, info.previous = packet.note_id, packet.note, previous
        info.episode_id = "cp-1"
        self._scene_note("offer", option_count=rt.compliments.offers + 1)

    # ------------------------------------------------------------------------- the guard

    @_contained("guard", None)
    def _scene_guard_for(self, reply: Any) -> SceneGuard | None:
        """``GuardContext.scene`` for one interviewer reply while the scene is active (every reply
        gets the forbidden list and the judge; facts and offers come from ``reply.scene``)."""
        rt = self._scene_active()
        if rt is None:
            return None
        info = getattr(reply, "scene", None)
        if not isinstance(info, _ReplyScene):
            info = None
        guard = SceneGuard(
            compliments=rt.compliments,
            scene_turn=bool(info and info.scene_turn),
            second_person=bool(info and info.second is not None),
            unprompted=bool(info and info.unprompted),
            offered=dict(info.offered) if info else {},
            note=info.note if info else None,
            previous=info.previous if info else None,
            block=lambda: self._scene_block(rt),
            presence=self._scene_presence_now,
            on_error=lambda exc: self._scene_fail("guard", exc),
            topic=info.category if info else None,
            # review B1 r3: once a compliment was recorded as given, a retried reply never
            # places its line again
            lead=info.lead if info and not rt.compliments.given else None,
            lead_subject=info.lead_subject if info else None,
        )
        if info is not None:
            info.guard = guard
        return guard

    def _scene_step_out_facts(self) -> str | None:
        """From ``_sight_line``: the mock-call step-out's note items, from a note already there
        (no look-now)."""
        rt = self._scene_active()
        if rt is None:
            return None
        rt.step_out_note_id = None
        try:
            found = self._scene_usable(rt, ANSWER_FRESH_MS)
            state = self._sight_state()  # type: ignore[attr-defined]
            if found is None or state is None or state.face != "present":
                return None
            packet = found[0]
            if packet.note is None or packet.note.get("confidence") != "high":
                return None
            rt.step_out_note_id = packet.note_id
            return facts_items(packet.note) or None
        except Exception as exc:  # noqa: BLE001
            self._scene_fail("step_out", exc)
            return None

    def _scene_step_out_line(self, state: Any) -> str | None:
        """Review B1 r2: the mock-call step-out while the scene is on is built by code: the
        answer from a fresh confident note, else the sight's own fixed line (no generation)."""
        from r1_lexy_compliment import answer_facts
        from r1_lexy_sight import STEP_OUT_FIXED

        rt = self._scene_active()
        if rt is None:
            return None
        try:
            fixed = STEP_OUT_FIXED[state.key]
            line = fixed[self._sight_fixed_turns % len(fixed)]  # type: ignore[attr-defined]
            if self._scene_step_out_facts() is None or state.key != "present":
                self._sight_fixed_turns += 1  # type: ignore[attr-defined]
                return line
            packet = rt.receiver.last_note
            note = packet.note if packet is not None else None
            facts = answer_facts(note, None, secrets.choice, two=False)
            if not facts:
                return line
            return f"Stepping out of the call for a second: yes, I can see you. {facts[0]} " \
                "Back to the call."
        except Exception as exc:  # noqa: BLE001 - review B1 r3 (M1): the sight's fixed line
            self._scene_fail("step_out_line", exc)
            return step_out_fixed(state, self)

    def _scene_step_out_ok(self, text: str) -> bool:
        """From ``_sight_vet_generated``: the generated step-out passes the scene checks."""
        rt = self._scene_active()
        if rt is None:
            return True
        try:
            packet = rt.receiver.last_note
            note = packet.note if packet is not None and packet.note_id == rt.step_out_note_id \
                else None
            return step_out_ok(text, note)
        except Exception as exc:  # noqa: BLE001 - a failed check speaks the fixed line
            self._scene_fail("step_out_ok", exc)
            return False

    @_contained("step_out_said")
    def _scene_step_out_said(self, source: str) -> None:
        rt = self._scene_active()
        if rt is not None:
            rt.step_out_source = "generated" if source == "generated" else "fixed"
            rt.pending_tag = (STEP_OUT_MARKER, _Tag(
                kind="step_out", source=rt.step_out_source, note_id=rt.step_out_note_id,
                episode_id=f"sc-{max(1, rt.scene_turns)}",
            ))

    # ------------------------------------------------------------------------- compliment looks

    @_contained("user_speaking")
    def _scene_user_speaking(self) -> None:
        """``_on_user_state_changed`` -> speaking: a fresh note for the opening compliment."""
        rt = self._scene_active()
        if rt is None:
            return
        rt.speaking_turns += 1
        if rt.again_handle is not None:
            rt.again_handle.cancel()
            rt.again_handle = None
        if not self._scene_compliment_look(rt, "start"):
            return
        turn = rt.speaking_turns

        def again() -> None:
            rt.again_handle = None
            if (
                self._scene is rt and rt.speaking_turns == turn
                and getattr(self, "_user_state", None) == "speaking"
            ):
                with contextlib.suppress(Exception):
                    self._scene_compliment_look(rt, "again")

        with contextlib.suppress(RuntimeError):
            rt.again_handle = asyncio.get_running_loop().call_later(rt.compliment_again_s, again)

    def _scene_compliment_look(self, rt: _SceneRuntime, why: str) -> bool:
        from r1_phases import R1Phase

        phase = self.machine.phase  # type: ignore[attr-defined]
        if phase not in (R1Phase.OPENING, R1Phase.ICEBREAKER):
            return False
        comp = rt.compliments
        newest = rt.receiver.newest
        if (
            not comp.enabled or comp.given or comp.offers >= comp.max_offers
            or rt.compliment_looks >= COMPLIMENT_LOOKS_MAX or newest is None
            or not newest.compliments
        ):
            return False
        if self._scene_usable(rt, COMPLIMENT_LOOK_AFTER_MS) is not None:
            return False
        session_id = self._scene_session_id()
        if session_id is None:
            return False
        rt.compliment_looks += 1
        body = {
            "session_id": session_id, "epoch": newest.epoch, "machine": newest.machine,
            "look_id": secrets.token_hex(6), "reason": "compliment",
        }
        self._scene_note("look", schema="compliment", rejection_reason=why,
                         option_count=rt.compliment_looks)
        task = asyncio.ensure_future(rt.looker(LOOK_PATH, body))
        rt.posts.add(task)
        task.add_done_callback(rt.posts.discard)
        return True

    # ------------------------------------------------------------------------- the second person

    def _scene_queue_ask(self, rt: _SceneRuntime, pkt: ScenePacket) -> None:
        appearance = str(pkt.second_person)
        if appearance in rt.asked or rt.asks >= ASKS_MAX or rt.ask is not None:
            return
        rt.ask = _Ask(appearance, pkt.note_id, pkt.received_at)
        self._scene_note("ask", schema="queued")
        self._wake()  # type: ignore[attr-defined]

    @_contained("m044")
    def _scene_integrity_line(self, rule: str) -> None:
        """From ``_integrity_intervene``: an M044 line started (the ask waits 60 s after one)."""
        rt = self._scene
        if rt is not None and rule in M044_RULES:
            rt.m044_at = self._clock()  # type: ignore[attr-defined]

    def _scene_ask_state(self, rt: _SceneRuntime) -> str:
        """``due``, ``wait`` (not yet, keep it), ``defer`` (the mock call) or ``stale``/``expired``
        (drop it)."""
        from r1_phases import SCENE_PHASES, R1Phase

        ask = rt.ask
        if ask is None:
            return "none"
        now = self._clock()  # type: ignore[attr-defined]
        phase = self.machine.phase  # type: ignore[attr-defined]
        if phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE, R1Phase.ROLEPLAY_EXIT):
            return "defer"
        if phase in (R1Phase.CLOSING, R1Phase.FINISHING, R1Phase.ABORTED):
            return "expired"
        if not ask.deferred and now - ask.received_at > ASK_FRESH_SECONDS:
            return "expired"
        state = self._sight_state()  # type: ignore[attr-defined]
        crowd = state is not None and state.face == "present" and int(state.faces or 0) >= 2
        if not crowd:
            return "stale" if ask.deferred else "wait"
        if phase not in SCENE_PHASES:  # ``r1_phases.SCENE_PHASES`` (the structured phases too)
            return "wait"
        if self._face_busy():  # type: ignore[attr-defined]
            return "wait"
        blocked = self._scene_ask_block(rt)
        if blocked is not None:
            return "wait"
        if rt.m044_at is not None and now - rt.m044_at < ASK_AFTER_M044_SECONDS:
            return "wait"
        return "due"

    def _scene_ask_block(self, rt: _SceneRuntime) -> str | None:
        """What blocks a compliment blocks the ask too (but not the compliment switch or the
        crowd, which is the point)."""
        face = getattr(self, "_face", None)
        if face is not None and (
            face.holding or face.tagged
            or (face.engine is not None and getattr(face.engine, "episode", None) is not None)
        ):
            return "face"
        if getattr(self, "_media_holding", False):
            return "media"
        integrity = getattr(self, "_integrity", None)
        if integrity is not None and (integrity.holding or integrity.active is not None):
            return "integrity"
        if getattr(self, "_ident", None) is not None and self._ident_blocks_scene():  # type: ignore[attr-defined]
            return "identity"  # IDENTITY hook (design v2 V1, V11): the second-person ask waits
        if self._stop_outcome() is not None:  # type: ignore[attr-defined]
            return "stopping"
        window = rt.window
        now = self._clock()  # type: ignore[attr-defined]
        if window is not None and now - window.opened_at > WINDOW_SECONDS:
            rt.window = window = None
        if window is not None:
            return "window"
        return None

    @_contained("ask_due", False)
    def _scene_ask_due(self) -> bool:
        """``_needs_attention``: an ask the driver must speak (or drop) now."""
        rt = self._scene
        if rt is None or rt.ask is None:
            return False
        state = self._scene_ask_state(rt)
        if state == "defer" and not rt.ask.deferred:
            rt.ask.deferred = True
            self._scene_note("ask", schema="deferred")
        return state in ("due", "stale", "expired")

    @_contained("ask_wake", None)
    def _scene_wake_in(self) -> float | None:
        """``_await_turn``: when a waiting ask may become due (its expiry or the M044 60 s)."""
        rt = self._scene
        if rt is None or rt.ask is None or rt.ask.deferred:
            return None
        now = self._clock()  # type: ignore[attr-defined]
        times = [rt.ask.received_at + ASK_FRESH_SECONDS - now]
        if rt.m044_at is not None:
            times.append(rt.m044_at + ASK_AFTER_M044_SECONDS - now)
        future = [t for t in times if t > 0]
        return max(0.05, min(future)) if future else 0.05

    @_contained("ask_speak", None)
    async def _scene_handle_attention(self) -> None:
        """``_handle_attention``, after the media hook: say a due ask (the ONLY path that does)."""
        from r1_tts import INTERVIEWER

        rt = self._scene
        if rt is None or rt.ask is None:
            return
        state = self._scene_ask_state(rt)
        if state in ("stale", "expired"):
            rt.ask = None
            self._scene_note("ask", schema=state)
            return
        if state != "due":
            return
        ask = rt.ask
        line, source = await self._scene_ask_line(rt)
        if self._scene is not rt or rt.ask is not ask:
            return
        if self._scene_ask_state(rt) != "due":
            return  # something changed while the line was made: the driver comes back to it
        rt.ask = None
        rt.asked.add(ask.appearance)
        rt.asks += 1
        rt.pending_tag = (ASK_MARKER, _Tag(
            kind="second_person_ask", source=source, note_id=ask.note_id,
            episode_id=f"sp-{ask.appearance}",
        ))
        self._scene_note("ask", schema="spoken", phase=source, option_count=rt.asks)
        try:
            await self._say_text(  # type: ignore[attr-defined]
                line, interruptible=False, marker=ASK_MARKER, voice=INTERVIEWER
            )
        finally:
            rt.pending_tag = None
            if self._scene is rt:
                opened = self._clock()  # type: ignore[attr-defined]
                rt.window = _Window(ask.appearance, ask.note_id, opened)
            self._restart_silence_window()  # type: ignore[attr-defined]

    async def _scene_ask_line(self, rt: _SceneRuntime) -> tuple[str, str]:
        """One fixed question, in turn (review pass 4: the ask is never model-written)."""
        from r1_lexy_compliment import SECOND_PERSON_FIXED

        return SECOND_PERSON_FIXED[rt.asks % len(SECOND_PERSON_FIXED)], "fixed"

    def _scene_guard_clean(self, line: str) -> bool:
        try:
            from r1_guard import StreamGuard

            ctx = self.engine.guard_context(  # type: ignore[attr-defined]
                "transition", mode="reply", turn=None
            )
            guard = StreamGuard(ctx)
            out = [*guard.feed(line), *guard.flush()]
            return not guard.result.hits and not guard.sight_hits and " ".join(out).strip() == line
        except Exception:  # noqa: BLE001 - unchecked is not clean
            return False

    # ------------------------------------------------------------------------- rows (S7) and keep

    @_contained("queued")
    def _scene_note_queued(self, handle: Any, marker: str) -> None:
        """``_start_text``: tag her ask and step-out lines (their rows are written later)."""
        rt = self._scene
        pending = None if rt is None else rt.pending_tag
        if pending is None or pending[0] != marker:
            return
        handle_id = getattr(handle, "id", None)
        if handle_id is not None:
            rt.tags[str(handle_id)] = pending[1]  # type: ignore[union-attr]
        rt.pending_tag = None  # type: ignore[union-attr]

    @_contained("bot_turn")
    def _scene_after_bot_turn(
        self, index: int | None, slot: Any, interrupted: bool, said: str
    ) -> None:
        """After a bot row is written (and after the face hook: face kinds win): its vision row.
        Precedence: second_person_ask > step_out > compliment > scene_answer."""
        from r1_lexy_compliment import subject_said

        rt = self._scene
        if rt is None or slot is None or not isinstance(index, int):
            return
        handle_id = getattr(getattr(slot, "handle", None), "id", None)
        tag = rt.tags.pop(str(handle_id), None) if handle_id is not None else None
        base: dict[str, Any] = {
            "flag_id": None, "transcript_turn_index": index,
            "spoken_at": self._scene_iso(rt.wall()), "interrupted": bool(interrupted),
            "speaker": "bot", "text": said[:TEXT_LIMIT],
        }
        if getattr(slot, "finished_at", None) is not None:
            played = round(float(getattr(slot, "played_seconds", 0.0) or 0.0) * 1000)
            base["played_ms"] = max(0, min(3_600_000, played))
        if tag is not None:
            row = {**base, "episode_id": tag.episode_id, "kind": tag.kind, "source": tag.source}
            if tag.note_id:
                row["note_id"] = tag.note_id
            if tag.subject:
                row["subject"] = tag.subject
            self._scene_record(row)
            return
        if getattr(slot, "source", None) != "generate_reply":
            return
        info = getattr(getattr(slot, "reply", None), "scene", None)
        if not isinstance(info, _ReplyScene):
            return
        if info.unprompted and info.offered and not info.counted:
            info.counted = True  # an offer is used only when the reply carrying it is said
            rt.compliments.offers += 1
        guard = info.guard
        spoken = [  # D8: a barge-in after the subject word still counts the compliment as given
            (s, subj) for s, subj in (guard.kept if guard else []) if subject_said(s, subj, said)
        ]
        if guard is not None and guard.reasons:
            self._scene_note("compliment", schema="dropped", option_count=len(guard.reasons))
            guard.reasons = []
        subject = None
        for _sentence, subj in spoken[:1]:
            subject = subj
            rt.compliments.record(subj, info.unprompted, info.note_id)
            self._scene_note("compliment", schema="kept",
                             phase="unprompted" if info.unprompted else "prompted")
        # review B1: built by code (a scene turn's whole answer, an offer turn's compliment)
        coded = info.scene_turn or info.second is not None or (
            info.unprompted and subject is not None
        )
        row = {**base, "source": "fixed" if coded else "generated"}
        if info.second is not None:
            row.update(episode_id=f"sp-{info.second.appearance}", kind="second_person_ask",
                       note_id=info.second.note_id)
        elif info.unprompted and subject is not None and info.note_id:
            row.update(episode_id="cp-1", kind="compliment", subject=subject,
                       note_id=info.note_id)
        elif info.scene_turn:
            row.update(episode_id=info.episode_id or "sc-0", kind="scene_answer")
            if info.note_id:
                row["note_id"] = info.note_id
            if subject is not None and info.note_id:
                row["subject"] = subject
        else:
            return
        self._scene_record(row)

    def _scene_session_id(self) -> str | None:
        from r1_meet_integrity import session_id_of_room

        room = getattr(getattr(self, "ctx", None), "room", None)
        return session_id_of_room(getattr(room, "name", None))

    @staticmethod
    def _scene_iso(seconds: float) -> str:
        from r1_meet_integrity import iso_ms

        return str(iso_ms(seconds))

    # ------------------------------------------------------------------------- the small talk (O3-O5)

    def _scene_small_talk_look(self) -> asyncio.Future[Any] | None:
        """O3: a look-now note requested as the small-talk question starts (None: no scene, no
        packet to ask with, or a look already under way).  Never raises."""
        try:
            rt = self._scene_active()
            if rt is None or rt.look_id is not None:
                return None
            newest = rt.receiver.newest
            if newest is None:
                return None
            started = self._clock()  # type: ignore[attr-defined]
            return asyncio.ensure_future(self._scene_look(rt, newest, None, started, "compliment"))
        except Exception as exc:  # noqa: BLE001 - the small talk goes on without a note
            self._scene_fail("small_talk_look", exc)
            return None

    async def _scene_small_talk_compliment(
        self, look: asyncio.Future[Any] | None, wait_s: float
    ) -> str | None:
        """O5: one code-built compliment for the small-talk acknowledgement, or None.  Waits at most
        ``wait_s`` for the look-now; needs a confident note at most 10 s old, ``_scene_block``'s
        leave (identity included), a subject from the fixed ranking and no compliment given yet.
        The ``compliment`` row is tagged for the line ``SMALL_TALK_ACK_MARKER``.  Never raises."""
        from r1_lexy_compliment import FRESH_MS, compliment_lines, rank_subjects, ranked_pick
        from r1_script import SMALL_TALK_ACK_MARKER

        try:
            if look is not None and not look.done():
                with contextlib.suppress(asyncio.TimeoutError, Exception):
                    await asyncio.wait_for(asyncio.shield(look), max(0.0, wait_s))
            rt = self._scene_active()
            if rt is None or not rt.compliments.enabled or rt.compliments.given:
                return None
            blocked = self._scene_block(rt)
            if blocked is not None:
                if blocked != "off":
                    self._scene_note("skip", schema=blocked, phase="small_talk")
                return None
            found = self._scene_usable(rt, FRESH_MS)
            if found is None or (found[0].note or {}).get("confidence") != "high":
                self._scene_note("skip", schema="no_note", phase="small_talk")
                return None
            packet, age = found
            state = self._sight_state()  # type: ignore[attr-defined]
            previous = rt.receiver.previous_for(packet)
            subjects, why = rt.compliments.options(
                camera=None, note=packet.note, note_age_ms=age,
                presence=self._scene_presence_now(), faces=int(getattr(state, "faces", 0) or 0),
                episode_open=False, previous=previous, count=False,
            )
            if not subjects:
                if why:
                    self._scene_note("skip", schema=why, phase="small_talk")
                return None
            for subject in rank_subjects(subjects):
                lines = compliment_lines(subject, packet.note)
                if not lines:
                    continue
                line = ranked_pick(lines, f"{packet.note_id}:{subject}")
                said, kept, _why = rt.compliments.judge(
                    line, offered=subjects, note=packet.note, unprompted=True,
                    presence=self._scene_presence_now(), episode_open=False, taken=False,
                    previous=previous,
                )
                if said != line or kept != subject:
                    continue
                rt.compliments.offers += 1
                rt.small_talk_pick = (subject, packet.note_id)  # given when spoken (_said)
                rt.pending_tag = (SMALL_TALK_ACK_MARKER, _Tag(
                    kind="compliment", source="fixed", note_id=packet.note_id, episode_id="cp-1",
                    subject=subject,
                ))
                self._scene_note("compliment", schema="kept", phase="small_talk")
                return line
            self._scene_note("skip", schema="no_line", phase="small_talk")
            return None
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - the acknowledgement is said without it
            self._scene_fail("small_talk", exc)
            return None

    def _scene_small_talk_said(self) -> None:
        """O5: the acknowledgement with the compliment has been spoken: the compliment is given
        (one per interview).  Never raises."""
        try:
            rt = self._scene
            pick = None if rt is None else rt.small_talk_pick
            if rt is None or pick is None:
                return
            rt.small_talk_pick = None
            if not rt.compliments.given:
                rt.compliments.record(pick[0], True, pick[1])
        except Exception as exc:  # noqa: BLE001
            self._scene_fail("small_talk", exc)

    def _scene_record(self, row: dict[str, Any]) -> None:
        """Post one row in the background (never awaited), once per (speaker, turn), then keep
        the note it used."""
        rt = self._scene
        if rt is None:
            return
        session_id = self._scene_session_id()
        if session_id is None:
            self._scene_note("row", warn=True, schema="no_session")
            return
        if not self._claim_utterance_key(row):  # type: ignore[attr-defined]
            self._scene_note("row", schema="duplicate")
            return
        note_id = row.get("note_id")
        body = {"session_id": session_id, "rows": [row]}
        with contextlib.suppress(RuntimeError):
            task = asyncio.ensure_future(self._scene_deliver(rt, body, note_id))
            rt.posts.add(task)
            task.add_done_callback(rt.posts.discard)

    async def _scene_deliver(
        self, rt: _SceneRuntime, body: Mapping[str, Any], note_id: Any
    ) -> None:
        from r1_face_episode import retry_post, stored_rows

        status: int | None = None
        word = "network"
        attempts = 1 + len(rt.retry_delays)
        try:
            for attempt in range(attempts):
                try:
                    status, word = await rt.poster(body)
                except Exception:  # noqa: BLE001 - a record never reaches the interview
                    status, word = None, "network"
                if status == 200:
                    stored = stored_rows(body.get("rows"), word)  # "partial": older kinds only
                    self._note_integrity_stored(stored)  # type: ignore[attr-defined]
                    self._scene_note("row", schema="posted", option_count=attempt + 1)
                    break
                if not retry_post(status, word) or attempt + 1 >= attempts:
                    meta: dict[str, Any] = {"schema": word if status is None else "status"}
                    if status is not None:
                        meta["http_status"] = status
                    self._scene_note("row", warn=True, **meta)
                    break
                await asyncio.sleep(rt.retry_delays[attempt])
        finally:
            if isinstance(note_id, str) and note_id not in rt.kept_notes:
                rt.kept_notes.add(note_id)
                await self._scene_keep(rt, note_id)

    async def _scene_keep(self, rt: _SceneRuntime, note_id: str) -> None:
        newest = rt.receiver.newest
        session_id = self._scene_session_id()
        if newest is None or session_id is None:
            return
        # review m2: the kept note's own epoch and machine (a watcher restart moves the newest)
        epoch, machine = rt.receiver.origins.get(note_id, (newest.epoch, newest.machine))
        status, data = await rt.looker(KEEP_PATH, {
            "session_id": session_id, "epoch": epoch, "machine": machine, "note_id": note_id,
        })
        outcome = "kept" if status == 200 and data.get("asked") is True else "not_kept"
        self._scene_note("keep", schema=outcome)

    # ------------------------------------------------------------------------- the close

    @_contained("close")
    def _scene_close(self) -> None:
        """``_begin_exit``: no more asks or looks; posts in flight finish on their own."""
        rt = self._scene
        if rt is None:
            return
        if rt.again_handle is not None:
            rt.again_handle.cancel()
            rt.again_handle = None
        rt.ask = None
        rt.window = None
        if rt.look_event is not None:
            rt.look_event.set()
        comp = rt.compliments
        self._scene_note("summary", schema="packets", option_count=rt.receiver.accepted)
        self._scene_note("summary", schema="rejected", option_count=rt.receiver.rejected)
        self._scene_note("summary", schema="compliments", option_count=len(comp.given))
        self._scene_note("summary", schema="asks", option_count=rt.asks)


__all__ = [
    "ANSWER_FRESH_MS", "ASKS_MAX", "ASK_AFTER_M044_SECONDS", "ASK_FRESH_SECONDS", "ASK_MARKER",
    "COMPLIMENT_LOOKS_MAX", "COMPLIMENT_LOOK_AFTER_MS", "ENUMS", "HELD_MAX_WORDS", "KEEP_PATH",
    "LISTS", "LOOK_PATH", "LOOK_WAIT_SECONDS", "NOTE_NONE", "RELAY_MS", "SCENE_TOPIC",
    "SUBJECTS", "SceneGuard", "SceneMixin", "SceneReceiver", "WINDOW_SECONDS",
    "compliments_enabled", "facts_items", "facts_line", "parse_scene_packet", "scene_enabled",
    "step_out_ok", "validate_note",
]
