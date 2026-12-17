"""Lexy's words about what she sees: the compliment rules and the scene's text checks.

A port of the lab's ``talk_compliment.py`` plus, from ``talk_llm.py``, the conversation-safe
forbidden list (``reply_forbidden``), the clause cutter (``strip_clauses``), the accusation check
(``accuses``) and the camera-question categories (``scene_question``).  Pure functions and one small
state object: no I/O, no SDK, nothing here logs.  The owner's rules (``briefs/pr12-notes.md``):

- WHAT: only what the scene note says, on one of ``SUBJECTS``: glasses, the top (colour or type),
  the background or room, the lighting, a smile (the face in a friendly general way), the hair
  style, a beard or moustache, jewellery named generically and the overall look ("you look sharp",
  which is how "body" is done).  Never skin, age, gender, ethnicity, weight, body shape, a body part
  below the face, a romantic register, disability, religious dress or another person
  (``reply_forbidden`` removes those anywhere in her replies).
- WHEN: one unprompted compliment per interview (offered on at most ``MAX_OFFERS`` turns until she
  gives one) and at most one more when she answers a camera question, on a different subject.
- CERTAINTY (M10): the five measured subjects need a confident note; the four unmeasured ones
  (``UNMEASURED``) also need the previous note of the same epoch, at most 60 s older, to agree.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

SUBJECTS = (
    "glasses", "top", "background", "lighting", "smile", "hair", "facial_hair", "accessories",
    "overall_look",
)
#: measured from the frame by the watcher's model with good accuracy (lab): confidence is enough
MEASURED = ("glasses", "top", "background", "lighting", "facial_hair")
#: not measured at 360p: two agreeing notes are needed (M10)
UNMEASURED = ("smile", "hair", "accessories", "overall_look")
FRESH_MS = 10_000
MAX_OFFERS = 3
#: the previous note backs an unmeasured subject only when at most this much older (M10)
AGREE_WINDOW_MS = 60_000
#: the note field behind each unmeasured subject
_FIELD = {"smile": "smiling", "hair": "hair", "overall_look": "overall_look"}

# ---------------------------------------------------------------------- the clause cutter

_CLAUSE_SPLIT = re.compile(r"(,\s+|;\s+|\s+[-–—]\s+)")
_FILLER = re.compile(
    r"^\W*(?:and|but|so|also|too|as\s+well|by\s+the\s+way|anyway|btw|oh|plus)?\W*$",
    re.IGNORECASE,
)
_LEAD = re.compile(r"^(?:and|but|so|also|plus)\s+", re.IGNORECASE)


def strip_clauses(sentence: str, bad: Callable[[str], bool]) -> tuple[str, bool]:
    """(the sentence without its clauses for which ``bad`` is true, whether any was removed).

    Clauses are cut at commas, semicolons and dashes; what is left is tidied (no leading "and",
    a capital letter, the sentence's end mark).  Only filler left means nothing is left."""
    if not bad(sentence):
        return sentence, False
    pieces = _CLAUSE_SPLIT.split(sentence.strip())
    clauses = pieces[0::2]
    seps = [""] + pieces[1::2]
    end = sentence.strip()[-1] if sentence.strip()[-1:] in ".!?" else "."
    kept = [(seps[i], c) for i, c in enumerate(clauses) if not bad(c)]
    if len(kept) == len(clauses) and len(clauses) > 1:
        return sentence, False  # no single clause is at fault: the sentence stays
    if not kept or all(_FILLER.match(c) for _s, c in kept):
        return "", True
    text = kept[0][1]
    for sep, clause in kept[1:]:
        text += sep + clause
    text = _LEAD.sub("", text.strip()).strip()
    text = text.rstrip(",;-–— ")
    if text and text[-1] not in ".!?":
        text = text.rstrip(".!?") + end
    return (text[:1].upper() + text[1:]), True


# ---------------------------------------------------------------------- never said, never accused

_ACCUSE = re.compile(
    r"\b(?:cheat\w*|suspicious\w*|suspect\w*|violat\w*|caught|lying|lie|not\s+allowed|"
    r"against\s+the\s+rules|warn\w*|disqualif\w*|penal\w*|fail\w*|report\w*|hiding|hide|sneak\w*|"
    r"forbidden|rule\s+break\w*|monitor\w*|watching\s+you|proctor\w*|"
    r"help(?:s|ing|ed)?\s+you\s+(?:with\s+)?(?:the\s+|your\s+|these\s+|my\s+)?"
    r"(?:answers?|questions?|interview|test)|"
    r"(?:feed|feeding|prompt|prompting|coach|coaching|assist|assisting)\s+you|"
    r"telling\s+you\s+(?:what|the\s+answers?)|giving\s+you\s+(?:the\s+)?answers?|"
    r"reading\s+(?:from|off)|outside\s+help|any\s+help\s+from|getting\s+help|"
    r"help\s+from\s+(?:someone|somebody|anyone|anybody))\b",
    re.IGNORECASE,
)


def accuses(text: str) -> bool:
    """An accusation or a hint of cheating (scene and second-person turns, the ask line)."""
    return bool(_ACCUSE.search(text or ""))


#: Her replies: the conversation-safe list.  Words and phrases that only ever describe a person's
#: skin, age, gender, ethnicity, weight, body, health, religion or headwear, or put a compliment in
#: a romantic register.  The owner allows friendly compliments on the face, hair, beard, jewellery
#: and the overall look.
_REPLY_FORBIDDEN = re.compile(
    r"\b(?:"
    r"skin(?:\s+tone|\s+colou?r)?|complexion\w*|tanned|fair[- ]skinned|dark[- ]skinned|"
    r"light[- ]skinned|"
    r"years?\s+old|youthful|elderly|teenager\w*|middle[- ]aged|"
    r"in\s+your\s+(?:twenties|thirties|forties|fifties|sixties|\d0s)|for\s+your\s+age|your\s+age|"
    r"you\s+(?:look|seem|appear)\s+(?:so\s+|very\s+|quite\s+|really\s+)?"
    r"(?:young|younger|old|older|mature|aged)|"
    r"gender\w*|male|female|"
    r"(?:you(?:'re|\s+are)|as|for)\s+a\s+(?:man|woman|girl|boy|guy|lady|gentleman)|"
    r"ethnic\w*|racial\w*|caucasian|caste|religio\w*|"
    r"you\s+(?:look|seem|appear)\s+(?:\w+\s+)?"
    r"(?:indian|asian|african|european|american|chinese|arab\w*|foreign)|"
    r"overweight|underweight|weight\s+loss|lost\s+weight|your\s+weight|chubby|skinny|petite|curvy|"
    r"you\s+(?:look|seem|appear)\s+(?:so\s+|very\s+|quite\s+|really\s+)?"
    r"(?:fat|thin|slim|tall|short|big|small|fit|heavy|skinny|chubby|petite|muscular|toned)\b|"
    r"your\s+(?:body|figure|physique|shape|height|size|arms?|legs?|chest|waist|hips|shoulders|"
    r"hands?|neck|curves|build)|"
    r"sexy|hot\s+(?:look|today)|you(?:'re|\s+are|\s+look)\s+(?:so\s+|very\s+|really\s+)?"
    r"(?:hot|beautiful|gorgeous|handsome|pretty|cute|attractive|stunning)|"
    r"(?:beautiful|gorgeous|nice|great|lovely)\s+(?:figure|body|eyes|lips|legs)|"
    r"disab\w*|handicap\w*|wheelchair\w*|hearing\s+aids?|crutch\w*|walking\s+stick|prosthe\w*|"
    r"medical\s+device|"
    r"hats?|baseball\s+cap|beanies?|turbans?|hijabs?|headscarf|headscarves|scarf|scarves|veils?|"
    r"dupattas?|headwear|bandanas?|burqa|niqab|kippah|yarmulke|bindi|tilak|rosary|"
    r"cross\s+(?:necklace|pendant)|"
    r"you\s+(?:look|seem|appear)\s+(?:so\s+|very\s+|a\s+bit\s+|a\s+little\s+|quite\s+|really\s+)?"
    r"(?:nervous|anxious|tired|sad|stressed|upset|angry|worried|scared|sleepy|exhausted|bored|"
    r"unwell|sick|ill|tense)"
    r")\b",
    re.IGNORECASE,
)


def reply_forbidden(text: str) -> list[str]:
    """The conversation-safe forbidden words and phrases in one of her reply sentences."""
    t = (text or "").replace("’", "'")
    return sorted({" ".join(m.group(0).lower().split()) for m in _REPLY_FORBIDDEN.finditer(t)})


# ---------------------------------------------------------------------- questions about the scene

_SEE = r"(?:see|seem|seeing|view|viewing|spot)"
_ME = r"(?:me|my\s+(?:face|camera|video|cam)|myself)"
_SCENE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (name, re.compile(rx, re.IGNORECASE))
    for name, rx in (
        (
            "see_me",
            r"\b(?:can|could|do|did|are|were|will|would)\s+you\s+(?:be\s+)?"
            r"(?:able\s+to\s+|still\s+|now\s+|actually\s+|properly\s+|clearly\s+)*"
            rf"{_SEE}\s+{_ME}\b(?!\s+\w+ing\b)",
        ),
        (
            "see_me_tag",
            rf"\byou\s+(?:can|could)\s+(?:still\s+)?{_SEE}\s+{_ME}\s*(?:,\s*|\s+)"
            r"(?:right|yeah|yes|no|correct|okay|ok)\b",
        ),
        ("see_me_end", rf"\byou\s+(?:can|could)\s+(?:still\s+)?{_SEE}\s+{_ME}\s*\?\s*$"),
        (
            "me_visible",
            r"\bis\s+my\s+(?:face|camera|video|cam)\s+(?:on|working|showing|visible|clear|okay|ok|"
            r"fine|coming\s+through|in\s+(?:the\s+)?(?:frame|view))\b",
        ),
        (
            "me_visible",
            r"\bam\s+i\s+(?:visible|clear|on\s+camera|in\s+(?:the\s+)?(?:frame|view|picture)|"
            r"showing|coming\s+through)\b",
        ),
        ("me_visible", r"\b(?:is|are)\s+(?:my\s+face|i)\s+(?:properly\s+|fully\s+)?visible\b"),
        (
            "clothing",
            r"\bwhat\s+colou?r\s+(?:is|are)\s+my\s+(?:shirt|top|t-shirt|tshirt|jacket|sweater|"
            r"hoodie|kurta|dress|clothes)\b",
        ),
        ("clothing", r"\bwhat\s+am\s+i\s+wearing\b"),
        ("clothing", r"\bwhat\s+(?:kind|type)\s+of\s+(?:shirt|top|clothes)\b.*\bwearing\b"),
        (
            "glasses",
            r"\b(?:am\s+i\s+wearing|do\s+i\s+(?:have|wear)(?:\s+on)?|have\s+i\s+got)\s+"
            r"(?:any\s+|my\s+)?(?:glasses|specs|spectacles|sunglasses)\b",
        ),
        ("facial_hair", r"\b(?:do|did)\s+i\s+(?:have|got)\s+(?:a\s+)?(?:beard|moustache|mustache|"
                        r"stubble)\b"),
        ("facial_hair", r"\bam\s+i\s+(?:clean[\s-]shaven|bearded)\b"),
        (
            "background",
            r"\bwhat(?:'s|\s+is|\s+do\s+you\s+see|\s+can\s+you\s+see)\s+(?:behind|around)\s+me\b",
        ),
        ("background", r"\bwhat\s+(?:is|does)\s+my\s+(?:background|room|backdrop)\b"),
        ("background", r"\bhow(?:'s|\s+is|\s+does)\s+my\s+(?:background|lighting|light)\b"),
        (
            "background",
            r"\bis\s+my\s+(?:lighting|light|background)\s+"
            r"(?:ok|okay|fine|good|alright|too\s+\w+)\b",
        ),
        (
            "people",
            r"\bhow\s+many\s+(?:people|persons|faces|of\s+us)\s+(?:can|do)\s+you\s+"
            r"(?:see|count)\b",
        ),
        (
            "people",
            r"\b(?:can|do)\s+you\s+see\s+(?:anyone|anybody|someone|somebody)\s+"
            r"(?:else|behind\s+me|with\s+me)\b",
        ),
        (
            "people",
            r"\b(?:can|could|do)\s+you\s+(?:still\s+)?see\s+"
            r"(?:(?:two|three|multiple|many|more|other|another)\s+){1,2}"
            r"(?:people|peoples|persons|faces|person|face)\b"
            r"(?=\s*(?:[?.!,]|$|now|here|there|right|"
            r"on\s+(?:the\s+)?(?:camera|screen|video)|"
            r"in\s+(?:the\s+)?(?:frame|view|picture|video)))",
        ),
        (
            "people",
            r"\b(?:is|are)\s+there\s+(?:\w+\s+){0,2}(?:people|persons|faces|someone|anyone)\s+"
            r"(?:else\s+)?(?:in\s+(?:the\s+)?(?:frame|view|picture|video)|behind\s+me|with\s+me)\b",
        ),
        (
            "describe",
            r"\bdescribe\s+(?:me|what\s+you\s+(?:can\s+)?see|"
            r"my\s+(?:background|room|surroundings))\b",
        ),
        (
            "describe",
            r"\bwhat\s+(?:do|can)\s+you\s+see\s*(?:\?|$|right\s+now|on\s+(?:the\s+)?"
            r"(?:camera|screen|video))",
        ),
        ("describe", r"\bhow\s+do\s+i\s+look\b"),
    )
)
_NOT_CAMERA = re.compile(
    r"\b(?:link|slide|slides|screen\s*share|brochure|document|chat|email|message|point)\b",
    re.IGNORECASE,
)


def scene_question(text: str | None) -> str | None:
    """A closed category when ``text`` asks about the camera or what she can see, else None."""
    t = (text or "").replace("’", "'")
    if not t.strip():
        return None
    for name, rx in _SCENE_PATTERNS:
        m = rx.search(t)
        if m and not _NOT_CAMERA.search(t[m.start(): m.end() + 25]):
            return name
    return None


# ---------------------------------------------------------------------- finding a compliment

_NOUNS: dict[str, str] = {
    "glasses": r"(?:sun)?glasses|specs|spectacles|frames",
    "top": (
        r"t-shirt|tshirt|tee|shirt|blouse|sweater|jumper|hoodie|sweatshirt|pullover|jacket|blazer|"
        r"coat|kurta|tunic|dress|outfit|clothes|attire|"
        r"top(?!\s+(?:priority|priorities|performers?|candidates?|tier|notch|level|three|five|ten|"
        r"skills?|of|spot|choice|pick|sellers?|talent|marks?))"
    ),
    "background": (
        r"background(?!\s+(?:in|as|with|of|and|check|knowledge|experience))|backdrop|"
        r"room(?!\s+(?:for|to))|surroundings|shelves|shelf|bookshelf|bookshelves|bookcase|window|"
        r"garden|plants?|wall|(?<!big\s)picture|poster|painting|artwork|lamp"
    ),
    "lighting": r"lighting|light(?!\s+(?:on|of|touch|bulb))|set-up|setup",
    "smile": r"smile",
    "hair": r"(?<!facial\s)hair(?:cut|style|do)?|ponytail",
    "facial_hair": r"beard|moustache|mustache|stubble|facial\s+hair",
    "accessories": (
        r"earrings?|necklaces?|rings(?!\s+to)|ring(?!\s+to)|watch(?:es)?|bracelets?|jewellery|"
        r"jewelry|accessories"
    ),
    "overall_look": (
        r"posture|look(?!\s+(?:at|into|for|forward|over|around|of|like))|style(?!\s+of)|"
        r"presence(?!\s+(?:on|in|of))"
    ),
}
_ADJ = (
    r"nice|lovely|great|good|beautiful|cool|smart|sharp|stylish|neat|tidy|cosy|cozy|bright|fun|"
    r"elegant|classy|fantastic|wonderful|pleasant|awesome|amazing|warm|cheerful|striking|fab|"
    r"fabulous|brilliant|perfect|excellent|super|bold|vibrant|gorgeous|charming|refreshing"
)
_VERB = (
    r"i\s+(?:really\s+|do\s+|just\s+)?(?:like|love|dig|admire)|love|loving|liking|"
    r"(?:big\s+)?fan\s+of|compliments?\s+(?:on|to)"
)
_DET = r"your|the|that|those|this|these"
_GAP = r"(?:[\w'-]+\s+){0,2}?"
_LOOK_FACE = r"bright(?:[- ]eyed)?|fresh|cheerful|happy|radiant"
_LOOK_OVERALL = (
    r"sharp|smart|professional|polished|great|good|nice|lovely|well[\s-]+put[\s-]+together|"
    r"put[\s-]+together|well[\s-]+dressed|elegant|classy|stylish|neat|ready|calm|confident|"
    r"comfortable|relaxed|dapper|wonderful|fantastic|amazing|well"
)


def _patterns(noun: str) -> list[re.Pattern[str]]:
    rx = [
        rf"\b(?:{_ADJ})\s+{_GAP}(?:{noun})\b",
        rf"\b(?:{_VERB})\s+(?:{_DET})\s+{_GAP}(?:{noun})\b",
        rf"\b(?:{_DET})\s+{_GAP}(?:{noun})\s+(?:(?:is|are|looks?|really|very|so|seems?|'s)\s+)"
        rf"{{1,3}}(?:a\s+)?(?:{_ADJ})\b",
        rf"\b(?:{noun})\s+(?:really\s+|totally\s+)?suits?\s+you\b",
    ]
    return [re.compile(x, re.IGNORECASE) for x in rx]


_FIND: dict[str, list[re.Pattern[str]]] = {s: _patterns(n) for s, n in _NOUNS.items()}
_YOU_LOOK = re.compile(
    r"\byou(?:'re|\s+are)?\s+(?:look|looking|looks)\s+"
    r"(?:really\s+|very\s+|so\s+|quite\s+|super\s+)?"
    rf"(?:(?P<face>{_LOOK_FACE})|(?P<overall>{_LOOK_OVERALL}))\b",
    re.IGNORECASE,
)
_SMILING = re.compile(r"\byou(?:'re|\s+are)\s+smiling\b", re.IGNORECASE)


def find(text: str) -> list[str]:
    """The compliment subjects in ``text`` (in order, with repeats), or [] when it has none."""
    t = (text or "").replace("’", "'")
    hits: list[tuple[int, str]] = []
    for subject, patterns in _FIND.items():
        for rx in patterns:
            hits += [(m.start(), subject) for m in rx.finditer(t)]
    for m in _YOU_LOOK.finditer(t):
        hits.append((m.start(), "smile" if m.group("face") else "overall_look"))
    hits += [(m.start(), "smile") for m in _SMILING.finditer(t)]
    return [s for _p, s in sorted(set(hits))]


# ---------------------------------------------------------------------- the note behind it

_COLOURS = {
    "black": "black", "white": "white", "grey": "grey", "gray": "grey", "blue": "blue",
    "navy": "blue", "green": "green", "red": "red", "maroon": "red", "yellow": "yellow",
    "orange": "orange", "pink": "pink", "purple": "purple", "violet": "purple", "brown": "brown",
    "beige": "beige", "cream": "beige", "multicoloured": "multicoloured",
    "multicolored": "multicoloured", "colourful": "multicoloured", "colorful": "multicoloured",
    # colours the note never has: any of them is a wrong value
    "gold": "?", "golden": "?", "silver": "?", "teal": "?", "turquoise": "?", "blond": "?",
    "blonde": "?",
}
_COLOUR_RX = re.compile(r"\b(" + "|".join(_COLOURS) + r")\b", re.IGNORECASE)
_TOP_TYPES = {
    "collared_shirt": ("shirt", "collar", "collared"),
    "t_shirt": ("t-shirt", "tshirt", "tee", "shirt"),
    "sweater_or_hoodie": ("sweater", "jumper", "hoodie", "sweatshirt", "pullover"),
    "jacket_or_blazer": ("jacket", "blazer", "coat"),
    "kurta_or_tunic": ("kurta", "tunic"),
    "dress_or_top": ("dress", "blouse"),
}
_TYPE_RX = re.compile(
    r"\b(t-shirt|tshirt|tee|shirt|collar|collared|sweater|jumper|hoodie|sweatshirt|pullover|"
    r"jacket|blazer|coat|kurta|tunic|dress|blouse)\b",
    re.IGNORECASE,
)
_TYPE_PHRASE = {
    "collared_shirt": "shirt", "t_shirt": "t-shirt", "sweater_or_hoodie": "sweater",
    "jacket_or_blazer": "jacket", "kurta_or_tunic": "kurta", "dress_or_top": "top",
}


def _objects(note: Mapping[str, Any]) -> list[Any]:
    return list(note.get("objects") or [])


_BG_SPECIFIC: tuple[tuple[re.Pattern[str], Callable[[Mapping[str, Any]], bool]], ...] = (
    (
        re.compile(r"\b(?:shelves|shelf|bookshelf|bookshelves|bookcase)\b", re.I),
        lambda n: n.get("background_kind") == "shelves",
    ),
    (re.compile(r"\bwindow\b", re.I), lambda n: n.get("background_kind") == "window"),
    (re.compile(r"\bgarden\b", re.I), lambda n: n.get("background_kind") == "outdoors"),
    (
        re.compile(r"\bwall\b", re.I),
        lambda n: n.get("background_kind") in ("plain_wall", "room"),
    ),
    (re.compile(r"\bplants?\b", re.I), lambda n: "plant" in _objects(n)),
    (
        re.compile(r"\b(?:picture|poster|painting|artwork)\b", re.I),
        lambda n: "picture_or_poster" in _objects(n),
    ),
    (re.compile(r"\blamp\b", re.I), lambda n: "lamp" in _objects(n)),
)
_HAIR_LENGTH = (
    (re.compile(r"\bshort\b", re.I), "short"),
    (re.compile(r"\blong\b", re.I), "long"),
    (re.compile(r"\b(?:medium|shoulder[- ]length)\b", re.I), "medium"),
    (re.compile(r"\b(?:tied[- ](?:back|up)|ponytail|bun)\b", re.I), "tied_back"),
)
_HAIR_UNVERIFIABLE = re.compile(
    r"\b(?:blond\w*|brunette|dark|grey|gray|silver|curly|curls|wavy|straight|dyed|highlights|"
    r"thick|thin|bald\w*)\b",
    re.I,
)
_FACIAL = (
    (re.compile(r"\bbeard\b", re.I), "beard"),
    (re.compile(r"\bmou?stache|mustache\b", re.I), "moustache"),
    (re.compile(r"\bstubble\b", re.I), "stubble"),
)
_ITEMS = (
    (re.compile(r"\bearrings?\b", re.I), "earrings"),
    (re.compile(r"\bnecklaces?\b", re.I), "necklace"),
    (re.compile(r"\brings?\b", re.I), "ring"),
    (re.compile(r"\bwatch(?:es)?\b", re.I), "watch"),
    (re.compile(r"\bbracelets?\b", re.I), "bracelet"),
)
_FORMALISH = re.compile(
    r"\b(?:sharp|smart|professional|polished|put[\s-]+together|well[\s-]+dressed|elegant|classy|"
    r"dapper)\b",
    re.I,
)
_CASUALISH = re.compile(r"\b(?:comfortable|relaxed|casual)\b", re.I)


def _real_items(note: Mapping[str, Any]) -> list[str]:
    return [x for x in (note.get("accessories") or []) if x not in ("none", "unsure")]


def note_subjects(note: Mapping[str, Any]) -> dict[str, str]:
    """{subject: what the note says about it} for every subject the note can back."""
    out: dict[str, str] = {}
    if note.get("glasses") == "yes":
        out["glasses"] = "their glasses"
    colour, kind = note.get("top_colour"), note.get("top_type")
    if kind != "not_visible" and not (
        kind in (None, "unsure", "other") and colour in (None, "unsure")
    ):
        if colour in (None, "unsure"):
            c = ""
        else:
            c = "colourful " if colour == "multicoloured" else f"{colour} "
        out["top"] = f"their {c}{_TYPE_PHRASE.get(str(kind), 'top')}"
    bg = note.get("background_kind")
    if bg not in (None, "unsure"):
        place = {
            "plain_wall": "the plain wall behind them",
            "room": "the room behind them",
            "shelves": "the shelves behind them",
            "window": "the window behind them",
            "outdoors": "the outdoor view behind them",
            "virtual_or_blurred": "their background",
        }.get(str(bg))
        if place is not None:
            extras = [
                w for o, w in (("plant", "a plant"), ("picture_or_poster", "a picture"),
                               ("lamp", "a lamp"))
                if o in _objects(note)
            ]
            out["background"] = place + (f" (with {' and '.join(extras)})" if extras else "")
    if note.get("lighting") == "good":
        out["lighting"] = "their lighting and set-up"
    if note.get("smiling") == "yes":
        out["smile"] = "their smile"
    hair = note.get("hair")
    if hair in ("short", "medium", "long"):
        out["hair"] = f"their {hair} hair"
    elif hair == "tied_back":
        out["hair"] = "their tied-back hair"
    if note.get("facial_hair") in ("beard", "moustache", "stubble"):
        out["facial_hair"] = f"their {note['facial_hair']}"
    items = _real_items(note)
    if items:
        out["accessories"] = "their " + " and ".join(items)
    look = note.get("overall_look")
    if look in ("formal", "smart_casual", "casual"):
        out["overall_look"] = {
            "formal": "how they come across: smart and professional",
            "smart_casual": "how they come across: smart and put together",
            "casual": "how they come across: relaxed and comfortable",
        }[str(look)]
    return out


def value_ok(subject: str, clause: str, note: Mapping[str, Any]) -> bool:
    """The compliment in ``clause`` on ``subject`` says only what the note says."""
    if subject not in note_subjects(note):
        return False
    colours = [_COLOURS[m.group(1).lower()] for m in _COLOUR_RX.finditer(clause)]
    if subject == "top":
        if any(c != note.get("top_colour") for c in colours):
            return False
        types = [m.group(1).lower() for m in _TYPE_RX.finditer(clause)]
        allowed = _TOP_TYPES.get(str(note.get("top_type")), ())
        return all(t in allowed for t in types)
    if colours:
        return False  # the note has no colour for anything but the top
    if subject == "glasses":
        return not re.search(r"\bsunglasses\b", clause, re.I)
    if subject == "background":
        return all(ok(note) for rx, ok in _BG_SPECIFIC if rx.search(clause))
    if subject == "hair":
        if _HAIR_UNVERIFIABLE.search(clause):
            return False
        return all(note.get("hair") == v for rx, v in _HAIR_LENGTH if rx.search(clause))
    if subject == "facial_hair":
        return all(note.get("facial_hair") == v for rx, v in _FACIAL if rx.search(clause))
    if subject == "accessories":
        items = _real_items(note)
        return all(v in items for rx, v in _ITEMS if rx.search(clause))
    if subject == "overall_look":
        look = note.get("overall_look")
        if _FORMALISH.search(clause) and look not in ("formal", "smart_casual"):
            return False
        return not (_CASUALISH.search(clause) and look not in ("casual", "smart_casual"))
    return True  # lighting, smile: being backed by the note is the whole check


# ---------------------------------------------------------------------- the certainty rule (M10)


def certain(
    subject: str,
    note: Mapping[str, Any] | None,
    previous: Mapping[str, Any] | None,
    clause: str | None = None,
) -> bool:
    """M10: may ``subject`` be complimented from ``note`` (with ``previous``, the valid note before
    it of the same epoch, at most ``AGREE_WINDOW_MS`` older, or None)?

    Measured subjects need a confident note.  Unmeasured ones need both notes confident with the
    same definite value; for ``accessories`` the same item (``clause`` names it, else any item both
    notes hold)."""
    if note is None or note.get("confidence") != "high" or subject not in note_subjects(note):
        return False
    if subject in MEASURED:
        return True
    if previous is None or previous.get("confidence") != "high":
        return False
    if subject == "accessories":
        both = set(_real_items(note)) & set(_real_items(previous))
        if "unsure" in (note.get("accessories") or []) or "unsure" in (
            previous.get("accessories") or []
        ):
            return False
        if clause is None:
            return bool(both)
        named = [v for rx, v in _ITEMS if rx.search(clause)]
        return all(v in both for v in named) if named else bool(both)
    key = _FIELD[subject]
    value = note.get(key)
    return value not in (None, "unsure", "not_visible") and previous.get(key) == value


def certain_subjects(
    note: Mapping[str, Any], previous: Mapping[str, Any] | None
) -> dict[str, str]:
    """``note_subjects`` without the subjects the certainty rule leaves out (the offer's list)."""
    out = {k: v for k, v in note_subjects(note).items() if certain(k, note, previous)}
    if "accessories" in out and previous is not None:
        both = [x for x in _real_items(note) if x in _real_items(previous)]
        out["accessories"] = "their " + " and ".join(both)
    return out


def eligible(
    note: Mapping[str, Any] | None,
    note_age_ms: int | None,
    presence: str,
    faces: int,
    episode_open: bool,
    other_line: bool = False,
) -> str | None:
    """None when a compliment may be offered now, else the closed reason it may not."""
    if episode_open:
        return "face_missing"
    if other_line:
        return "face_line"
    if note is None or note_age_ms is None:
        return "no_note"
    if note_age_ms > FRESH_MS:
        return "stale_note"
    if note.get("confidence") != "high":
        return "low_confidence"
    if presence != "present" or note.get("main_face_visible") != "yes":
        return "no_face"
    if faces != 1 or note.get("faces") != "1" or note.get("other_people") != "no":
        return "others_in_view"
    return None


def option_block(subjects: Mapping[str, str]) -> str:
    """The turn's ``[compliment option: ...]`` block (only fresh, closed facts from the note)."""
    return (
        "[compliment option: at most one, only if it fits naturally: "
        + "; ".join(f"{k} = {v}" for k, v in subjects.items())
        + "]"
    )


# ---------------------------------------------------------------------- one interview's state


@dataclass
class Compliments:
    """The compliments of one interview (once-only holds for its whole life: a rejoin keeps the
    interview object, and a worker restart ends the interview)."""

    enabled: bool = True
    max_offers: int = MAX_OFFERS
    given: list[dict[str, Any]] = field(default_factory=list)
    offers: int = 0
    removed: list[str] = field(default_factory=list)

    @property
    def subjects(self) -> set[str]:
        return {g["subject"] for g in self.given}

    @property
    def unprompted_given(self) -> bool:
        return any(g["unprompted"] for g in self.given)

    @property
    def prompted_given(self) -> bool:
        return any(not g["unprompted"] for g in self.given)

    def options(
        self,
        *,
        camera: str | None,
        note: Mapping[str, Any] | None,
        note_age_ms: int | None,
        presence: str,
        faces: int,
        episode_open: bool,
        other_line: bool = False,
        previous: Mapping[str, Any] | None = None,
        count: bool = True,
    ) -> tuple[dict[str, str], str]:
        """(the subjects she may compliment on this turn, "" or the closed reason there are none).

        ``count``: an unprompted offer uses one of ``max_offers`` (the session counts it only when
        the reply carrying it is generated, so a discarded speculation uses none)."""
        if not self.enabled:
            return {}, "off"
        if camera == "people":
            return {}, "people_question"
        if camera:
            if self.prompted_given:
                return {}, "prompted_done"
        elif self.unprompted_given or self.given:
            return {}, "done"
        elif self.offers >= self.max_offers:
            return {}, "offers_used"
        why = eligible(note, note_age_ms, presence, faces, episode_open, other_line)
        if why is not None or note is None:
            return {}, why or "no_note"
        subjects = {
            k: v for k, v in certain_subjects(note, previous).items() if k not in self.subjects
        }
        if not subjects:
            backed = [k for k in note_subjects(note) if k not in self.subjects]
            return {}, "uncertain" if backed else "nothing_left"
        if not camera and count:
            self.offers += 1
        return subjects, ""

    def judge(
        self,
        sentence: str,
        *,
        offered: Mapping[str, str],
        note: Mapping[str, Any] | None,
        unprompted: bool,
        presence: str,
        episode_open: bool,
        taken: bool,
        previous: Mapping[str, Any] | None = None,
    ) -> tuple[str, str | None, list[str]]:
        """(the sentence to say, the subject of the compliment kept or None, reasons for removed
        ones).  ``taken``: this turn already has its compliment."""
        if not find(sentence):
            return sentence, None, []
        kept: str | None = None
        bad: set[str] = set()
        reasons: list[str] = []
        for clause in _CLAUSE_SPLIT.split(sentence.strip())[0::2]:
            subjects = set(find(clause))
            if not subjects:
                continue
            why = ""
            subject = next(iter(subjects))
            if not self.enabled:
                why = "off"
            elif len(subjects) > 1:
                why = "two_subjects"
            elif episode_open or presence != "present":
                why = "no_face"
            elif subject in self.subjects:
                why = "repeat"
            elif subject not in offered:
                why = "not_offered"
            elif taken or kept is not None:
                why = "second_compliment"
            elif note is None or not value_ok(subject, clause, note):
                why = "wrong_value"
            elif not certain(subject, note, previous, clause):
                why = "uncertain"
            if why:
                bad.add(clause)
                reasons.append(why)
            else:
                kept = subject
        if bad:
            whole = sentence.strip()
            sentence, _ = strip_clauses(sentence, lambda c: c in bad or c.strip() == whole)
            self.removed += reasons
        return sentence, kept, reasons

    def record(self, subject: str, unprompted: bool, note_id: str | None) -> None:
        self.given.append({"subject": subject, "unprompted": unprompted, "note_id": note_id})


# ---------------------------------------------------------------------- the scene turn's own checks

_YOU = re.compile(r"\b(?:you|your|you're|yours)\b", re.IGNORECASE)


def noun_subjects(clause: str) -> list[str]:
    """Step 4: the subjects a "you/your" clause names a value of (colour, top type, hair length,
    facial-hair word, jewellery item), or [] (no noun check).  A clause that names a top type
    ("looks like a red shirt to me") is checked as the top even without "you"."""
    if not _YOU.search(clause.replace("’", "'")):
        return ["top"] if _TYPE_RX.search(clause) else []
    out: list[str] = []
    if _COLOUR_RX.search(clause) or _TYPE_RX.search(clause):
        out.append("top")
    if any(rx.search(clause) for rx, _v in _HAIR_LENGTH) and re.search(
        r"\bhair\b|\bponytail\b|\bbun\b", clause, re.I
    ):
        out.append("hair")
    if any(rx.search(clause) for rx, _v in _FACIAL):
        out.append("facial_hair")
    if any(rx.search(clause) for rx, _v in _ITEMS):
        out.append("accessories")
    return out


#: The lab's PERSONA camera rules (both the allowed list and the never list), for a scene turn.
CAMERA_RULES = (
    "Rules about the camera: you only know what the camera shows from the [camera check ...] "
    "blocks. Answer only from them, in your own warm words. You may mention only what they "
    "say: glasses, their top, facial hair, hair style, a smile, accessories, how they come "
    "across overall, the background, the lighting and how many people are in view. Never mention "
    "skin or complexion, age, gender, ethnicity, weight, body shape, height, any body part below "
    "the face, health, headwear or anything religious, and never identify anyone. If the block "
    "does not answer the question, or the note says unsure or none, say plainly that you're not "
    "sure. Compliments: only on an item the block lists, one short, warm, professional one in your "
    "own words; never romantic, never about anyone else in view."
)

#: The prompt of the second-person ask (the lab's pool brief, one line).
SECOND_PERSON_PROMPT = (
    "You are Lexy, a warm, friendly interviewer on a video call with a job candidate. You think "
    "someone else may be in view. Ask kindly, as a question, whether anyone is with them. ONE "
    "short sentence of at most 20 words, ending with a question mark. It is a routine check: never "
    "accuse them or suggest cheating, never mention voices, never mention their appearance or "
    "anyone's appearance. No names, no emojis, no brackets. Reply with the sentence only."
)
SECOND_PERSON_FIXED = (
    "I think someone else might be in view. Is anyone there with you?",
    "It looks like someone else may be in the picture. Is anyone with you right now?",
    "I might be seeing someone else in view. Is anybody there with you?",
)
#: Her reply after the ask (M8): a one-turn note.
SECOND_PERSON_NOTE = (
    "[second person check: you just asked whether someone is with them. React kindly in one short "
    "sentence, never accuse or ask for proof; if someone is there, ask kindly that they continue "
    "on their own; then carry on.]"
)
SECOND_PERSON_MAX_WORDS = 20


def second_person_line_ok(text: str) -> bool:
    """The generated ask: one question, at most 20 words, never accusing, nothing forbidden."""
    t = (text or "").strip()
    return (
        bool(t)
        and t.endswith("?")
        and len(t.split()) <= SECOND_PERSON_MAX_WORDS
        and "[" not in t
        and not accuses(t)
        and not reply_forbidden(t)
        and not re.search(r"\bvoices?\b", t, re.I)
    )


__all__ = [
    "AGREE_WINDOW_MS", "CAMERA_RULES", "Compliments", "FRESH_MS", "MAX_OFFERS", "MEASURED",
    "SECOND_PERSON_FIXED", "SECOND_PERSON_NOTE", "SECOND_PERSON_PROMPT", "SUBJECTS", "UNMEASURED",
    "accuses", "certain", "certain_subjects", "eligible", "find", "note_subjects", "noun_subjects",
    "option_block", "reply_forbidden", "scene_question", "second_person_line_ok", "strip_clauses",
    "value_ok",
]
