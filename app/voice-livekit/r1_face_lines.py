"""Lexy's face lines: a per-call pool of short spoken requests, generated, checked and warmed.

When the candidate's face leaves the camera, Lexy speaks about 2 s after it goes and again about
every 10 s while it stays gone, in her own words, as a request and never an accusation.  This
module builds those words in advance; nothing here speaks them (that is the next step), and
nothing here can block a verdict or touch the phone flow.

* **One generation per call.**  One ``deepseek-flash`` call, thinking disabled, with a larger
  token cap (``r1_llm`` ``max_tokens``).  The only personal input is the candidate's first name.
  It returns JSON lists: ``first`` (present tense) 4, ``repeat`` 12, ``past`` 3, ``ack`` 4 and
  ``stalled`` 2.
* **Checks.**  A line is dropped (its reason logged as a closed word, never its text) unless it
  passes the R1 sentence guard in every interviewer phase, has at most 16 words, makes a request
  (``first``, ``repeat``, ``stalled``), asks nothing (``ack``), names no appearance, accuses
  nothing, never claims Lexy sees (or cannot see) the person, and is no duplicate.
* **Top-up.**  Fewer than 4 unused repeats left: one call for 6 more (one in flight at a time).
* **Cursor.**  ``next(kind, episode_id)`` never repeats a line within an episode and prefers
  lines never used.  An episode that has used every repeat gets one generated live (2.5 s
  deadline, checked); a fixed module line is used only when every generation for that kind
  failed or that live call failed.  ``source`` says which.
* **Warming.**  Through the session's ``LineCache`` as POOL specs (``LineSpec.pool``): after the
  scripted name warm, on the same per-session bucket, paused while she speaks, only under the
  Inworld voices (never on the Sarvam account the phone bot shares), memory only.  A warm-ahead
  buffer of 5 clips (1 first, 1 past, 1 ack, 2 repeats); ``note_used(kind)`` warms one
  replacement and ``evict(text)`` drops a played clip.

Switch: ``R1_LEXY_FACE_POOL`` = ``off`` (default) | ``on``.  Off means ``start_face_pool``
returns at once: no model call, no synthesis, no task, nothing set on the session.  The pool is
built only when the switch is on, the sight switch is on and the sight feature is active for the
session (``step1_sight``, the one seam the sight work fills in).

Logs carry closed labels and counts only (``error_type`` ``r1_face_pool_*``), never a line.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import time
from collections import Counter, OrderedDict, deque
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Awaitable, Callable, Iterable, Mapping

from r1_guard import GuardContext, check_sentence
from r1_linecache import LineSpec
from r1_text import fold, normalize, split_sentences, word_count
from r1_tts import INTERVIEWER


# --------------------------------------------------------------------------- settings

KIND_FIRST = "first"
KIND_REPEAT = "repeat"
KIND_PAST = "past"
KIND_ACK = "ack"
KIND_STALLED = "stalled"
KINDS = (KIND_FIRST, KIND_REPEAT, KIND_PAST, KIND_ACK, KIND_STALLED)
# How many lines of each kind one generation asks for.
KIND_COUNTS: Mapping[str, int] = MappingProxyType(
    {KIND_FIRST: 4, KIND_REPEAT: 12, KIND_PAST: 3, KIND_ACK: 4, KIND_STALLED: 2}
)
# The kinds that must make a request; ``ack`` must ask nothing.
REQUEST_KINDS = frozenset({KIND_FIRST, KIND_REPEAT, KIND_STALLED})
SOURCE_GENERATED = "generated"
SOURCE_FIXED = "fixed"

MAX_WORDS = 16
#: M3 (review of #649): a pool line is a plain request or thank-you; none is longer than this
MAX_CHARS = 90
POOL_MAX_TOKENS = 700
TOPUP_BELOW = 4
TOPUP_COUNT = 6
MAX_TOPUPS = 3
MAX_LIVE_CALLS = 20
LIVE_DEADLINE_SEC = 2.5
GENERATION_TIMEOUT_SEC = 20.0
ACTIVATION_WAIT_SEC = 300.0
ACTIVATION_POLL_SEC = 1.0
MAX_EPISODES_KEPT = 64
# The warm-ahead buffer: unused clips kept warm per kind, in the order they are first warmed.
WARM_BUFFER: tuple[tuple[str, int], ...] = (
    (KIND_FIRST, 1), (KIND_PAST, 1), (KIND_ACK, 1), (KIND_REPEAT, 2),
)
# Every interviewer phase: a pool line can play in any of them, so it must pass the guard in all.
INTERVIEWER_PHASES = ("opening", "icebreaker", "transition", "roleplay_exit", "wrapup", "closing")
FACE_POOL_ATTR = "_face_pool"
_ON_VALUES = frozenset({"on", "1", "true", "yes"})

# Closed rejection reasons (logged as ``rejection_reason``).
REASON_NOT_TEXT = "not_text"
REASON_EMPTY = "empty"
REASON_MARKUP = "markup"
REASON_TOO_LONG = "too_long"
REASON_GUARD = "guard"
REASON_SIGHT = "sight_claim"
REASON_APPEARANCE = "appearance"
REASON_ACCUSATION = "accusation"
REASON_OTHER_PERSON = "other_person"
REASON_IDENTITY = "identity"
REASON_CONDUCT = "conduct"
REASON_CONSEQUENCE = "consequence"
REASON_OBJECT = "object"
REASON_MONITORING = "monitoring"
REASON_DURATION = "duration"
REASON_ASSUMPTION = "assumption"
REASON_NO_REQUEST = "no_request"
REASON_ASKS = "asks"
REASON_DUPLICATE = "duplicate"
REASON_SURPLUS = "surplus"

# Fixed lines, three per kind: spoken only when every generation for the kind failed or the live
# call did.  Each passes ``line_problem`` (no name, so no candidate PII).
FIXED_LINES: Mapping[str, tuple[str, ...]] = MappingProxyType({
    KIND_FIRST: (
        "Your face has slipped out of the camera's view. Could you move back into frame?",
        "Could you come back into the camera's frame for me, please?",
        "Your face seems to have left the camera's frame. Could you shift back into view?",
    ),
    KIND_REPEAT: (
        "Just checking in. Could you move so your face is in the camera's frame?",
        "Whenever you're ready, please bring your face back into the camera's view.",
        "Could you adjust the camera so your face is back in frame, please?",
    ),
    KIND_PAST: (
        "Your face slipped out of the camera's view for a moment. Please keep in frame.",
        "Your face was out of the camera's view for a second. Do keep in frame, please.",
        "Your face dropped out of frame briefly just now. Please stay in view of the camera.",
    ),
    KIND_ACK: (
        "Thank you, that's perfect.",
        "Thanks so much, that works.",
        "Thank you, that's great.",
    ),
    KIND_STALLED: (
        "Your video has stopped reaching me. Could you check it's on?",
        "Your camera feed seems to have paused. Could you check it's still running?",
        "Your video seems to have frozen. Could you check your camera, please?",
    ),
})

# ------------------------------------------------------------------------ closed word lists

_REQUEST = re.compile(
    r"\bplease\b"
    r"|\b(?:could|can|would|will)\s+you\b"
    r"|\bmind\s+\w+ing\b"
    r"|\b(?:let'?s|let\s+us)\b"
    r"|^\W*(?:[a-z]+\s*,\s*)?(?:do\s+)?(?:move|come|step|shift|adjust|bring|sit|slide|lean|tilt|"
    r"check|pop|scoot|try|hop|get|stay|keep|turn|angle|position|nudge|switch)\b",
    re.IGNORECASE,
)
# A first-person claim about what Lexy sees (or cannot see), or a remark on how the person looks.
_SIGHT_CLAIM = re.compile(
    r"\b(?:i|i'm|im|i've|ive|i'd|i'll|we|we're|we've)\b(?:\s+\S+){0,3}?\s+"
    r"(?:see|sees|seeing|saw|seen|spot|spotted|spotting|watch|watched|watching|notice|noticed|"
    r"noticing|lost\s+sight|lost\s+you|look(?:ing)?\s+at|view|viewing)\b"
    r"|\bcan'?t\s+see\b|\bcannot\s+see\b|\bcan\s+see\b"
    r"|\bvisible\s+to\s+me\b|\bin\s+my\s+(?:view|sight)\b|\bmy\s+(?:screen|end|side)\b"
    r"|\byou\s+look\w*\b",
    re.IGNORECASE,
)
_APPEARANCE = re.compile(
    r"\b(?:hair\w*|glasses|spectacles|specs|shirt\w*|t-shirt\w*|clothes|clothing|outfit\w*|"
    r"dress(?:ed|es|ing)?|wear\w*|beard\w*|mustache\w*|moustache\w*|make-?up|lipstick|"
    r"jewell?ery|earrings?|necklace\w*|hats?|caps?|hoodie\w*|jacket\w*|tie|skin|eyes|smil\w+|"
    r"pretty|handsome|beautiful|gorgeous|cute|tired|sleepy|background|backdrop|room|lighting|"
    r"lights?|dark\w*|bright\w*|behind\s+you|appearance)\b",
    re.IGNORECASE,
)
_ACCUSATION = re.compile(
    r"\b(?:cheat\w*|hid(?:e|es|ing|den)|sneak\w*|suspic\w*|suspect\w*|violat\w*|rules?|"
    r"not\s+allowed|forbidden|caught|warn\w*|flag\w*|report\w*|penal\w*|disqualif\w*|integrity|"
    r"proctor\w*|monitor\w*|record\w*|keep\s+(?:leaving|moving|disappearing|going|walking)|"
    r"stop\s+\w+ing|why\s+(?:are|did|do|have|were)\s+you|"
    r"you\s+(?:left|walked|ran|disappeared|vanished|moved\s+away|keep)|again\s+and\s+again|"
    r"once\s+again|yet\s+again|still\s+(?:not|gone|away|missing)|careful|last\s+time|serious\w*|"
    r"unacceptable|must|have\s+to|has\s+to|required?|mandatory|insist\w*|supposed\s+to|"
    r"need\s+you\s+to|instruct\w*)\b",
    re.IGNORECASE,
)
# Another person in the room, or someone helping: never hers to raise (it reads as an accusation).
_OTHER_PERSON = re.compile(
    r"\b(?:some(?:one|body)|any(?:one|body)|no(?:body|\s+one)|every(?:one|body)|else|others?|"
    r"another|people|persons?|alone|by\s+yourself|on\s+your\s+own|help(?:s|ed|er|ers|ing)?|"
    r"assist\w*|whisper\w*|friends?|family|colleagues?|partner|who(?:m)?ever|with\s+you)\b",
    re.IGNORECASE,
)
# Who the candidate is: an identity check is not a face line.
_IDENTITY = re.compile(
    r"\b(?:identit\w*|identif\w*|verif\w*|confirm\w*|prove|proof|really\s+you|still\s+you|"
    r"(?:i|we)\s+know\s+(?:it'?s|that|you)|"
    r"(?:is|was)\s+(?:that|it|this)\s+you|it'?s\s+(?:really\s+)?you|who\s+(?:is|are|was)|"
    r"impersonat\w*|same\s+person|id)\b",
    re.IGNORECASE,
)
# Conduct: notes, phones, looking away, rules, or a scolding "should / must / not okay".
_CONDUCT = re.compile(
    r"\b(?:notes?|notebooks?|papers?|books?|phones?|mobiles?|devices?|tablets?|tabs?|browsers?|"
    r"search\w*|googl\w*|scripts?|answers?|read(?:s|ing)?\s+(?:from|off)|"
    r"look(?:s|ed|ing)?\s+away|glanc\w*|away\s+from\s+(?:the|your)\s+\w+|focus\w*|"
    r"attention|distract\w*|honest\w*|fair\w*|exam\w*|tests?|should(?:n'?t)?|ought|"
    r"need(?:s|ed)?\s+to|got\s+to|gotta|important|expect\w*|allowed|permit\w*|"
    r"not\s+(?:okay|ok|alright|all\s+right|acceptable|appropriate|fine|right)|"
    r"no\s+(?:notes|phones|help|talking|looking))\b",
    re.IGNORECASE,
)
# M3 (review of #649): a threat or a consequence ("or we'll", "otherwise", "counts against", "can't
# continue", "have to stop"), or a claim about the interview's course.
_CONSEQUENCE = re.compile(
    r"\bor\s+(?:we|i|else|you|the|this|it)\b|\botherwise\b|\bcounts?\s+against\b|"
    r"\bagainst\s+you\b|\bscor\w*|\bmarks?\b|\bmarked\b|\bconsequen\w*|\baffect\w*|"
    r"\b(?:can'?t|cannot|can\s+not|unable\s+to|won'?t\s+be\s+able\s+to)\s+"
    r"(?:continue|go\s+on|carry\s+on|proceed|move\s+on|keep\s+going)\b|"
    r"\b(?:stop|end|finish|terminate|cancel)\s+(?:the|this|our)\s+"
    r"(?:interview|call|session|meeting|round)\b|\bhave\s+to\s+(?:stop|end)\b|\bfinal\b|"
    r"\b(?:interview|call|session|meeting|round)\s+(?:is\s+|stays\s+|will\s+be\s+)?"
    r"(?:paused|on\s+hold)\b|"
    r"\buntil\s+(?:then|you|it)\b|\bresults?\b|\bfail\w*|\bpenalt\w*",
    re.IGNORECASE,
)
# M3: other people and objects or screens she does not know about (and cannot see).
_OBJECT = re.compile(
    r"\b(?:mates?|buddy|buddies|guys?|kids?|child(?:ren)?|room\s*mates?|screens?|displays?|"
    r"monitors?|pens?|pencils?|resources?|materials?|outside|external|walls?|desks?|tables?|"
    r"keyboards?|typing|type|mouse|windows?|chats?|ai|chatgpt|apps?|board|laptops?|computers?)\b",
    re.IGNORECASE,
)
# M3: logging, recording, review, the recruiter, a report.
_MONITORING = re.compile(
    r"\b(?:log(?:s|ged|ging)?|record\w*|review\w*|recruit\w*|reports?|hr|hiring|team|managers?|"
    r"panel|interviewers?|noted|note\s+(?:this|that|it)|saved|tracked|tracking|evaluat\w*|"
    r"assess\w*)\b",
    re.IGNORECASE,
)
# M3: a duration or a count she cannot stand behind ("for two minutes", "again", "third time").
_DURATION = re.compile(
    r"\b(?:again|twice|thrice|times|(?:second|third|fourth|fifth|last|final|another)\s+time|"
    r"(?:one|two|three|four|five|six|seven|eight|nine|ten|a\s+few|few|several|many|couple\s+of)\s+"
    r"(?:seconds|minutes?|mins?|hours?|times)|minutes?|hours?|a\s+(?:long\s+)?while|long\s+time|"
    r"ages|so\s+long|too\s+long|for\s+(?:long|ages|a\s+bit))\b",
    re.IGNORECASE,
)
# M3: a guess about the candidate (worried, distracted, ready, hard to read, gone).
_ASSUMPTION = re.compile(
    r"\b(?:worr\w*|concern\w*|afraid|seem(?:s|ed)?\s+(?!to\s+have\s+(?:left|frozen|paused|"
    r"stopped|slipped))\w+|hard\s+to|read\s+you|you\s+(?:look|seem|are|'re)\s+ready|busy|gone|"
    r"left\s+(?:the\s+call|us|me)|"
    r"you'?ve\s+left|you\s+have\s+left|above\s+board|things|okay\?|alright\?)\b",
    re.IGNORECASE,
)
# Any word about seeing, in any kind of line ("Great to see you again." claims she sees them).
_SEE_WORD = re.compile(
    r"\b(?:see|sees|seeing|seen|saw|sight|visible|invisible|"
    r"look(?:s|ing)?\s+(?:good|great|fine|better|perfect))\b",
    re.IGNORECASE,
)
_MARKUP = re.compile(r"[*_#<>\[\]{}|\\/@0-9]")
_NAME_SHAPE = re.compile(r"^[A-Za-z][A-Za-z'\-]{0,29}$")


# =============================================================== STEP 1 SEAM (sight feature)
#
# Everything this module needs from the sight work ("step 1": switch ``R1_LEXY_SIGHT``, the
# presence receiver that marks the feature active for a session, and the camera rules it adds
# to the sentence guard in ``r1_guard.py``) comes through ``step1_sight`` and nowhere else.
# Until that work is merged the seam reports "feature not active", so even with
# ``R1_LEXY_FACE_POOL=on`` nothing is built, called or warmed.


@dataclass(frozen=True)
class SightLink:
    """What the pool needs from the sight feature for one session.

    ``switch_on``: ``R1_LEXY_SIGHT=on``.  ``active()``: the feature is active for this session
    (a valid presence packet has arrived).  ``guard_fields``: extra ``GuardContext`` fields that
    switch on the sight feature's camera rules when a pool line is checked.
    """

    switch_on: bool
    active: Callable[[], bool]
    guard_fields: Mapping[str, Any]


def _never() -> bool:
    return False


SIGHT_NOT_ACTIVE = SightLink(switch_on=False, active=_never, guard_fields=MappingProxyType({}))


def step1_sight(session: Any) -> SightLink:
    """The sight feature for ``session`` (step 1, ``r1_lexy_sight``).

    ``switch_on``: ``R1_LEXY_SIGHT=on``.  ``active()``: the session's presence receiver
    (``session._sight``, a ``PresenceReceiver`` built only for a Meet session with the switch on)
    has accepted a valid packet.  ``guard_fields``: ``sight`` = the strictest ``SightGuard``
    (``camera_turn=False``: every camera claim would be rewritten), so a pool line that step 1's
    camera rules would rewrite or drop is rejected (``REASON_SIGHT``) instead of ever reaching
    the candidate.
    """
    from r1_lexy_sight import SightGuard, sight_enabled  # lazy: only a pool that is switched on

    if not sight_enabled():
        return SIGHT_NOT_ACTIVE

    def active() -> bool:
        receiver = getattr(session, "_sight", None)
        return bool(receiver is not None and getattr(receiver, "active", False))

    return SightLink(
        switch_on=True,
        active=active,
        guard_fields=MappingProxyType({"sight": SightGuard("absent", camera_turn=False)}),
    )


def sight_rules_keep(text: str, guard: Any) -> bool:
    """True when step 1's camera rules (``r1_lexy_sight.sight_check``) keep every sentence of
    ``text`` as it is: no ``replace`` and no ``drop`` (``guard`` None: nothing to check)."""
    if guard is None:
        return True
    from r1_lexy_sight import sight_check

    return all(sight_check(sentence, guard)[0] == "keep" for sentence in split_sentences(text))


# ============================================================================ public API


def face_pool_enabled() -> bool:
    """``R1_LEXY_FACE_POOL``: off (default) or on (``on``, ``1``, ``true``, ``yes``)."""
    return (os.getenv("R1_LEXY_FACE_POOL") or "off").strip().lower() in _ON_VALUES


@dataclass(frozen=True)
class FaceLine:
    """One line handed out by ``FaceLinePool.next``.

    ``source`` is ``generated`` (from the model: the pool, or ``live`` when made for this
    request) or ``fixed`` (a module line).  ``line_id`` is a closed label for logs and the
    line cache (``FACE-FIRST`` ...), never the text.
    """

    kind: str
    text: str
    source: str
    live: bool = False

    @property
    def line_id(self) -> str:
        return line_id_of(self.kind)


def line_id_of(kind: str) -> str:
    return f"FACE-{kind.upper()}"


def clean_first_name(name: object) -> str:
    """The name the pool may use: a plain first name, or "" (nothing else is ever sent)."""
    text = str(name or "").strip()
    return text if _NAME_SHAPE.match(text) else ""


def guard_clean(
    text: str, first_name: str = "", guard_fields: Mapping[str, Any] | None = None
) -> bool:
    """True when every sentence of ``text`` passes the R1 guard in every interviewer phase."""
    fields = dict(guard_fields or {})
    if not sight_rules_keep(text, fields.get("sight")):
        return False
    sentences = split_sentences(text)
    for phase in INTERVIEWER_PHASES:
        ctx = GuardContext(phase=phase, candidate_first_name=first_name, **fields)
        for sentence in sentences:
            if check_sentence(sentence, ctx):
                return False
    return True


def line_problem(
    kind: str,
    text: object,
    *,
    first_name: str = "",
    seen: Iterable[str] = (),
    guard_fields: Mapping[str, Any] | None = None,
) -> str | None:
    """Why ``text`` may not be a ``kind`` line (a closed reason), or None when it may.

    ``seen`` holds the normalised lines already in the pool (``normalize``): a match is a
    duplicate.  The guard runs last (it is the dearest check).
    """
    if not isinstance(text, str):
        return REASON_NOT_TEXT
    line = " ".join(fold(text).split())
    if not normalize(line):
        return REASON_EMPTY
    if _MARKUP.search(line):
        return REASON_MARKUP
    if word_count(line) > MAX_WORDS or len(line) > MAX_CHARS:
        return REASON_TOO_LONG
    if _SIGHT_CLAIM.search(line) or _SEE_WORD.search(line):
        return REASON_SIGHT
    if _APPEARANCE.search(line):
        return REASON_APPEARANCE
    if _ACCUSATION.search(line):
        return REASON_ACCUSATION
    if _OTHER_PERSON.search(line):
        return REASON_OTHER_PERSON
    if _IDENTITY.search(line):
        return REASON_IDENTITY
    if _CONDUCT.search(line):
        return REASON_CONDUCT
    if _CONSEQUENCE.search(line):
        return REASON_CONSEQUENCE
    if _OBJECT.search(line):
        return REASON_OBJECT
    if _MONITORING.search(line):
        return REASON_MONITORING
    if _DURATION.search(line):
        return REASON_DURATION
    if _ASSUMPTION.search(line):
        return REASON_ASSUMPTION
    sentences = split_sentences(line)
    requests = any(_REQUEST.search(sentence) for sentence in sentences)
    if kind in REQUEST_KINDS and not requests:
        return REASON_NO_REQUEST
    if kind == KIND_ACK and ("?" in line or requests):
        return REASON_ASKS
    if normalize(line) in set(seen):
        return REASON_DUPLICATE
    if not sight_rules_keep(line, (guard_fields or {}).get("sight")):
        return REASON_SIGHT
    if not guard_clean(line, first_name, guard_fields):
        return REASON_GUARD
    return None


def parse_lines(raw: object) -> dict[str, Any] | None:
    """The JSON object in a model answer (code fences and chatter around it ignored), or None."""
    text = str(raw or "")
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


# ------------------------------------------------------------------------------ prompts

_SYSTEM_PROMPT = (
    "You write short spoken lines for Lexy, a friendly interviewer on a video call. Lexy's "
    "camera check tells her when the candidate's face is out of the camera's frame, and she "
    "then asks them warmly to come back into frame. Every line: one or two short sentences, at "
    "most 14 words, plain spoken English; a polite request or a thank-you, never a complaint, "
    "warning or accusation; about the camera, the frame or the view only. Never say what you "
    "can or cannot see, never describe the person, their looks, clothes or surroundings, never "
    "guess why, and never mention rules, recording, scores or the outcome. No two lines alike. "
    "{name_rule}"
)
_KIND_BRIEFS: Mapping[str, str] = MappingProxyType({
    KIND_FIRST: "present tense, the face has just left the frame: ask them to move back into view",
    KIND_REPEAT: "asking again, gently and briefly, while the face is still out of frame; "
    "each a request",
    KIND_PAST: "past tense, the face left the frame only briefly and is back: say so kindly "
    "and ask them to keep in frame",
    KIND_ACK: "a short thank-you for when the face is back; ask nothing",
    KIND_STALLED: "the video has stopped reaching her: ask them to check their camera",
})


def _system() -> str:
    """The system prompt.  M2 (review of #649): the model request carries no candidate data, so
    no name either; lines are generated without one."""
    return _SYSTEM_PROMPT.format(name_rule="Use no name.")


def _all_kinds_request() -> str:
    parts = [f'"{kind}": {KIND_COUNTS[kind]} lines, {_KIND_BRIEFS[kind]}' for kind in KINDS]
    return "Return only a JSON object with these keys: " + "; ".join(parts) + "."


def _more_request(kind: str, count: int, avoid: Iterable[str]) -> str:
    avoid_list = json.dumps(list(avoid))
    return (
        f'Return only a JSON object with the key "{kind}": {count} new lines, '
        f"{_KIND_BRIEFS[kind]}. "
        f"Each must differ from all of these: {avoid_list}"
    )


# ------------------------------------------------------------------------------ the pool

Runner = Callable[[list[dict[str, str]]], Awaitable[tuple[str, int]]]
Spawn = Callable[[Awaitable[Any]], "asyncio.Future[Any]"]


class _Entry:
    __slots__ = ("kind", "text", "norm", "order", "uses", "warm", "queued")

    def __init__(self, kind: str, text: str, order: int) -> None:
        self.kind = kind
        self.text = text
        self.norm = normalize(text)
        self.order = order
        self.uses = 0
        self.warm = False
        self.queued = False


class FaceLinePool:
    """The face lines of one call: generation, checks, cursor, top-up and warming.

    ``runner(messages)`` is one model call returning ``(text, total_tokens)``; None means no
    model (every line is then fixed).  ``cache`` is the session's ``LineCache`` (None: no
    warming).  ``speaking()`` is true while she talks; ``name_warm()`` returns the scripted name
    warm task to queue behind; ``spawn`` runs a background task the session cancels at close.
    ``clock`` and ``sleep`` drive the activation wait and every deadline, so tests use a fake
    clock.  ``log(error_type, **meta)`` replaces the structured log.
    """

    def __init__(
        self,
        *,
        runner: Runner | None,
        cache: Any = None,
        first_name: str = "",
        speaking: Callable[[], bool] | None = None,
        name_warm: Callable[[], Any] | None = None,
        spawn: Spawn | None = None,
        guard_fields: Mapping[str, Any] | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
        log: Callable[..., None] | None = None,
        logger: Any = None,
        live_deadline: float = LIVE_DEADLINE_SEC,
        generation_timeout: float = GENERATION_TIMEOUT_SEC,
        activation_wait: float = ACTIVATION_WAIT_SEC,
        activation_poll: float = ACTIVATION_POLL_SEC,
    ) -> None:
        self._runner = runner
        self._cache = cache
        self._first_name = clean_first_name(first_name)
        self._speaking = speaking
        self._name_warm = name_warm
        self._spawn_fn = spawn
        self._guard_fields = MappingProxyType(dict(guard_fields or {}))
        self._clock = clock
        self._sleep = sleep
        self._log = log
        self._logger = logger
        self._live_deadline = live_deadline
        self._generation_timeout = generation_timeout
        self._activation_wait = activation_wait
        self._activation_poll = activation_poll
        self._lines: dict[str, list[_Entry]] = {kind: [] for kind in KINDS}
        self._norms: set[str] = set()
        self._order = 0
        self._kind_failed: dict[str, bool] = {kind: False for kind in KINDS}
        self._episodes: OrderedDict[str, set[str]] = OrderedDict()
        self.status = "pending"  # pending | generating | ready | failed | inactive | closed
        self._settled: asyncio.Event | None = None
        self._tasks: set[asyncio.Future[Any]] = set()
        self._topup_task: asyncio.Future[Any] | None = None
        self._topups = 0
        self._live_calls = 0
        self._warming = False
        self._warm_queue: deque[_Entry] = deque()
        self._warm_wake: asyncio.Event | None = None
        self._warm_logged: set[str] = set()
        self._started = clock()

    # ---------------------------------------------------------------------- read-outs

    def counts(self) -> dict[str, int]:
        """How many lines of each kind the pool holds (generated only)."""
        return {kind: len(entries) for kind, entries in self._lines.items()}

    def unused(self, kind: str) -> int:
        """How many lines of ``kind`` were never handed out."""
        return sum(1 for entry in self._lines[kind] if entry.uses == 0)

    def warm_unused(self, kind: str) -> int:
        """How many never-used lines of ``kind`` are warm now."""
        return sum(1 for entry in self._lines[kind] if entry.uses == 0 and entry.warm)

    # -------------------------------------------------------------------------- start

    def start(self, active: Callable[[], bool]) -> asyncio.Future[Any]:
        """Run the pool in the background: wait for activation, generate, then warm."""
        return self._spawn(self.run(active))

    async def run(self, active: Callable[[], bool]) -> None:
        try:
            if not await self._await_activation(active):
                return
            await self._generate()
            if self.status == "ready":
                self._start_warming()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - the pool is an optimisation, never a failure
            self._emit("r1_face_pool_failed", level="warn", error_category="internal",
                       rejection_reason=type(exc).__name__)

    async def _await_activation(self, active: Callable[[], bool]) -> bool:
        deadline = self._clock() + self._activation_wait
        while True:
            if self.status == "closed":
                return False
            try:
                ready = bool(active())
            except Exception:  # noqa: BLE001 - a broken probe counts as not active
                ready = False
            if ready:
                return True
            if self._clock() >= deadline:
                self.status = "inactive"
                self._emit("r1_face_pool_inactive", error_category="activation_timeout",
                           duration_sec=round(self._activation_wait, 3))
                return False
            await self._sleep(self._activation_poll)

    # --------------------------------------------------------------------- generation

    def _messages(self, request: str) -> list[dict[str, str]]:
        return [
            {"role": "system", "content": _system()},
            {"role": "user", "content": request},
        ]

    async def _call(self, request: str, timeout: float) -> tuple[str | None, int, str]:
        """One model call: ``(text, tokens, outcome)``; outcome is ok/timeout/error/no_model."""
        if self._runner is None:
            return None, 0, "no_model"
        try:
            raw, tokens = await self._with_deadline(self._runner(self._messages(request)), timeout)
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            return None, 0, "timeout"
        except Exception:  # noqa: BLE001 - a failed call is just no lines
            return None, 0, "error"
        try:
            count = int(tokens or 0)
        except (TypeError, ValueError):
            count = 0
        return str(raw or ""), max(0, count), "ok"

    async def _with_deadline(self, awaitable: Awaitable[Any], seconds: float) -> Any:
        """``awaitable`` raced against ``sleep(seconds)``; the clock is the injected one."""
        work = asyncio.ensure_future(awaitable)
        timer = asyncio.ensure_future(self._sleep(max(0.0, seconds)))
        try:
            await asyncio.wait({work, timer}, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            work.cancel()
            timer.cancel()
            raise
        timer.cancel()
        if work.done():
            return work.result()
        work.cancel()
        work.add_done_callback(_swallow)
        raise TimeoutError

    async def _generate(self) -> None:
        self.status = "generating"
        self._settled = asyncio.Event()
        started = self._clock()
        try:
            raw, tokens, outcome = await self._call(_all_kinds_request(), self._generation_timeout)
            data = parse_lines(raw) if outcome == "ok" else None
            if outcome == "ok" and data is None:
                outcome = "invalid_json"
            if data is None:
                self._fail(outcome, started)
                return
            rejected: Counter[tuple[str, str]] = Counter()
            for kind in KINDS:
                kept = self._accept(kind, data.get(kind), KIND_COUNTS[kind], rejected)
                self._kind_failed[kind] = not kept
            self._log_rejected(rejected)
            if all(self._kind_failed.values()):
                self._fail("no_valid_lines", started)
                return
            self.status = "ready"
            counts = self.counts()
            self._emit(
                "r1_face_pool_ready",
                schema="f{}.r{}.p{}.a{}.s{}.t{}".format(
                    counts[KIND_FIRST], counts[KIND_REPEAT], counts[KIND_PAST],
                    counts[KIND_ACK], counts[KIND_STALLED], tokens,
                ),
                option_count=sum(counts.values()),
                duration_sec=round(max(0.0, self._clock() - started), 3),
            )
        finally:
            self._settled.set()

    def _fail(self, outcome: str, started: float) -> None:
        self.status = "failed"
        for kind in KINDS:
            self._kind_failed[kind] = True
        self._emit("r1_face_pool_failed", level="warn", error_category=outcome,
                   duration_sec=round(max(0.0, self._clock() - started), 3))

    def _accept(
        self, kind: str, texts: object, limit: int, rejected: Counter[tuple[str, str]]
    ) -> list[_Entry]:
        """Check ``texts`` and add up to ``limit`` of them to ``kind``; count each rejection."""
        kept: list[_Entry] = []
        if not isinstance(texts, list):
            rejected[(kind, REASON_NOT_TEXT)] += 1
            return kept
        for text in texts:
            if len(kept) >= limit:
                rejected[(kind, REASON_SURPLUS)] += 1
                continue
            reason = line_problem(
                kind, text, first_name=self._first_name, seen=self._norms,
                guard_fields=self._guard_fields,
            )
            if reason is not None:
                rejected[(kind, reason)] += 1
                continue
            kept.append(self._add(kind, " ".join(fold(text).split())))
        return kept

    def _add(self, kind: str, text: str) -> _Entry:
        entry = _Entry(kind, text, self._order)
        self._order += 1
        self._lines[kind].append(entry)
        self._norms.add(entry.norm)
        return entry

    def _log_rejected(self, rejected: Counter[tuple[str, str]]) -> None:
        for (kind, reason), count in sorted(rejected.items()):
            self._emit("r1_face_pool_rejected", error_category=kind, rejection_reason=reason,
                       option_count=count)

    # -------------------------------------------------------------------------- cursor

    def _said(self, episode_id: str) -> set[str]:
        key = str(episode_id)
        said = self._episodes.get(key)
        if said is None:
            said = set()
            self._episodes[key] = said
            while len(self._episodes) > MAX_EPISODES_KEPT:
                self._episodes.popitem(last=False)
        else:
            self._episodes.move_to_end(key)
        return said

    async def next(self, kind: str, episode_id: str) -> FaceLine | None:
        """The next ``kind`` line for ``episode_id``; None only when even every fixed line of
        the kind was already said in this episode (a line is never repeated within one)."""
        if kind not in KINDS:
            raise ValueError(f"unknown face line kind: {kind}")
        said = self._said(episode_id)
        if self.status == "generating" and self._settled is not None:
            with contextlib.suppress(TimeoutError):
                await self._with_deadline(self._settled.wait(), self._live_deadline)
        candidates = [entry for entry in self._lines[kind] if entry.norm not in said]
        if candidates:
            entry = min(candidates, key=lambda item: (item.uses, not item.warm, item.order))
            return self._take(entry, said, live=False)
        reason = "generation_failed"
        if self.status == "generating":
            reason = "not_ready"
        elif not self._kind_failed[kind] and self.status != "closed":
            # Every generated line was said in this episode, or none is made yet: one live line.
            line = await self._live(kind, said)
            if line is not None:
                return line
            reason = "live_failed"
        return self._fixed(kind, said, reason)

    def _take(self, entry: _Entry, said: set[str], *, live: bool) -> FaceLine:
        entry.uses += 1
        said.add(entry.norm)
        if entry.kind == KIND_REPEAT:
            self._maybe_top_up()
        return FaceLine(entry.kind, entry.text, SOURCE_GENERATED, live)

    def _fixed(self, kind: str, said: set[str], reason: str) -> FaceLine | None:
        for text in FIXED_LINES[kind]:
            norm = normalize(text)
            if norm not in said:
                said.add(norm)
                self._emit("r1_face_pool_fallback", error_category=kind, rejection_reason=reason)
                return FaceLine(kind, text, SOURCE_FIXED, False)
        self._emit("r1_face_pool_fallback", level="warn", error_category=kind,
                   rejection_reason="exhausted")
        return None

    async def _live(self, kind: str, said: set[str]) -> FaceLine | None:
        if self._runner is None or self._live_calls >= MAX_LIVE_CALLS:
            return None
        self._live_calls += 1
        started = self._clock()
        avoid = [entry.text for entry in self._lines[kind]]
        raw, _tokens, outcome = await self._call(_more_request(kind, 1, avoid), self._live_deadline)
        data = parse_lines(raw) if outcome == "ok" else None
        if outcome == "ok" and data is None:
            outcome = "invalid_json"
        entry: _Entry | None = None
        if data is not None:
            rejected: Counter[tuple[str, str]] = Counter()
            kept = self._accept(kind, data.get(kind), 1, rejected)
            self._log_rejected(rejected)
            entry = kept[0] if kept else None
            if entry is None:
                outcome = "no_valid_lines"
        self._emit("r1_face_pool_live", error_category=outcome, schema=kind,
                   duration_sec=round(max(0.0, self._clock() - started), 3))
        if entry is None or entry.norm in said:
            return None
        return self._take(entry, said, live=True)

    # -------------------------------------------------------------------------- top-up

    def _maybe_top_up(self) -> None:
        if self.status != "ready" or self._runner is None:
            return
        if self._topup_task is not None and not self._topup_task.done():
            return
        if self._topups >= MAX_TOPUPS or self.unused(KIND_REPEAT) >= TOPUP_BELOW:
            return
        self._topups += 1
        self._topup_task = self._spawn(self._top_up())

    async def _top_up(self) -> None:
        started = self._clock()
        avoid = [entry.text for entry in self._lines[KIND_REPEAT]]
        raw, _tokens, outcome = await self._call(
            _more_request(KIND_REPEAT, TOPUP_COUNT, avoid), self._generation_timeout
        )
        data = parse_lines(raw) if outcome == "ok" else None
        if outcome == "ok" and data is None:
            outcome = "invalid_json"
        added = 0
        if data is not None and self.status == "ready":
            rejected: Counter[tuple[str, str]] = Counter()
            added = len(self._accept(KIND_REPEAT, data.get(KIND_REPEAT), TOPUP_COUNT, rejected))
            self._log_rejected(rejected)
        self._emit("r1_face_pool_topup", error_category=outcome, option_count=added,
                   duration_sec=round(max(0.0, self._clock() - started), 3))
        if added:
            self._refill((KIND_REPEAT,))

    # ------------------------------------------------------------------------- warming

    def _start_warming(self) -> None:
        cache = self._cache
        if cache is None:
            self._emit("r1_face_pool_warm", error_category="live_only", rejection_reason="no_cache")
            return
        if not getattr(cache, "pool_warm_allowed", False):
            self._emit("r1_face_pool_warm", error_category="live_only",
                       rejection_reason="not_inworld")
            return
        self._warming = True
        self._warm_wake = asyncio.Event()
        self._refill(tuple(kind for kind, _ in WARM_BUFFER))
        self._spawn(self._warm_loop())

    def _refill(self, kinds: Iterable[str]) -> None:
        """Queue clips until each kind's warm-ahead buffer (``WARM_BUFFER``) is full."""
        if not self._warming or self.status == "closed":
            return
        targets = dict(WARM_BUFFER)
        for kind in kinds:
            target = targets.get(kind, 0)
            have = sum(
                1 for entry in self._lines[kind]
                if entry.uses == 0 and (entry.warm or entry.queued)
            )
            for entry in self._lines[kind]:
                if have >= target:
                    break
                if entry.uses == 0 and not entry.warm and not entry.queued:
                    entry.queued = True
                    self._warm_queue.append(entry)
                    have += 1
        if self._warm_queue and self._warm_wake is not None:
            self._warm_wake.set()

    def give_back(self, line: FaceLine, episode_id: str) -> None:
        """A line ``next`` handed out that was never said (it came too late, or was not used): it is
        unused again, for this episode and the pool's order."""
        norm = normalize(line.text)
        said = self._episodes.get(str(episode_id))
        if said is not None:
            said.discard(norm)
        if line.source != SOURCE_GENERATED:
            return
        for entry in self._lines.get(line.kind, ()):
            if entry.norm == norm and entry.uses > 0:
                entry.uses -= 1
                break

    def note_used(self, kind: str) -> None:
        """A ``kind`` line was played: warm one replacement (keeps the buffer full)."""
        if kind in KINDS:
            self._refill((kind,))

    def evict(self, text: str) -> bool:
        """Drop the warmed clip of a played pool line from the cache; True when one went."""
        dropped = False
        cache = self._cache
        if cache is not None:
            with contextlib.suppress(Exception):
                dropped = bool(cache.evict(text, INTERVIEWER))
        norm = normalize(text)
        for entries in self._lines.values():
            for entry in entries:
                if entry.norm == norm:
                    entry.warm = False
        return dropped

    async def _after_name_warm(self) -> None:
        """Wait for the scripted name warm (and for a re-warm that replaced it)."""
        if self._name_warm is None:
            return
        for _ in range(16):
            try:
                task = self._name_warm()
            except Exception:  # noqa: BLE001 - no task to wait for
                return
            if not isinstance(task, asyncio.Future) or task.done():
                return
            await asyncio.wait({task})

    async def _warm_loop(self) -> None:
        await self._after_name_warm()
        cache = self._cache
        while self.status != "closed":
            if not self._warm_queue:
                if self._warm_wake is None:
                    return
                self._warm_wake.clear()
                await self._warm_wake.wait()
                continue
            entry = self._warm_queue.popleft()
            if entry.uses:
                entry.queued = False
                continue
            spec = LineSpec(line_id_of(entry.kind), entry.text, persist=False, voice=INTERVIEWER,
                            pool=True)
            try:
                await cache.warm([spec], speaking=self._speaking)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - a clip that cannot be warmed plays live
                self._emit("r1_face_pool_warm", level="warn", error_category=entry.kind,
                           rejection_reason=type(exc).__name__)
            entry.queued = False
            entry.warm = cache.lookup(entry.text, INTERVIEWER) is not None
            if entry.warm:
                gate = entry.kind in (KIND_FIRST, KIND_PAST) and entry.kind not in self._warm_logged
                self._warm_logged.add(entry.kind)
                self._emit(
                    "r1_face_pool_warm",
                    error_category=entry.kind,
                    schema="gate" if gate else "buffer",
                    option_count=sum(self.warm_unused(kind) for kind in KINDS),
                    duration_sec=round(max(0.0, self._clock() - self._started), 3),
                )

    # --------------------------------------------------------------------------- close

    def close(self) -> None:
        """Stop every task of the pool and drop its warmed clips (the call is over)."""
        self.status = "closed"
        for task in list(self._tasks):
            if not task.done():
                task.cancel()
        self._warm_queue.clear()
        if self._warm_wake is not None:
            self._warm_wake.set()
        cache = self._cache
        if cache is not None:
            for entries in self._lines.values():
                for entry in entries:
                    if entry.warm:
                        with contextlib.suppress(Exception):
                            cache.evict(entry.text, INTERVIEWER)
                        entry.warm = False

    # ------------------------------------------------------------------------- helpers

    def _spawn(self, awaitable: Awaitable[Any]) -> asyncio.Future[Any]:
        task = (self._spawn_fn or asyncio.ensure_future)(awaitable)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    def _emit(self, error_type: str, *, level: str = "info", **meta: Any) -> None:
        meta = {key: value for key, value in meta.items() if value is not None}
        try:
            if self._log is not None:
                self._log(error_type, **meta)
            else:
                _note(self._logger, level, error_type, **meta)
        except Exception:  # noqa: BLE001 - logging must never disturb the call
            pass


def _note(logger: Any, level: str, error_type: str, **meta: Any) -> None:
    """One line through the session's own logger (fence 10: this module owns none).

    ``logger`` is the ``StructuredLogger`` that ``r1_session`` hands to ``start_face_pool``;
    with none (a unit test, a pool built by hand) the line is dropped.  Never raises.
    """
    if logger is None:
        return
    try:
        (logger.warn if level == "warn" else logger.info)(
            "unknown_event", error_type=error_type, **meta
        )
    except Exception:  # noqa: BLE001 - logging must never disturb the call
        pass


def _swallow(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


# ======================================================================= session glue


class ModelRunner:
    """R1's own DeepSeek client (never the session's), built on first use with the pool's
    token cap; one call returns ``(text, total_tokens)``.  Thinking stays disabled."""

    def __init__(self, max_tokens: int = POOL_MAX_TOKENS) -> None:
        self._max_tokens = max_tokens
        self._client: Any = None

    async def __call__(self, messages: list[dict[str, str]]) -> tuple[str, int]:
        from livekit.agents import llm as agents_llm

        from r1_llm import assert_thinking_disabled, build_r1_llm

        if self._client is None:
            self._client = build_r1_llm(max_tokens=self._max_tokens)
        chat_ctx = agents_llm.ChatContext.empty()
        for message in messages:
            chat_ctx.add_message(role=message["role"], content=message["content"])
        parts: list[str] = []
        tokens = 0
        async with self._client.chat(chat_ctx=chat_ctx) as stream:
            async for chunk in stream:
                usage = getattr(chunk, "usage", None)
                if usage is not None:
                    assert_thinking_disabled(usage)
                    tokens = int(getattr(usage, "total_tokens", 0) or 0)
                delta = getattr(chunk, "delta", None)
                content = getattr(delta, "content", None)
                if isinstance(content, str):
                    parts.append(content)
        return "".join(parts), tokens


def _session_runner(session: Any) -> Runner | None:
    """R1's client, only when the session has an LLM at all (test fakes have none)."""
    if getattr(getattr(session, "session", None), "llm", None) is None:
        return None
    return ModelRunner()


def face_pool_of(session: Any) -> FaceLinePool | None:
    """The session's pool, or None (switch off, sight off, or not started)."""
    pool = getattr(session, FACE_POOL_ATTR, None)
    return pool if isinstance(pool, FaceLinePool) else None


def start_face_pool(session: Any, logger: Any = None) -> FaceLinePool | None:
    """Start the pool for an activated R1 session; returns at once (None) when the switch is off.

    M2 (review of #649): only for a session that can say face lines: the face switch is on here
    and, before anything is generated, the booking's face mode is ``say`` (``_face_say``).  No
    candidate data goes to the model (no name: ``_system``).  Never raises: anything that goes
    wrong is one log line and no pool.
    """
    if not face_pool_enabled():
        return None
    try:
        sight = step1_sight(session)
        if not sight.switch_on:
            _note(logger, "info", "r1_face_pool_inactive", error_category="sight_off")
            return None
        say = getattr(session, "_face_say", None)
        if getattr(session, "_face_switch", "off") != "on" or not callable(say):
            _note(logger, "info", "r1_face_pool_inactive", error_category="face_off")
            return None
        existing = face_pool_of(session)
        if existing is not None:
            return existing
        pool = FaceLinePool(
            runner=_session_runner(session),
            cache=getattr(session, "_line_cache", None),
            speaking=lambda: getattr(session, "_agent_state", None) == "speaking",
            name_warm=lambda: getattr(session, "_name_warm_task", None),
            spawn=getattr(session, "_spawn", None),
            guard_fields=sight.guard_fields,
            logger=logger,
        )
        setattr(session, FACE_POOL_ATTR, pool)
        pool.start(lambda: bool(sight.active() and say()))
        return pool
    except Exception as exc:  # noqa: BLE001 - the pool must never disturb the interview
        _note(logger, "warn", "r1_face_pool_failed", error_category="start_error",
              rejection_reason=type(exc).__name__)
        return None


def stop_face_pool(session: Any) -> None:
    """Cancel the session's pool tasks at close (nothing to do when it never started)."""
    pool = face_pool_of(session)
    if pool is None:
        return
    with contextlib.suppress(Exception):
        pool.close()
