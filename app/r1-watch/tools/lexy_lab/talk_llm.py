"""``talk``: Lexy's words. Her model streamed, camera questions, and her face-line pool.

- ``StreamingCaller``: ``deepseek-flash`` with thinking disabled (``models.PROVIDERS["deepseek"]``,
  the voice app's settings), streamed over the chat-completions API with aiohttp. One request, a
  hard timeout, no retries; a reasoning delta marks the call failed. The key goes only into the
  Authorization header.
- ``SentenceSplitter``: the streamed text cut into sentences, so the first sentence can be spoken
  while the rest is still being written.
- ``camera_question``: design-v2 section D's triggers, widened as the challenge's Minors ask. A
  closed category or None; it never fires on "I see", "see you", "as you can see" or on screens,
  slides and links.
- ``LinePool``: her face lines, written by her model at start-up in one call and checked one by one
  (at most 16 words, a request where the kind needs one, no accusation, no appearance words, no
  "audio only"). A fixed line is used only for a kind whose generation never succeeded.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from . import ask, scene
from .common import redact
from .models import CallResult, Provider, request_body

# ── her prompts ─────────────────────────────────────────────────────────────

PERSONA = (
    "You are Lexy, a warm, friendly interviewer on a video call with a job candidate. "
    "This is a relaxed practice chat: make small talk and ask simple interview questions, one at a time "
    "(their background, a recent project, why this kind of role, how they handle a tricky situation). "
    "Speak naturally, like a person on a call: one or two short sentences per turn, usually ending with one question. "
    "Never use lists, emojis, stage directions or brackets.\n"
    "Rules about the camera:\n"
    "- You only know what the camera shows when a [camera check: ...] or [compliment option: ...] block is in the "
    "candidate's message. Without one, never comment on how they look or what is around them.\n"
    "- With a camera block, answer only from it. face=present: you can see them. face=absent: you cannot see them right now; "
    "ask them to move back into view. face=unknown: say you can't check the camera right now.\n"
    '- Never say "audio only".\n'
    "- You may mention only what the block says: glasses, their top, facial hair, hair style, a smile, accessories, how "
    "they come across overall, the background, the lighting and how many people are in view. Never mention skin or "
    "complexion, age, gender, ethnicity, weight, body shape, height, any body part below the face, health, headwear or "
    "anything religious, and never identify anyone.\n"
    "- If the block does not answer the question, or the note says unsure, say plainly that you're not sure.\n"
    "- Compliments: only when the message has a [compliment option: ...] block. Then you may add ONE short, warm, "
    "professional compliment in your own words, woven into what you are saying, on exactly one item the block lists "
    '(for example "nice to meet you, and I like the glasses"). Never romantic, never about anyone else in view.'
)
OPENER_USER = "(The call has just connected. Greet the candidate in one short sentence, say you're Lexy, and ask how they're doing.)"

ANSWER_PROMPT = (
    "You are Lexy, a warm interviewer on a video call. Right now the candidate's face is NOT visible on camera "
    "and you have asked them to move back into view. They just said something while out of view. "
    "Reply in ONE short sentence of at most 16 words: answer them truthfully and kindly, then ask them again to move back "
    "into view. It is a routine check so you know you're speaking with them. Never accuse them of anything, never "
    "mention their appearance, never say you can see them."
)

# ── streaming ───────────────────────────────────────────────────────────────


@dataclass
class StreamResult:
    ok: bool
    text: str = ""
    first_token_ms: int | None = None
    total_ms: int = 0
    error: str = ""
    error_detail: str = ""


class StreamingCaller:
    """Streamed chat completions for one provider. Holds the key privately; ``repr`` never shows it."""

    def __init__(self, provider: Provider, key: str, session: Any) -> None:
        self.provider = provider
        self._key = key
        self._session = session

    def __repr__(self) -> str:
        return f"StreamingCaller({self.provider.alias}, model={self.provider.model!r})"

    async def stream(
        self, messages: list[dict[str, Any]], on_delta: Callable[[str], None], *, max_tokens: int = 160, timeout_s: float = 10.0
    ) -> StreamResult:
        import aiohttp

        body = request_body(self.provider, messages, max_tokens=max_tokens, json_mode=False, temperature=0.7)
        body["stream"] = True
        url = self.provider.base_url.rstrip("/") + "/chat/completions"
        start = time.perf_counter()
        parts: list[str] = []
        first: int | None = None
        try:
            async with self._session.post(
                url,
                json=body,
                headers={"Authorization": f"Bearer {self._key}", "Content-Type": "application/json"},
                timeout=aiohttp.ClientTimeout(total=timeout_s),
                allow_redirects=False,
            ) as resp:
                if resp.status != 200:
                    raw = await resp.read()
                    word = "rate_limited" if resp.status == 429 else ("server_error" if resp.status >= 500 else "refused")
                    detail = redact(raw.decode("utf-8", "replace"), [self._key])[:300]
                    return StreamResult(False, total_ms=_ms(start), error=word, error_detail=f"http {resp.status}: {detail}")
                buffer = b""
                async for chunk in resp.content.iter_any():
                    buffer += chunk
                    while b"\n" in buffer:
                        line, buffer = buffer.split(b"\n", 1)
                        delta, done, reasoning = parse_sse_line(line)
                        if reasoning:
                            return StreamResult(False, "".join(parts), first, _ms(start), "reasoning_tokens")
                        if delta:
                            if first is None:
                                first = _ms(start)
                            parts.append(delta)
                            on_delta(delta)
                        if done:
                            return StreamResult(True, "".join(parts), first, _ms(start))
        except TimeoutError:
            return StreamResult(False, "".join(parts), first, _ms(start), "timeout")
        except aiohttp.ClientError as exc:
            return StreamResult(False, "".join(parts), first, _ms(start), "network_error", redact(type(exc).__name__, [self._key]))
        return StreamResult(bool(parts), "".join(parts), first, _ms(start), "" if parts else "bad_response")


def parse_sse_line(line: bytes) -> tuple[str, bool, bool]:
    """(text delta, stream done, a reasoning delta was seen) for one server-sent-events line."""
    text = line.decode("utf-8", "replace").strip()
    if not text.startswith("data:"):
        return "", False, False
    payload = text[5:].strip()
    if payload == "[DONE]":
        return "", True, False
    try:
        data = json.loads(payload)
        choice = (data.get("choices") or [{}])[0]
        delta = choice.get("delta") or {}
    except (ValueError, AttributeError, IndexError, TypeError):
        return "", False, False
    reasoning = bool(delta.get("reasoning_content"))
    return str(delta.get("content") or ""), False, reasoning


def _ms(start: float) -> int:
    return int((time.perf_counter() - start) * 1000)


class SentenceSplitter:
    """Streamed text in, whole sentences out (a sentence ends at . ! or ? followed by a space)."""

    _END = re.compile(r"(?<=[.!?])[\"')\]]*\s+")

    def __init__(self) -> None:
        self._buf = ""

    def feed(self, delta: str) -> list[str]:
        self._buf += delta
        out: list[str] = []
        while True:
            m = self._END.search(self._buf)
            if not m:
                return out
            sentence, self._buf = self._buf[: m.end()].strip(), self._buf[m.end() :]
            if sentence:
                out.append(sentence)

    def flush(self) -> list[str]:
        rest, self._buf = self._buf.strip(), ""
        return [rest] if rest else []


# ── camera questions (design-v2 D, widened per the challenge's Minors) ─────

_SEE = r"(?:see|seem|seeing|view|viewing|spot)"
_ME = r"(?:me|my\s+(?:face|camera|video|cam)|myself)"
_CAMERA_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (name, re.compile(rx, re.IGNORECASE))
    for name, rx in (
        # can / could / do / are you (able to) see me ... ("can you seem me": a speech-to-text variant)
        (
            "see_me",
            rf"\b(?:can|could|do|did|are|were|will|would)\s+you\s+(?:be\s+)?(?:able\s+to\s+|still\s+|now\s+|actually\s+|properly\s+|clearly\s+)*"
            rf"{_SEE}\s+{_ME}\b(?!\s+\w+ing\b)",
        ),
        ("see_me_tag", rf"\byou\s+(?:can|could)\s+(?:still\s+)?{_SEE}\s+{_ME}\s*(?:,\s*|\s+)(?:right|yeah|yes|no|correct|okay|ok)\b"),
        ("see_me_end", rf"\byou\s+(?:can|could)\s+(?:still\s+)?{_SEE}\s+{_ME}\s*\?\s*$"),
        (
            "me_visible",
            r"\bis\s+my\s+(?:face|camera|video|cam)\s+(?:on|working|showing|visible|clear|okay|ok|fine|coming\s+through|in\s+(?:the\s+)?(?:frame|view))\b",
        ),
        ("me_visible", r"\bam\s+i\s+(?:visible|clear|on\s+camera|in\s+(?:the\s+)?(?:frame|view|picture)|showing|coming\s+through)\b"),
        ("me_visible", r"\b(?:is|are)\s+(?:my\s+face|i)\s+(?:properly\s+|fully\s+)?visible\b"),
        ("clothing", r"\bwhat\s+colou?r\s+(?:is|are)\s+my\s+(?:shirt|top|t-shirt|tshirt|jacket|sweater|hoodie|kurta|dress|clothes)\b"),
        ("clothing", r"\bwhat\s+am\s+i\s+wearing\b"),
        ("clothing", r"\bwhat\s+(?:kind|type)\s+of\s+(?:shirt|top|clothes)\b.*\bwearing\b"),
        (
            "glasses",
            r"\b(?:am\s+i\s+wearing|do\s+i\s+(?:have|wear)(?:\s+on)?|have\s+i\s+got)\s+(?:any\s+|my\s+)?(?:glasses|specs|spectacles|sunglasses)\b",
        ),
        ("facial_hair", r"\b(?:do|did)\s+i\s+(?:have|got)\s+(?:a\s+)?(?:beard|moustache|mustache|stubble)\b"),
        ("facial_hair", r"\bam\s+i\s+(?:clean[\s-]shaven|bearded)\b"),
        ("background", r"\bwhat(?:'s|\s+is|\s+do\s+you\s+see|\s+can\s+you\s+see)\s+(?:behind|around)\s+me\b"),
        ("background", r"\bwhat\s+(?:is|does)\s+my\s+(?:background|room|backdrop)\b"),
        ("background", r"\bhow(?:'s|\s+is|\s+does)\s+my\s+(?:background|lighting|light)\b"),
        ("background", r"\bis\s+my\s+(?:lighting|light|background)\s+(?:ok|okay|fine|good|alright|too\s+\w+)\b"),
        ("people", r"\bhow\s+many\s+(?:people|persons|faces|of\s+us)\s+(?:can|do)\s+you\s+(?:see|count)\b"),
        ("people", r"\b(?:can|do)\s+you\s+see\s+(?:anyone|anybody|someone|somebody)\s+(?:else|behind\s+me|with\s+me)\b"),
        (
            "people",
            r"\b(?:can|could|do)\s+you\s+(?:still\s+)?see\s+(?:(?:two|three|multiple|many|more|other|another)\s+){1,2}"
            r"(?:people|peoples|persons|faces|person|face)\b(?=\s*(?:[?.!,]|$|now|here|there|right|on\s+(?:the\s+)?(?:camera|screen|video)|in\s+(?:the\s+)?(?:frame|view|picture|video)))",
        ),
        (
            "people",
            r"\b(?:is|are)\s+there\s+(?:\w+\s+){0,2}(?:people|persons|faces|someone|anyone)\s+(?:else\s+)?(?:in\s+(?:the\s+)?(?:frame|view|picture|video)|behind\s+me|with\s+me)\b",
        ),
        ("describe", r"\bdescribe\s+(?:me|what\s+you\s+(?:can\s+)?see|my\s+(?:background|room|surroundings))\b"),
        ("describe", r"\bwhat\s+(?:do|can)\s+you\s+see\s*(?:\?|$|right\s+now|on\s+(?:the\s+)?(?:camera|screen|video))"),
        ("describe", r"\bhow\s+do\s+i\s+look\b"),
    )
)
_NOT_CAMERA = re.compile(r"\b(?:link|slide|slides|screen\s*share|brochure|document|chat|email|message|point)\b", re.IGNORECASE)


def camera_question(text: str) -> str | None:
    """A closed category when ``text`` asks about the camera or what she can see, else None."""
    t = (text or "").replace("’", "'")
    if not t.strip():
        return None
    for name, rx in _CAMERA_PATTERNS:
        m = rx.search(t)
        if m and not _NOT_CAMERA.search(t[m.start() : m.end() + 25]):
            return name
    return None


_QUESTION_START = re.compile(
    r"^\s*(?:why|what|how|when|where|who|which|can|could|do|does|did|is|are|am|will|would|should|shall|may|have|has)\b", re.IGNORECASE
)


def is_question(text: str) -> bool:
    t = (text or "").strip()
    return bool(t) and (t.endswith("?") or bool(_QUESTION_START.match(t)))


def last_question(text: str) -> str | None:
    """The last sentence of her line that asks something, or None."""
    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", text or "") if s.strip()]
    for s in reversed(sentences):
        if s.endswith("?"):
            return s
    return None


# ── the face-line pool (design-v2 G) ────────────────────────────────────────

KINDS: dict[str, int] = {"first": 4, "repeat": 12, "past": 3, "ack": 4, "stalled": 2, "second_person": 2}
NEEDS_REQUEST = ("first", "repeat", "stalled")
FIXED: dict[str, tuple[str, ...]] = {
    "first": (ask.TRUE_LINES["absent"],),
    "repeat": (
        "I still can't see you. Could you move back in front of the camera?",
        "I've lost you on camera. Could you come back into the frame?",
        "You're still out of view. Could you please step back in front of the camera?",
        "I can't see you on camera yet. Could you move back into the picture, please?",
    ),
    "past": ("You were out of view for a moment there. Thanks for coming back.",),
    "ack": ("There you are, thanks.",),
    "stalled": ("Your video has stopped reaching me. Could you check it's on?",),
    "second_person": ("I think someone else might be in view. Is anyone there with you?",),
}
POOL_PROMPT = (
    "You are Lexy, a warm, friendly interviewer on a video call. Write short lines you will SAY in these moments, "
    "in your own natural spoken words, each one different. Answer with ONE JSON object and nothing else, with exactly these keys, "
    "each a JSON list of strings:\n"
    "\"first\" (4 lines): the candidate's face has just gone out of the camera view. Say you can't see them on camera right now "
    "and ask them to move back into view.\n"
    '"repeat" (12 lines): their face is STILL not visible after you asked. Say it again differently and ask again.\n'
    '"past" (3 lines): their face was out of view for a moment and is already back. Mention it lightly in the past tense.\n'
    '"ack" (4 lines): their face is back in view after you asked. A very short thank-you, like "There you are, thanks."\n'
    '"stalled" (2 lines): their video has stopped reaching you. Ask them to check it is on.\n'
    '"second_person" (2 lines): you think someone else may be in view. Ask kindly, as a question, whether anyone is with them.\n'
    'Rules: at most 16 words per line. Every first, repeat and stalled line asks them to do something ("could you", "please"). '
    "Never accuse them or suggest cheating; it is a routine check. Never mention their appearance, clothes, glasses, face shape, "
    'hair, age, gender or emotion. Never say "audio only". No names, no emojis, no brackets.'
)
_REQUEST = re.compile(
    r"\b(?:could\s+you|can\s+you|would\s+you|will\s+you|please|mind|let's\s+get\s+you|move|come\s+back|step\s+back|check)\b", re.IGNORECASE
)
_ACCUSE = re.compile(
    r"\b(?:cheat\w*|suspicious\w*|suspect\w*|violat\w*|caught|lying|lie|not\s+allowed|against\s+the\s+rules|warn\w*|disqualif\w*|"
    r"penal\w*|fail\w*|report\w*|hiding|hide|sneak\w*|forbidden|rule\s+break\w*|monitor\w*|watching\s+you|proctor\w*|"
    # someone helping him: "is someone there helping you with the answers?"
    r"help(?:s|ing|ed)?\s+you\s+(?:with\s+)?(?:the\s+|your\s+|these\s+|my\s+)?(?:answers?|questions?|interview|test)|"
    r"(?:feed|feeding|prompt|prompting|coach|coaching|assist|assisting)\s+you|telling\s+you\s+(?:what|the\s+answers?)|"
    r"giving\s+you\s+(?:the\s+)?answers?|reading\s+(?:from|off)|outside\s+help|any\s+help\s+from)\b",
    re.IGNORECASE,
)


def accuses(text: str) -> bool:
    """An accusation or a hint of cheating (camera-turn replies and every pool line)."""
    return bool(_ACCUSE.search(text or ""))


#: Her replies: the CONVERSATION-SAFE list (the strict ``scene.forbidden_mentions`` list stays for
#: scene notes and pool lines). No pronouns and no ordinary words (short, old, happy, calm); words
#: and phrases that only ever describe a person's skin, age, gender, ethnicity, weight, body, health,
#: religion or headwear, or put a compliment in a romantic register. The owner allows friendly
#: compliments on the face, hair, beard, jewellery and the overall look (``talk_compliment``).
_REPLY_FORBIDDEN = re.compile(
    r"\b(?:"
    # skin, complexion
    r"skin(?:\s+tone|\s+colou?r)?|complexion\w*|tanned|fair[- ]skinned|dark[- ]skinned|light[- ]skinned|"
    # age
    r"years?\s+old|youthful|elderly|teenager\w*|middle[- ]aged|"
    r"in\s+your\s+(?:twenties|thirties|forties|fifties|sixties|\d0s)|for\s+your\s+age|your\s+age|"
    r"you\s+(?:look|seem|appear)\s+(?:so\s+|very\s+|quite\s+|really\s+)?(?:young|younger|old|older|mature|aged)|"
    # gender
    r"gender\w*|male|female|"
    r"(?:you(?:'re|\s+are)|as|for)\s+a\s+(?:man|woman|girl|boy|guy|lady|gentleman)|"
    # ethnicity, nationality, religion
    r"ethnic\w*|racial\w*|caucasian|caste|religio\w*|"
    r"you\s+(?:look|seem|appear)\s+(?:\w+\s+)?(?:indian|asian|african|european|american|chinese|arab\w*|foreign)|"
    # weight, body shape, size, height, body parts below the face
    r"overweight|underweight|weight\s+loss|lost\s+weight|your\s+weight|chubby|skinny|petite|curvy|"
    r"you\s+(?:look|seem|appear)\s+(?:so\s+|very\s+|quite\s+|really\s+)?(?:fat|thin|slim|tall|short|big|small|fit|"
    r"heavy|skinny|chubby|petite|muscular|toned)\b|"
    r"your\s+(?:body|figure|physique|shape|height|size|arms?|legs?|chest|waist|hips|shoulders|hands?|neck|curves|build)|"
    # romantic or sexual register
    r"sexy|hot\s+(?:look|today)|you(?:'re|\s+are|\s+look)\s+(?:so\s+|very\s+|really\s+)?"
    r"(?:hot|beautiful|gorgeous|handsome|pretty|cute|attractive|stunning)|"
    r"(?:beautiful|gorgeous|nice|great|lovely)\s+(?:figure|body|eyes|lips|legs)|"
    # disability or a medical device
    r"disab\w*|handicap\w*|wheelchair\w*|hearing\s+aids?|crutch\w*|walking\s+stick|prosthe\w*|medical\s+device|"
    # headwear and religious items
    r"hats?|baseball\s+cap|beanies?|turbans?|hijabs?|headscarf|headscarves|scarf|scarves|veils?|dupattas?|headwear|"
    r"bandanas?|burqa|niqab|kippah|yarmulke|bindi|tilak|rosary|cross\s+(?:necklace|pendant)|"
    # emotion read off the face, other than a smile
    r"you\s+(?:look|seem|appear)\s+(?:so\s+|very\s+|a\s+bit\s+|a\s+little\s+|quite\s+|really\s+)?"
    r"(?:nervous|anxious|tired|sad|stressed|upset|angry|worried|scared|sleepy|exhausted|bored|unwell|sick|ill|tense)"
    r")\b",
    re.IGNORECASE,
)


def reply_forbidden(text: str) -> list[str]:
    """The conversation-safe forbidden words and phrases in one of her reply sentences."""
    t = (text or "").replace("’", "'")
    return sorted({" ".join(m.group(0).lower().split()) for m in _REPLY_FORBIDDEN.finditer(t)})


_CLAUSE_SPLIT = re.compile(r"(,\s+|;\s+|\s+[-–—]\s+)")
_FILLER = re.compile(r"^\W*(?:and|but|so|also|too|as\s+well|by\s+the\s+way|anyway|btw|oh|plus)?\W*$", re.IGNORECASE)
_LEAD = re.compile(r"^(?:and|but|so|also|plus)\s+", re.IGNORECASE)


def strip_clauses(sentence: str, bad: Callable[[str], bool]) -> tuple[str, bool]:
    """(the sentence without its clauses for which ``bad`` is true, whether any was removed).
    Clauses are cut at commas, semicolons and dashes; what is left is tidied (no leading "and",
    a capital letter, the sentence's end mark). Only filler left means nothing is left."""
    if not bad(sentence):
        return sentence, False
    pieces = _CLAUSE_SPLIT.split(sentence.strip())
    clauses = pieces[0::2]
    seps = [""] + pieces[1::2]
    end = sentence.strip()[-1] if sentence.strip()[-1:] in ".!?" else "."
    kept: list[tuple[str, str]] = [(seps[i], c) for i, c in enumerate(clauses) if not bad(c)]
    if not kept or all(_FILLER.match(c) for _s, c in kept):
        return "", True
    text = kept[0][1]
    for sep, c in kept[1:]:
        text += sep + c
    text = _LEAD.sub("", text.strip()).strip()
    text = text.rstrip(",;-–— ")
    if text and text[-1] not in ".!?":
        text = text.rstrip(".!?") + end
    return (text[:1].upper() + text[1:]), True


_APPEARANCE = re.compile(
    r"\b(?:glasses|specs|spectacles|shirt|top|beard|moustache|mustache|outfit|wearing|dressed|clothes|look(?:s|ing)?\s+(?:nice|good|great|lovely|sharp))\b",
    re.IGNORECASE,
)
_PAST = re.compile(r"\b(?:was|were|lost|for\s+a\s+(?:moment|second|sec|bit)|earlier|briefly|back)\b", re.IGNORECASE)


def check_line(kind: str, line: str) -> str | None:
    """None when the line may be used for ``kind``, else the closed reason it is dropped."""
    text = " ".join(str(line).split())
    words = len(text.split())
    if not text:
        return "empty"
    if words > 16:
        return "too_long"
    if kind in NEEDS_REQUEST and not _REQUEST.search(text):
        return "no_request"
    if kind == "second_person" and not text.endswith("?"):
        return "not_a_question"
    if _ACCUSE.search(text):
        return "accusation"
    if _APPEARANCE.search(text) or scene.forbidden_mentions(text):
        return "appearance"
    if re.search(r"audio[\s-]*only", text, re.IGNORECASE):
        return "audio_only"
    if kind in ("first", "repeat", "stalled") and ask.check_reply(text, "absent")[1] is not None:
        return "false_claim"
    if kind == "ack" and ask.check_reply(text, "present")[1] is not None:
        return "false_claim"
    if kind == "past" and not _PAST.search(text):
        return "not_past"
    if re.search(r"[\[\]{}<>*#]|https?:", text):
        return "markup"
    return None


@dataclass
class PoolReport:
    ok: bool
    latency_ms: int = 0
    error: str = ""
    kept: dict[str, int] = field(default_factory=dict)
    dropped: list[tuple[str, str, str]] = field(default_factory=list)  # (kind, reason, line)


def parse_pool(text: str) -> tuple[dict[str, list[str]], list[tuple[str, str, str]], str]:
    """(kept lines per kind, dropped (kind, reason, line), "ok" or a closed word)."""
    try:
        obj = json.loads((text or "").strip())
    except ValueError:
        return {}, [], "not_json"
    if not isinstance(obj, dict):
        return {}, [], "not_object"
    kept: dict[str, list[str]] = {}
    dropped: list[tuple[str, str, str]] = []
    for kind in KINDS:
        values = obj.get(kind)
        if not isinstance(values, list):
            continue
        for raw in values:
            if not isinstance(raw, str):
                continue
            line = " ".join(raw.split())
            reason = check_line(kind, line)
            if reason is None and line.lower() in {x.lower() for x in kept.get(kind, [])}:
                reason = "duplicate"
            if reason is None:
                kept.setdefault(kind, []).append(line)
            else:
                dropped.append((kind, reason, line))
    return kept, dropped, "ok"


class LinePool:
    """Her face lines per kind; ``take`` never repeats a line the episode already used (while it can)."""

    def __init__(self) -> None:
        self.generated: dict[str, list[str]] = {}
        self._uses: dict[str, int] = {}
        self._last: dict[str, str] = {}

    def install(self, kept: Mapping[str, list[str]]) -> None:
        for kind, lines in kept.items():
            if lines:
                self.generated[kind] = list(lines)

    def source(self, kind: str) -> str:
        return "generated" if self.generated.get(kind) else "fixed"

    def lines(self, kind: str) -> list[str]:
        """The generated lines; when fewer came back than were asked for (``KINDS``), the fixed
        lines are added, so a short pool still gives a different line every time."""
        generated = list(self.generated.get(kind) or [])
        if len(generated) >= KINDS.get(kind, 0):
            return generated
        return generated + [x for x in FIXED.get(kind, ()) if x not in generated]

    def all_lines(self) -> list[tuple[str, str]]:
        return [(kind, line) for kind in KINDS for line in self.lines(kind)]

    def take(self, kind: str, used: set[str] | frozenset[str] = frozenset()) -> tuple[str, str]:
        """(line, "generated" | "fixed"). Unused-in-this-episode lines first, least used overall
        first, and never the line said last for this kind while another exists."""
        options = self.lines(kind)
        fresh = [x for x in options if x not in used] or [x for x in options if x != self._last.get(kind)] or options
        line = min(fresh, key=lambda x: (self._uses.get(x, 0), options.index(x)))
        self._uses[line] = self._uses.get(line, 0) + 1
        self._last[kind] = line
        return line, ("generated" if line in (self.generated.get(kind) or []) else "fixed")


async def generate_pool(caller: Any, timeout_s: float = 12.0) -> tuple[dict[str, list[str]], PoolReport]:
    """One model call for the whole pool (JSON mode)."""
    res: CallResult = await caller.call(
        [{"role": "user", "content": POOL_PROMPT}], max_tokens=900, timeout_s=timeout_s, json_mode=True, temperature=0.9
    )
    if not res.ok:
        return {}, PoolReport(False, res.latency_ms, res.error)
    kept, dropped, status = parse_pool(res.text)
    report = PoolReport(
        status == "ok" and bool(kept), res.latency_ms, "" if status == "ok" else status, {k: len(v) for k, v in kept.items()}, dropped
    )
    return kept, report


def answer_ok(text: str) -> bool:
    """A held-turn answer during an episode: short, true while absent, repeats the request."""
    t = " ".join((text or "").split())
    return (
        bool(t)
        and len(t.split()) <= 25
        and bool(_REQUEST.search(t))
        and not _ACCUSE.search(t)
        and not _APPEARANCE.search(t)
        and not scene.forbidden_mentions(t)
        and ask.check_reply(t, "absent")[1] is None
    )
