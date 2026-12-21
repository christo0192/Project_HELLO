"""Slice 1, "Lexy tells the truth about the camera" (R1 Google Meet rounds only).

The integrity watcher sees the candidate's camera; the API relays its presence state to this worker
as a server data packet on topic ``r1presence`` (no sending participant). With it Lexy answers
"can you see me?" from the live check in every phase, the mock call included, and never says
"audio only" or claims to see (or not see) the candidate against the check.

Master switch ``R1_LEXY_SIGHT``: unset, blank, ``off`` or anything else = OFF (the default), and the
interview is byte-for-byte what it was; ``on`` = this module runs. Even then nothing changes until
the first valid packet arrives (a booking outside ``R1_LEXY_CAMERA_TRUTH`` never sends one).

Nothing here speaks on its own: no face-missing lines, no change to integrity interventions, caps,
clocks or scoring. Lexy speaks about the camera only when the candidate asks.

The phone flow never imports this module (it is loaded by ``r1_session`` and ``r1_guard``, which
only R1 rooms load).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, replace
from typing import Any

SIGHT_TOPIC = "r1presence"
#: no packet for this long = the state is unknown (the watcher heartbeats every 5 s)
SIGHT_STALE_SECONDS = 12.0
#: a heartbeat later than this is logged as a gap (closed label, the number in seconds)
SIGHT_GAP_LOG_SECONDS = 7.0
#: the step-out sentence must be generated within this, else a fixed line is spoken
SIGHT_STEP_OUT_DEADLINE_SECONDS = 2.5
SIGHT_MAX_PACKET_BYTES = 512
SIGHT_CLAUSE_MAX_WORDS = 15
SIGHT_STEP_OUT_MAX_WORDS = 30

FACES = ("present", "absent", "unknown")
VIDEOS = ("on", "stalled", "unknown")
WHYS = ("ok", "speaker_view", "lag", "stalled")


def sight_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """``R1_LEXY_SIGHT`` is exactly ``on`` (trimmed, any case); anything else is off."""
    source = os.environ if environ is None else environ
    raw = source.get("R1_LEXY_SIGHT")
    return isinstance(raw, str) and raw.strip().lower() == "on"


# ----------------------------------------------------------------------------- the state


@dataclass(frozen=True)
class SightState:
    face: str
    faces: int
    video: str
    why: str
    #: design v2 V11: ``mismatch`` | ``someone`` while an identity face episode makes the plain
    #: answer untrue (set only by ``SightMixin._sight_answer_state``); None = today's keys
    identity: str | None = None

    @property
    def key(self) -> str:
        """present | absent | stalled | unknown: the one word every answer is chosen by."""
        if self.identity is not None:
            return self.identity
        if self.face == "present":
            return "present"
        if self.face == "absent":
            return "absent"
        if self.video == "stalled":
            return "stalled"
        return "unknown"


UNKNOWN_STATE = SightState("unknown", 0, "unknown", "ok")


#: Optional fields PR 3 adds when ``R1_LEXY_FACE_EVERY_TIME`` is effective for the booking; a packet
#: carries them or not (both are accepted), and a malformed one is dropped while the packet is kept.
FACE_MODES = ("log", "say")
_EPISODE_RE = re.compile(r"^[0-9]{1,6}-[0-9]{1,6}$")
_MACHINE_RE = re.compile(r"^[a-z0-9]{1,32}$")
_BASE_KEYS = frozenset({"v", "kind", "epoch", "seq", "face", "faces", "video", "why", "absent_ms"})
_OPTIONAL_KEYS = frozenset({"face_mode", "episode", "machine", "identity"})

#: design v2 section 0.1 and 0.4: the relayed ``identity`` object (closed words and integers only)
IDENTITY_FACE = ("ok", "mismatch", "unknown")
IDENTITY_VOICE = ("ok", "mismatch", "unknown", "enrolling")
IDENTITY_LIPS = ("ok", "still", "unknown")
IDENTITY_TMPL = ("off", "collecting", "locked", "late")
IDENTITY_MODES = ("off", "log", "say")
IDENTITY_MAX_BYTES = 220
_IDENTITY_KEYS = frozenset({"v", "face", "voice", "lips", "tmpl", "fe", "ve", "le", "vn", "ln", "modes"})
_IDENTITY_MODE_KEYS = frozenset({"face", "voice", "lips"})


@dataclass(frozen=True)
class IdentityPacket:
    """The relayed ``identity`` object (design v2 section 0.1 plus the API's ``modes``)."""

    face: str
    voice: str
    lips: str
    tmpl: str
    fe: int
    ve: int
    le: int
    vn: int
    ln: int
    modes: Mapping[str, str]


def parse_identity(value: Any) -> IdentityPacket | None:
    """The strict reading of ``identity``: any unknown key, missing key or bad value = None."""
    if not isinstance(value, dict) or set(value) != _IDENTITY_KEYS:
        return None
    try:
        size = len(json.dumps(value, separators=(",", ":")).encode("utf-8"))
    except (TypeError, ValueError):
        return None
    if size > IDENTITY_MAX_BYTES:
        return None
    version = value.get("v")
    if type(version) is not int or version != 1:
        return None

    def count(raw: Any, high: int) -> int | None:
        if isinstance(raw, bool) or not isinstance(raw, int) or not 0 <= raw <= high:
            return None
        return raw

    face, voice, lips, tmpl = value["face"], value["voice"], value["lips"], value["tmpl"]
    if face not in IDENTITY_FACE or voice not in IDENTITY_VOICE:
        return None
    if lips not in IDENTITY_LIPS or tmpl not in IDENTITY_TMPL:
        return None
    numbers = [count(value[key], 999_999) for key in ("fe", "ve", "le")]
    numbers += [count(value[key], 65_535) for key in ("vn", "ln")]
    if any(number is None for number in numbers):
        return None
    modes = value["modes"]
    if not isinstance(modes, dict) or set(modes) != _IDENTITY_MODE_KEYS:
        return None
    if any(modes[key] not in IDENTITY_MODES for key in _IDENTITY_MODE_KEYS):
        return None
    fe, ve, le, vn, ln = (int(number) for number in numbers if number is not None)
    return IdentityPacket(
        face, voice, lips, tmpl, fe, ve, le, vn, ln,
        {key: str(modes[key]) for key in ("face", "voice", "lips")},
    )


@dataclass(frozen=True)
class PresenceExtras:
    """What a packet carries besides the state (``face_mode``/``episode``/``machine`` None when
    absent or malformed; ``dropped`` counts the malformed ones)."""

    epoch: int
    seq: int
    absent_ms: int
    face_mode: str | None = None
    episode: str | None = None
    machine: str | None = None
    dropped: int = 0
    #: the relayed ``identity`` (None when absent or invalid; an invalid one counts in ``dropped``)
    identity: IdentityPacket | None = None


def parse_presence(data: Any) -> tuple[int, int, SightState] | None:
    """``(epoch, seq, state)`` of a pinned ``{"v": 1, "kind": "presence", ...}`` payload, or None."""
    parsed = parse_presence_packet(data)
    return None if parsed is None else (parsed[0], parsed[1], parsed[2])


def parse_presence_packet(data: Any) -> tuple[int, int, SightState, PresenceExtras] | None:
    """``parse_presence`` plus the optional fields (``PresenceExtras``), or None."""
    if isinstance(data, (bytes, bytearray, memoryview)):
        raw = bytes(data)
        if len(raw) > SIGHT_MAX_PACKET_BYTES:
            return None
        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
    else:
        return None
    if not isinstance(body, dict) or body.get("kind") != "presence":
        return None
    version = body.get("v")
    if type(version) is not int or version != 1:  # the integer 1 only (not True, not 1.0)
        return None
    # Every known key is checked strictly; a key this worker does not know is ignored, so the
    # API may add fields before every voice worker is updated.
    if not _BASE_KEYS <= set(body):
        return None

    def whole(value: Any, low: int, high: int) -> int | None:
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            return None
        return value

    epoch = whole(body.get("epoch"), 1, 1_000_000)
    seq = whole(body.get("seq"), 1, 2_000_000_000)
    faces = whole(body.get("faces"), 0, 32)
    absent = whole(body.get("absent_ms"), 0, 86_400_000)
    face, video, why = body.get("face"), body.get("video"), body.get("why")
    if epoch is None or seq is None or faces is None or absent is None:
        return None
    if face not in FACES or video not in VIDEOS or why not in WHYS:
        return None
    dropped = 0
    mode = body.get("face_mode")
    if mode is not None and mode not in FACE_MODES:
        mode, dropped = None, dropped + 1
    episode = body.get("episode")
    if episode is not None and not (isinstance(episode, str) and _EPISODE_RE.match(episode)):
        episode, dropped = None, dropped + 1
    machine = body.get("machine")
    if machine is not None and not (isinstance(machine, str) and _MACHINE_RE.match(machine)):
        machine, dropped = None, dropped + 1
    identity_raw = body.get("identity")
    identity = None
    if identity_raw is not None:
        identity = parse_identity(identity_raw)
        if identity is None:
            dropped += 1
    extras = PresenceExtras(epoch, seq, absent, mode, episode, machine, dropped, identity)
    return epoch, seq, SightState(face, faces, video, why), extras


class PresenceReceiver:
    """Ordered by ``(epoch, seq)``; stamped with THIS worker's receive time (never the sender's)."""

    def __init__(self, clock: Callable[[], float]) -> None:
        self._clock = clock
        self._last: tuple[int, int] | None = None
        self._state: SightState | None = None
        self._received_at: float | None = None
        self.accepted = 0
        self.rejected = 0
        self._stale_noted = False
        #: the optional fields of the last accepted packet (``PresenceExtras``), None before one
        self.extras: PresenceExtras | None = None

    @property
    def active(self) -> bool:
        """True from the first valid packet on (the feature does nothing before it)."""
        return self._state is not None

    def accept(self, data: Any) -> tuple[str, SightState | None, float | None]:
        """``(outcome, previous state, receive gap in seconds)``; outcome ``first``, ``change``,
        ``same``, ``payload`` or ``order``."""
        parsed = parse_presence_packet(data)
        if parsed is None:
            self.rejected += 1
            return "payload", None, None
        epoch, seq, state, extras = parsed
        if self._last is not None and (epoch, seq) <= self._last:
            self.rejected += 1
            return "order", None, None
        now = self._clock()
        gap = None if self._received_at is None else max(0.0, now - self._received_at)
        previous = self.current()
        self._last = (epoch, seq)
        self._received_at = now
        self.extras = extras
        first = self._state is None
        self._state = state
        self._stale_noted = False
        self.accepted += 1
        if first:
            return "first", None, None
        return ("same" if previous == state else "change"), previous, gap

    def current(self) -> SightState | None:
        """None before the first packet; unknown once no packet came for 12 s."""
        if self._state is None or self._received_at is None:
            return None
        if self._clock() - self._received_at > SIGHT_STALE_SECONDS:
            return UNKNOWN_STATE
        return self._state

    def take_stale_note(self) -> bool:
        """True once per silence: the state just went unknown for lack of packets."""
        if self._state is None or self._received_at is None or self._stale_noted:
            return False
        if self._clock() - self._received_at > SIGHT_STALE_SECONDS:
            self._stale_noted = True
            return True
        return False


# ----------------------------------------------------------------------------- the question


def _norm(text: str) -> str:
    text = text.replace("’", "'").replace("‘", "'").lower()
    return re.sub(r"\s+", " ", text).strip()


_OBJ = r"(?:me|my face|my camera|my video|my webcam|my cam)"
_SEE = r"(?:see|seem|seeing|sea|c)"
# "can / could / do / are you (able to) see(ing) | get(ting) me | my face | my camera | my video"
_ASK_SEE = re.compile(
    r"\b(?:can|could|do|are|cannot)\s+you\s+(?:actually\s+|still\s+|now\s+|even\s+|really\s+|properly\s+)?"
    r"(?:(?:be\s+)?able\s+to\s+)?" + _SEE + r"\s+" + _OBJ + r"\b(?P<rest>.*)$"
)
_ASK_GET = re.compile(
    r"\b(?:can|could|are|do)\s+you\s+(?:(?:be\s+)?able\s+to\s+)?(?:get|getting|receive|receiving)\s+"
    r"(?:my\s+(?:video|camera|face|webcam|cam|feed)|me\s+on\s+(?:video|camera))\b(?P<rest>.*)$"
)
# "you can see me, right?" / "you are able to see me?" (a tag or a question mark makes it a question)
_TAG_SEE = re.compile(
    r"\byou\s+(?:can|could|are\s+able\s+to|are\s+seeing|are\s+getting)\s+(?:still\s+)?(?:" + _SEE + r"\s+)?"
    + _OBJ + r"\b(?P<rest>.*)$"
)
_AS_YOU_CAN_SEE = re.compile(r"\bas\s+you\s+can\s+see\b")
_CAMERA_STATE = (
    r"(?:on|working|showing|visible|coming\s+through|coming|reaching\s+you|going\s+through|clear|okay|ok|fine|"
    r"turned\s+on|showing\s+up)"
)
# "is my camera | video | face on | working | showing | visible | coming", "is the camera working"
# (never the name plus a camera word alone: "Lexy, our course has video lessons, is that okay?")
_IS_MY = re.compile(
    r"\bis\s+(?:my\s+(?:camera|video|face|webcam|cam)\s+" + _CAMERA_STATE
    + r"|the\s+camera\s+(?:working|on))\b(?P<rest>.*)$"
)
# "my video is visible?" (a question by its question mark or a tag)
_MY_IS = re.compile(
    r"^(?:\W*(?:hello|hi|lexy|ma'?am|sir|sorry|okay|ok)\b)*\W*my\s+(?:camera|video|face|webcam|cam)\s+is\s+"
    + _CAMERA_STATE + r"\b(?P<rest>.*)$"
)
# "am I visible | on camera | in frame | in view"
_AM_I = re.compile(
    r"\bam\s+i\s+(?:visible|on\s+camera|on\s+video|on\s+screen|in\s+(?:the\s+)?frame|in\s+view|showing|"
    r"coming\s+on\s+(?:video|camera|screen))\b(?P<rest>.*)$"
)
_TAGS = re.compile(r"(?:,\s*|\s+)(?:right|yeah|yes|correct|okay|ok|no|na|yeah\?)\s*\??\s*$")
# What may follow the question and keep it about the camera NOW: fillers only ("can you see me
# now, Lexy?"), or where the camera shows them ("on your screen").  "Can you see me in that role?",
# "... at the office tomorrow?" and "do you see my video on the course page?" are not camera
# questions: in the mock call a missed one falls back to today's path, a false one cuts a selling turn.
_FILLER = re.compile(
    r"(?:[\s,.!?;:\-]+|(?:right\s+now|now|properly|clearly|okay|ok|alright|all\s+right|right|lexy|please|"
    r"at\s+all|yet|well|fine|ma'?am|sir|or\s+not|or\s+no|or\s+off|or\s+on|still|too|to\s+you|yeah|yes|correct|"
    r"na|hello|even|actually|really|on\s+(?:your|the|my)\s+(?:screen|side|end)|on\s+(?:screen|camera|video)|"
    r"in\s+(?:the\s+)?(?:frame|view))\b)"
)


def _clauses(text: str) -> list[str]:
    return [part.strip() for part in re.split(r"(?<=[.?!;])\s+|\n", text) if part.strip()]


def _words(clause: str) -> int:
    return len(re.findall(r"[a-z0-9']+", clause))


def _follower_ok(rest: str) -> bool:
    """The words after the question: nothing but fillers.  "can you see me, Meera?" (in role, to
    the learner), "can you see me helping you" and "can you see me on Monday" are not."""
    position = 0
    while position < len(rest):
        match = _FILLER.match(rest, position)
        if match is None or match.end() == position:
            return False
        position = match.end()
    return True


def is_camera_question(text: str) -> bool:
    """A committed candidate turn that asks whether Lexy can see them NOW (unit-tested both ways)."""
    if not text or not text.strip():
        return False
    for clause in _clauses(_claim_text(text)):
        if _words(clause) > SIGHT_CLAUSE_MAX_WORDS:
            continue
        asked = clause.endswith("?")
        for pattern in (_ASK_SEE, _ASK_GET, _IS_MY, _AM_I):
            match = pattern.search(clause)
            if match is not None and _follower_ok(match.group("rest")):
                return True
        for pattern in (_TAG_SEE, _MY_IS):
            match = pattern.search(clause)
            if (
                match is not None
                and not _AS_YOU_CAN_SEE.search(clause)
                and (asked or _TAGS.search(clause))
                and _follower_ok(match.group("rest"))
            ):
                return True
    return False


# ----------------------------------------------------------------------------- what she says


def facts_block(state: SightState) -> str:
    """The UNDATED facts added to the reply note of a camera turn (never to any other turn)."""
    if state.identity is not None:  # design v2 V11: the fixed truth only (the guard enforces it)
        return (
            f"[camera check: {state.identity}] The candidate asked about the camera: answer with "
            f"exactly this sentence and nothing about how they look: \"{TRUTH[state.identity]}\""
        )
    return (
        f"[camera check: face={state.face}; faces={state.faces}; video={state.video}] "
        "The candidate asked about the camera: answer only from this check, in one short sentence "
        "(present = you can see them; absent = you can't see their face right now; video stalled = "
        "their video isn't reaching you, but you can hear them; unknown = you can't check the "
        "camera right now, but you can hear them). Never say the call is audio only."
    )


TRUTH = {
    "present": "I can see you on camera.",
    "absent": "I can't see your face on camera right now.",
    "stalled": "Your video isn't reaching me right now, but I can hear you fine.",
    "unknown": "I can't check the camera right now, but I can hear you fine.",
    # design v2 V11: while a wrong-face episode is open she never says "yes, I can see you"
    "mismatch": "I can see someone on camera, but I'm not sure it's the same person who started the interview.",
    "someone": "I can see someone on camera.",
}


def truth_sentence(state: SightState | None) -> str:
    return TRUTH[(state or UNKNOWN_STATE).key]


#: the mock-call step-out when the generated sentence is late or fails: 3 variants per state
STEP_OUT_FIXED = {
    "present": (
        "Stepping out of the call for a second: yes, I can see you on camera. Back to it.",
        "Quick answer before we go on: I can see you fine on camera. Let's carry on.",
        "Just to answer that: yes, you're on camera and I can see you. Back to the call.",
    ),
    "absent": (
        "Stepping out of the call for a second: I can't see your face on camera right now. Back to it.",
        "Quick answer before we go on: your face isn't showing on camera at the moment. Let's carry on.",
        "Just to answer that: I can't see your face right now, so you may want to check your camera. Back to the call.",
    ),
    "stalled": (
        "Stepping out of the call for a second: your video isn't reaching me right now, but I can hear you fine. Back to it.",
        "Quick answer before we go on: your video seems stuck on my side, but I can hear you clearly. Let's carry on.",
        "Just to answer that: your video isn't coming through right now, though your voice is. Back to the call.",
    ),
    "unknown": (
        "Stepping out of the call for a second: I can't check the camera right now, but I can hear you fine. Back to it.",
        "Quick answer before we go on: I can't check your camera at the moment, but I hear you clearly. Let's carry on.",
        "Just to answer that: I can't check the camera right now, but your voice comes through fine. Back to the call.",
    ),
    "mismatch": (
        "Stepping out of the call for a second: I can see someone on camera, but I'm not sure it's the same person who started the interview. Back to it.",
        "Quick answer before we go on: I can see someone on camera, but I'm not sure it's the same person who started the interview. Let's carry on.",
        "Just to answer that: I can see someone on camera, but I'm not sure it's the same person who started the interview. Back to the call.",
    ),
    "someone": (
        "Stepping out of the call for a second: I can see someone on camera. Back to it.",
        "Quick answer before we go on: I can see someone on camera. Let's carry on.",
        "Just to answer that: I can see someone on camera. Back to the call.",
    ),
}

#: the keys whose answer is fixed text only (no generated step-out, no scene note)
IDENTITY_TRUTH_KEYS = ("mismatch", "someone")


def step_out_messages(state: SightState, note: str | None = None) -> list[dict[str, str]]:
    """The prompt of the one step-out sentence (her own model, her own words).  ``note``: a fresh
    scene note's items (``r1_lexy_scene``), when one is already there."""
    messages = _step_out_messages(state)
    if note:
        messages[0]["content"] = messages[0]["content"].replace(
            "Say nothing about how they look.",
            f"[scene note: {note}] If they asked about how they look or what is around them, "
            "answer only from this note, plainly, with no compliment; never mention skin, age, "
            "gender, ethnicity, weight, body shape or anyone else.",
        )
    return messages


def _step_out_messages(state: SightState) -> list[dict[str, str]]:
    return [
        {
            "role": "system",
            "content": (
                "You are Lexy, the interviewer. The candidate is in a mock sales call with a learner "
                "and has just asked you whether you can see them on camera. Step out of the mock call "
                "for a moment and answer in ONE short sentence (at most 20 words), in your own warm, "
                "plain words, using ONLY this camera check, then say you are going back to the call "
                "in the same sentence.\n"
                f"[camera check: face={state.face}; faces={state.faces}; video={state.video}]\n"
                "present = you can see them. absent = you cannot see their face right now. video "
                "stalled = their video is not reaching you, but you can hear them. unknown = you "
                "cannot check the camera right now, but you can hear them. Never say audio only. "
                "Say nothing about how they look. Reply with the sentence only."
            ),
        },
        {"role": "user", "content": "Can you see me?"},
    ]


# ----------------------------------------------------------------------------- the output guard


@dataclass(frozen=True)
class SightGuard:
    """What the output guard needs (``GuardContext.sight``; None = the rules are off)."""

    state_key: str
    camera_turn: bool

    @property
    def truth(self) -> str:
        return TRUTH[self.state_key]


_AUDIO_ONLY = re.compile(
    r"\baudio[\s-]*only\b|\bonly\s+(?:have\s+|got\s+|get\s+|hear\s+)?(?:your\s+|the\s+)?audio\b|"
    r"\bjust\s+(?:have\s+)?(?:the\s+|your\s+)?audio\b|\bvoice[\s-]*only\b|\baudio\s+call\b|"
    r"\b(?:this|it)(?:'s|\s+is)\s+(?:just\s+)?(?:an?\s+)?audio\b"
)
#: contractions spelt out before the claim families are matched ("i'm" -> "i am", "can't" -> "cannot")
_CONTRACTIONS = (
    (r"\bcan'?t\b", "cannot"), (r"\bcan not\b", "cannot"), (r"\bwon'?t\b", "will not"),
    (r"\bi'?m\b", "i am"), (r"\byou'?re\b", "you are"), (r"\bdon'?t\b", "do not"),
    (r"\bdoesn'?t\b", "does not"), (r"\bisn'?t\b", "is not"), (r"\baren'?t\b", "are not"),
    (r"\bcouldn'?t\b", "could not"), (r"\bwasn'?t\b", "was not"), (r"\bhaven'?t\b", "have not"),
    (r"\b(\w+)n't\b", r"\1 not"), (r"\b(camera|video|webcam|cam|face|feed|it|that)'s\b", r"\1 is"),
    (r"\b(i|you|we)'ve\b", r"\1 have"), (r"\b(i|you|we)'ll\b", r"\1 will"), (r"\b(i|you|we)'d\b", r"\1 would"),
)


def _claim_text(sentence: str) -> str:
    """The sentence as the claim families read it: lowercase, plain apostrophes, contractions
    spelt out, one space between words."""
    text = _norm(sentence)
    for pattern, spelt in _CONTRACTIONS:
        text = re.sub(pattern, spelt, text)
    return re.sub(r"\s+", " ", text).strip()


_ADV = (
    r"(?:(?:really|clearly|still|now|definitely|actually|also|just|totally|fully|even|quite|so|"
    r"easily|properly)\s+)*"
)
# "you" or the candidate's own face / camera / video: never "the picture" ("i get the picture")
_THEM = r"(?:you|your\s+(?:face|camera|video|webcam|cam|feed))"
_LOOK_AT = r"(?:see|seeing|view|viewing|make\s+out|spot)"
# Words that may trail a claim ("i can see you clearly now.")
_TAIL = (
    r"(?:right\s+now|now|clearly|fine|very\s+well|well|perfectly|properly|just\s+fine|"
    r"on\s+(?:camera|video|screen|my\s+screen|my\s+side|my\s+end)|okay|ok|at\s+all|anymore|"
    r"any\s+more|at\s+the\s+moment|yet|either|too|in\s+(?:the\s+)?frame|in\s+view|really|though)"
)
# A claim ends at the sentence end or a punctuation mark, with only trailing words between, so
# "i can see you clearly have done your homework", "i can see you are ready", "i can see you in
# a data role" and "i see you there" are never claims.
_AFTER = r"(?=(?:\s*,?\s*" + _TAIL + r"\b)*\s*(?:$|[.!?,;:]))"
# Positive claims: "i (can | am able to | do | could) (clearly) see / view / make out you | your
# face", and without the "i" only after a modal ("yes, can see you"; never "see you!", a goodbye)
_SEES = re.compile(
    r"(?:\bi\s+" + _ADV + r"(?:(?:can|could|do|am\s+able\s+to|am)\s+)?"
    r"|(?:^|[,;:!.]\s*)(?:(?:yes|yeah|yep|sure)\s*,?\s*)?(?:can|am\s+able\s+to|able\s+to)\s+)"
    + _ADV + _LOOK_AT + r"\s+" + _ADV + _THEM + _AFTER
)
_HAVE = re.compile(
    r"\bi\s+" + _ADV + r"(?:have|have\s+got|got|am\s+getting|am\s+receiving|can\s+get|get)\s+"
    r"your\s+(?:video|camera|feed)" + _AFTER
)
# Negative claims: "i cannot / am not able to / am unable to / do not / am not see(ing) you"
_SEES_NOT = re.compile(
    r"\b(?:cannot|could\s+not|do\s+not|does\s+not|not\s+able\s+to|unable\s+to|not|never)\s+" + _ADV
    + r"(?:be\s+able\s+to\s+)?" + _ADV + _LOOK_AT + r"\s+" + _ADV
    + r"(?:" + _THEM + r"|any\s+video)" + _AFTER
)
_HAVE_NOT = re.compile(
    r"\bi\s+(?:do\s+not|cannot|am\s+not|have\s+not)\s+" + _ADV
    + r"(?:have|got|get|getting|receive|receiving)\s+(?:your|any)\s+(?:video|camera|feed)\b"
    r"|\bi\s+have\s+no\s+(?:video|feed)\s+(?:of|from)\s+you\b"
)
# "you are visible / on camera / in frame" ("coming through" is about the voice as often as not:
# it counts only next to the video or camera, ``_CAMERA_IS``)
_PLACES = (
    r"(?:visible|on\s+(?:camera|video|screen|my\s+screen)|in\s+(?:the\s+)?frame|in\s+view)"
)
_VISIBLE = re.compile(r"\byou\s+are\s+" + _ADV + _PLACES + _AFTER)
_NOT_VISIBLE = re.compile(
    r"\byou\s+are\s+(?:not\s+" + _ADV + _PLACES
    + r"|off\s+camera|out\s+of\s+(?:the\s+)?frame|out\s+of\s+view)\b"
)
# "your camera / video / face is | seems (to be) | looks | appears (to be) <state>"
_CAMERA_IS = re.compile(
    r"\byour\s+(?:camera|video|webcam|cam|face|feed)\s+(?:is|seems|looks|appears)\s+"
    r"(?:to\s+be\s+)?" + _ADV
    + r"(?P<what>not\s+(?:\w+\s+)?\w+|coming\s+through|turned\s+(?:on|off)|switched\s+(?:on|off)|\w+)"
)
_CAMERA_GOOD = frozenset({
    "on", "working", "showing", "visible", "clear", "fine", "great", "good", "perfect", "okay",
    "ok", "coming", "coming through", "turned on", "switched on", "enabled",
})
_CAMERA_BAD = frozenset({
    "off", "frozen", "blank", "black", "down", "stuck", "broken", "dark", "missing", "disabled",
    "paused", "gone", "empty", "lagging", "turned off", "switched off", "hidden", "blocked",
    "covered",
})
# A remark about how the candidate looks: only when nothing but a time word follows it, so "you
# look good on paper", "you have a great background in sales" and "nice setup for a demo" stay.
_LOOK_END = r"(?=\s*(?:today|now|there|on\s+camera)?\s*(?:$|[.!?,;:]))"
_APPEARANCE = re.compile(
    r"\byou\s+look\s+(?:great|good|nice|sharp|smart|tired|happy|lovely|well|professional|fresh|"
    r"busy|young|beautiful|handsome|different|confident|nervous|amazing|fantastic|stressed)"
    + _LOOK_END + r"|"
    r"\byou(?:'re|\s+are)\s+looking\s+(?:great|good|nice|sharp|smart|tired|happy|lovely|well|"
    r"professional|fresh|amazing|fantastic|stressed|confident|nervous)" + _LOOK_END + r"|"
    r"\b(?:nice|lovely|great|cool)\s+(?:shirt|glasses|outfit|jacket|top|hair|smile|headphones)\b|"
    r"\b(?:nice|lovely|cool|beautiful)\s+(?:background|room|setup|office)" + _LOOK_END + r"|"
    r"\b(?:love|like)\s+(?:your|the)\s+(?:shirt|outfit|glasses|jacket|headphones)\b|"
    r"\b(?:love|like)\s+your\s+(?:background|setup|room)" + _LOOK_END + r"|"
    r"\b(?:room|wall|shelf|shelves|bookshelf|bookcase|painting|plant|poster|background)\s+"
    r"behind\s+you\b"
)


def sight_check(sentence: str, guard: SightGuard) -> tuple[str, str]:
    """``(action, rule)``: action ``keep``, ``replace`` (with the truth) or ``drop``."""
    text = _norm(sentence)
    if _APPEARANCE.search(text):
        return "drop", "appearance"
    if _AUDIO_ONLY.search(text):
        return "replace", "audio_only"
    claim = _claim_text(sentence)
    positive = bool(_SEES.search(claim) or _HAVE.search(claim) or _VISIBLE.search(claim))
    negative = bool(_SEES_NOT.search(claim) or _HAVE_NOT.search(claim) or _NOT_VISIBLE.search(claim))
    for camera in _CAMERA_IS.finditer(claim):
        what = camera.group("what")
        if what.startswith("not ") or what in _CAMERA_BAD:
            negative = True
        elif what in _CAMERA_GOOD:
            positive = True
    if not positive and not negative:
        return "keep", ""
    if guard.state_key in IDENTITY_TRUTH_KEYS:
        return "replace", "claim_identity"  # V11: every claim, either way, becomes the truth
    if not guard.camera_turn:
        return "replace", "claim_unprompted"
    if positive and not negative and guard.state_key == "present":
        return "keep", ""
    if negative and not positive and guard.state_key in ("absent", "stalled"):
        return "keep", ""
    return "replace", "claim_contradicts"


# ----------------------------------------------------------------------------- the session side


class SightMixin:
    """Mixed into ``r1_session.R1Interview`` (every hook there is marked ``SIGHT``). With
    ``R1_LEXY_SIGHT`` off ``_sight`` is None and no hook does anything."""

    def _sight_init(self, meet: Any, log: Any, runner: Callable[[list[dict[str, str]]], Awaitable[str]] | None = None) -> None:
        self._sight: PresenceReceiver | None = None
        self._sight_log = log
        self._sight_runner = runner
        self._sight_llm: Any = None
        self._sight_fixed_turns = 0
        #: True from a step-out's start until the learner's line has been said again
        self._sight_stepping = False
        #: speech ids written as aside whatever the phase when they start (the step-out's replay)
        self._sight_aside_speeches: set[str] = set()
        if meet is None or not sight_enabled():
            return
        self._sight = PresenceReceiver(self._clock)  # type: ignore[attr-defined]

    # -- the packets

    def _sight_packet(self, packet: Any) -> None:
        """One ``r1presence`` packet: server-sent only (no sending participant)."""
        receiver = self._sight
        if receiver is None:
            return
        if getattr(packet, "participant", None) is not None:
            receiver.rejected += 1
            self._sight_log.warn("unknown_event", error_type="r1_lexy_presence_rejected", error_category="sender")
            return
        outcome, previous, gap = receiver.accept(getattr(packet, "data", None))
        if outcome in ("payload", "order"):
            self._sight_log.warn("unknown_event", error_type="r1_lexy_presence_rejected", error_category=outcome)
            return
        state = receiver.current()
        if getattr(self, "_scene", None) is not None:  # SCENE hook: a note from before is stale
            self._scene_presence(state)  # type: ignore[attr-defined]
        if outcome in ("first", "change"):
            self._sight_log.info(
                "unknown_event",
                error_type="r1_lexy_presence",
                error_category=outcome,
                schema=(state or UNKNOWN_STATE).key,
                method=(state or UNKNOWN_STATE).why,
                option_count=(state or UNKNOWN_STATE).faces,
                duration_sec=None if gap is None else round(min(gap, 1_000_000.0), 3),
            )
        elif gap is not None and gap > SIGHT_GAP_LOG_SECONDS:
            self._sight_log.info(
                "unknown_event", error_type="r1_lexy_presence_gap", error_category="late",
                duration_sec=round(min(gap, 1_000_000.0), 3),
            )
        if getattr(self, "_face_switch", "off") != "off":  # FACE hook (r1_face_episode)
            self._face_packet(receiver)  # type: ignore[attr-defined]
        if getattr(self, "_ident", None) is not None:  # IDENTITY hook (r1_identity_episode)
            self._ident_packet(receiver)  # type: ignore[attr-defined]

    def _sight_state(self) -> SightState | None:
        """The state now (None = the feature is not active for this session)."""
        receiver = self._sight
        if receiver is None or not receiver.active:
            return None
        if receiver.take_stale_note():
            self._sight_log.info("unknown_event", error_type="r1_lexy_presence_gap", error_category="stale")
        return receiver.current()

    def _sight_answer_state(self) -> SightState | None:
        """``_sight_state`` for the camera ANSWER: while an identity face episode makes "I can see
        you" untrue (design v2 V11) the key is ``mismatch`` or ``someone``; otherwise the same."""
        state = self._sight_state()
        if state is None or getattr(self, "_ident", None) is None:
            return state
        key_of = getattr(self, "_ident_truth_key", None)
        key = key_of() if callable(key_of) else None
        return state if key not in IDENTITY_TRUTH_KEYS else replace(state, identity=key)

    def _sight_camera_turn(self, text: str | None) -> SightState | None:
        """The state when this committed turn asks about the camera and the feature is active."""
        if self._sight is None or not text:
            return None
        state = self._sight_answer_state()
        if state is None:
            return None
        if not is_camera_question(text):
            # SCENE hook (r1_lexy_scene): appearance questions too, while the scene is active
            scene = getattr(self, "_scene_question", None)
            if getattr(self, "_scene", None) is None or not callable(scene) or not scene(text):
                return None
        return state

    # -- interviewer phases: the facts block

    def _sight_note(self, reply: Any, text: str | None, reminder: Callable[[str], str | None]) -> None:
        state = self._sight_camera_turn(text)
        if state is None:
            return
        block = facts_block(state)
        base = reply.note or reminder(reply.phase) or ""
        reply.note = f"{base}\n{block}" if base else block
        reply.sight_turn = True
        self._sight_log.info(
            "unknown_event", error_type="r1_lexy_camera_turn", error_category="facts",
            schema=state.key, phase=reply.phase, turn_index=reply.candidate_index,
        )

    def _sight_slot_phase(self, slot: Any, phase: str) -> str:
        """The row phase of a speech that starts now: aside for the step-out's replay and for
        Lexy's answer to a camera question asked in an aside, whatever the phase has become.
        The scorer and the gate count role-play rows only, so neither counts twice."""
        key = str(getattr(getattr(slot, "handle", None), "id", ""))
        if key in self._sight_aside_speeches:
            self._sight_aside_speeches.discard(key)
            return "aside"
        if getattr(getattr(slot, "reply", None), "sight_aside", False):
            return "aside"
        return phase

    def _sight_guard_for(self, reply: Any) -> SightGuard | None:
        """The guard's sight rules for one interviewer reply (None until the feature is active)."""
        state = self._sight_answer_state() if self._sight is not None else None
        if state is None:
            return None
        return SightGuard(state.key, bool(getattr(reply, "sight_turn", False)))

    # -- the mock call: the step-out

    async def _sight_default_runner(self, messages: list[dict[str, str]]) -> str:
        """Her own client (never the session LLM, whose errors can end the interview)."""
        from r1_llm import build_r1_llm
        from r1_replies import delta_text

        from r1_session import _chat_context_from  # lazy: r1_session imports this module

        if self._sight_llm is None:
            self._sight_llm = build_r1_llm()
        parts: list[str] = []
        async with self._sight_llm.chat(chat_ctx=_chat_context_from(messages)) as stream:
            async for chunk in stream:
                parts.append(delta_text(chunk))
                if sum(len(p) for p in parts) > 600:
                    break
        return "".join(parts)

    def _sight_vet_generated(self, raw: Any, state: SightState, guard_ctx: Any) -> str | None:
        """The generated sentence after the output guard, or None (the fixed line is spoken)."""
        if not isinstance(raw, str):
            return None
        text = re.sub(r"\s+", " ", raw).strip().strip('"').strip()
        if not text or len(re.findall(r"[A-Za-z0-9']+", text)) > SIGHT_STEP_OUT_MAX_WORDS or "[" in text:
            return None
        sight = SightGuard(state.key, True)
        for sentence in re.split(r"(?<=[.?!])\s+", text):
            if sight_check(sentence, sight)[0] != "keep":
                return None
        scene_ok = getattr(self, "_scene_step_out_ok", None)
        if getattr(self, "_scene", None) is not None and callable(scene_ok) and not scene_ok(text):
            return None  # SCENE hook (r1_lexy_scene): the scene checks
        if guard_ctx is not None:
            from r1_guard import StreamGuard

            guard = StreamGuard(guard_ctx)
            out = [*guard.feed(text), *guard.flush()]
            if guard.result.hits or guard.sight_hits or not out:
                return None
            text = " ".join(out).strip()
        return text or None

    async def _sight_line(self, state: SightState, guard_ctx: Any) -> tuple[str, str]:
        """``(text, source)``: generated in 2.5 s, else a fixed line (source names why)."""
        if state.key in IDENTITY_TRUTH_KEYS:  # design v2 V11: the fixed truth, never generated
            variants = STEP_OUT_FIXED[state.key]
            line = variants[self._sight_fixed_turns % len(variants)]
            self._sight_fixed_turns += 1
            return line, "fixed_identity"
        built = getattr(self, "_scene_step_out_line", None)
        if getattr(self, "_scene", None) is not None and callable(built):
            try:  # SCENE hook (review B1 r2/r3): never a model-written step-out; a throw: fixed
                line = built(state)
            except Exception:  # noqa: BLE001
                line = STEP_OUT_FIXED[state.key][0]
            if line:
                return line, "fixed_scene"
        runner = self._sight_runner or self._sight_default_runner
        reason = "ok"
        try:
            raw = await asyncio.wait_for(runner(step_out_messages(state)), SIGHT_STEP_OUT_DEADLINE_SECONDS)
        except asyncio.CancelledError:
            raise
        except asyncio.TimeoutError:
            raw, reason = None, "timeout"
        except Exception:  # noqa: BLE001 - a failed generation speaks the fixed line
            raw, reason = None, "error"
        text = self._sight_vet_generated(raw, state, guard_ctx) if reason == "ok" else None
        if text is not None:
            return text, "generated"
        if reason == "ok":
            reason = "guard"
        variants = STEP_OUT_FIXED[state.key]
        line = variants[self._sight_fixed_turns % len(variants)]
        self._sight_fixed_turns += 1
        return line, f"fixed_{reason}"

    async def _sight_play_step_out(self, state: SightState, index: int | None) -> None:
        """The mock-call step-out: one interviewer sentence (generated in 2.5 s, else fixed), then
        the learner's last line again in her voice (as the media pause does).  ASIDE stops R; the
        way back is ``_close_coach_aside``, as for every aside.  Both lines are uninterruptible:
        a cut answer to "can you see me?" would leave the question open."""
        from r1_phases import R1Phase
        from r1_tts import INTERVIEWER, LEARNER

        machine = self.machine  # type: ignore[attr-defined]
        try:
            resume = machine.phase is R1Phase.ROLEPLAY
            if resume:
                self._enter(R1Phase.ASIDE)  # type: ignore[attr-defined]
            try:
                try:
                    guard_ctx = self.engine.guard_context("transition", mode="reply", turn=index)  # type: ignore[attr-defined]
                except Exception:  # noqa: BLE001 - the sight rules still run on the sentence
                    guard_ctx = None
                started = self._clock()  # type: ignore[attr-defined]
                text, source = await self._sight_line(state, guard_ctx)
                self._sight_log.info(
                    "unknown_event", error_type="r1_lexy_step_out", error_category=source,
                    schema=state.key, turn_index=index,
                    duration_sec=round(max(0.0, self._clock() - started), 3),  # type: ignore[attr-defined]
                )
                if getattr(self, "_scene", None) is not None:  # SCENE hook: its step_out row
                    self._scene_step_out_said(source)  # type: ignore[attr-defined]
                await self._say_text(text, interruptible=False, marker="L-SIGHT-STEP-OUT", voice=INTERVIEWER)  # type: ignore[attr-defined]
            finally:
                if resume:
                    self._close_coach_aside()  # type: ignore[attr-defined]
            if not resume or self._stop_outcome() is not None or machine.phase is not R1Phase.ROLEPLAY:  # type: ignore[attr-defined]
                return
            last = self._learner_last()  # type: ignore[attr-defined]
            if last:
                # Said again, not said anew: its row is aside, so the scorer's role-play words and
                # the learner's word share count it once (``_sight_slot_phase``).
                from r1_session import SAY_PLAYOUT_SECONDS  # lazy: r1_session imports this module

                handle = self._start_text(last, interruptible=False, marker="L-SIGHT-REPLAY", voice=LEARNER)  # type: ignore[attr-defined]
                handle_id = getattr(handle, "id", None)
                if handle_id is not None:
                    self._sight_aside_speeches.add(str(handle_id))
                await self._await_playout(handle, "L-SIGHT-REPLAY", SAY_PLAYOUT_SECONDS)  # type: ignore[attr-defined]
        finally:
            self._sight_stepping = False
