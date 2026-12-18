"""``talk``: her light compliment (the owner's feedback of 2026-12-17; rules in ``briefs/pr12-notes.md``).

- WHAT: only what the scene note says, on one of ``SUBJECTS``: glasses, the top (colour or type),
  the background or room, the lighting or set-up, a smile (the face in a friendly general way),
  the hair style, a beard or moustache, jewellery named generically (earrings, necklace, ring,
  watch, bracelet) and the overall look ("you look sharp", "great posture", which is how "body"
  is done). Never skin, age, gender, ethnicity, weight, body shape, height, a body part below the
  face, a romantic register, health, headwear or religious items, or another person in view
  (``talk_llm.reply_forbidden`` removes those anywhere in her replies).
- WHEN: ONE unprompted compliment per conversation (offered on at most ``MAX_OFFERS`` turns until
  she gives one) and at most one more when she answers a camera question, on a different subject;
  only from a valid note under ``FRESH_MS`` old with ``confidence: high``, the face present, one
  face, nobody else in view, no face-missing episode and no face line or second-person question
  playing.
- HOW: her own words. The turn's message carries a ``[compliment option: ...]`` block with the
  subjects she may use; after generation ``Compliments.judge`` finds every compliment in each
  sentence and keeps one only when its subject was offered and its value matches the note (a
  "blue shirt" when the note says black is removed). A removed compliment takes only its own
  clause; the rest of the sentence stands. A turn without a valid compliment simply has none.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .talk_llm import _CLAUSE_SPLIT, strip_clauses

SUBJECTS = ("glasses", "top", "background", "lighting", "smile", "hair", "facial_hair", "accessories", "overall_look")
FRESH_MS = 10_000
MAX_OFFERS = 3

# ── finding a compliment ────────────────────────────────────────────────────

_NOUNS: dict[str, str] = {
    "glasses": r"(?:sun)?glasses|specs|spectacles|frames",
    "top": (
        r"t-shirt|tshirt|tee|shirt|blouse|sweater|jumper|hoodie|sweatshirt|pullover|jacket|blazer|coat|kurta|tunic|dress|"
        r"outfit|clothes|attire|top(?!\s+(?:priority|priorities|performers?|candidates?|tier|notch|level|three|five|ten|skills?|"
        r"of|spot|choice|pick|sellers?|talent|marks?))"
    ),
    "background": (
        r"background(?!\s+(?:in|as|with|of|and|check|knowledge|experience))|backdrop|room(?!\s+(?:for|to))|surroundings|"
        r"shelves|shelf|bookshelf|bookshelves|bookcase|window|garden|plants?|wall|(?<!big\s)picture|poster|painting|artwork|lamp"
    ),
    "lighting": r"lighting|light(?!\s+(?:on|of|touch|bulb))|set-up|setup",
    "smile": r"smile",
    "hair": r"(?<!facial\s)hair(?:cut|style|do)?|ponytail",
    "facial_hair": r"beard|moustache|mustache|stubble|facial\s+hair",
    "accessories": r"earrings?|necklaces?|rings(?!\s+to)|ring(?!\s+to)|watch(?:es)?|bracelets?|jewellery|jewelry|accessories",
    "overall_look": r"posture|look(?!\s+(?:at|into|for|forward|over|around|of|like))|style(?!\s+of)|presence(?!\s+(?:on|in|of))",
}
_ADJ = (
    r"nice|lovely|great|good|beautiful|cool|smart|sharp|stylish|neat|tidy|cosy|cozy|bright|fun|elegant|classy|fantastic|"
    r"wonderful|pleasant|awesome|amazing|warm|cheerful|striking|fab|fabulous|brilliant|perfect|excellent|super|bold|vibrant|"
    r"gorgeous|charming|refreshing"
)
_VERB = r"i\s+(?:really\s+|do\s+|just\s+)?(?:like|love|dig|admire)|love|loving|liking|(?:big\s+)?fan\s+of|compliments?\s+(?:on|to)"
_DET = r"your|the|that|those|this|these"
_GAP = r"(?:[\w'-]+\s+){0,2}?"
_LOOK_FACE = r"bright(?:[- ]eyed)?|fresh|cheerful|happy|radiant"
_LOOK_OVERALL = (
    r"sharp|smart|professional|polished|great|good|nice|lovely|well[\s-]+put[\s-]+together|put[\s-]+together|"
    r"well[\s-]+dressed|elegant|classy|stylish|neat|ready|calm|confident|comfortable|relaxed|dapper|wonderful|fantastic|"
    r"amazing|well"
)


def _patterns(noun: str) -> list[re.Pattern[str]]:
    rx = [
        rf"\b(?:{_ADJ})\s+{_GAP}(?:{noun})\b",
        rf"\b(?:{_VERB})\s+(?:{_DET})\s+{_GAP}(?:{noun})\b",
        rf"\b(?:{_DET})\s+{_GAP}(?:{noun})\s+(?:(?:is|are|looks?|really|very|so|seems?|'s)\s+){{1,3}}(?:a\s+)?(?:{_ADJ})\b",
        rf"\b(?:{noun})\s+(?:really\s+|totally\s+)?suits?\s+you\b",
    ]
    return [re.compile(x, re.IGNORECASE) for x in rx]


_FIND: dict[str, list[re.Pattern[str]]] = {s: _patterns(n) for s, n in _NOUNS.items()}
_YOU_LOOK = re.compile(
    r"\byou(?:'re|\s+are)?\s+(?:look|looking|looks)\s+(?:really\s+|very\s+|so\s+|quite\s+|super\s+)?"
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


# ── the note behind it ──────────────────────────────────────────────────────

_COLOURS = {
    "black": "black",
    "white": "white",
    "grey": "grey",
    "gray": "grey",
    "blue": "blue",
    "navy": "blue",
    "green": "green",
    "red": "red",
    "maroon": "red",
    "yellow": "yellow",
    "orange": "orange",
    "pink": "pink",
    "purple": "purple",
    "violet": "purple",
    "brown": "brown",
    "beige": "beige",
    "cream": "beige",
    "multicoloured": "multicoloured",
    "multicolored": "multicoloured",
    "colourful": "multicoloured",
    "colorful": "multicoloured",
    "gold": "?",
    "golden": "?",
    "silver": "?",
    "teal": "?",
    "turquoise": "?",
    "blond": "?",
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
    r"\b(t-shirt|tshirt|tee|shirt|collar|collared|sweater|jumper|hoodie|sweatshirt|pullover|jacket|blazer|coat|kurta|tunic|dress|blouse)\b",
    re.I,
)
_TYPE_PHRASE = {
    "collared_shirt": "shirt",
    "t_shirt": "t-shirt",
    "sweater_or_hoodie": "sweater",
    "jacket_or_blazer": "jacket",
    "kurta_or_tunic": "kurta",
    "dress_or_top": "top",
}
_BG_SPECIFIC = (
    (re.compile(r"\b(?:shelves|shelf|bookshelf|bookshelves|bookcase)\b", re.I), lambda n: n.get("background_kind") == "shelves"),
    (re.compile(r"\bwindow\b", re.I), lambda n: n.get("background_kind") == "window"),
    (re.compile(r"\bgarden\b", re.I), lambda n: n.get("background_kind") == "outdoors"),
    (re.compile(r"\bwall\b", re.I), lambda n: n.get("background_kind") in ("plain_wall", "room")),
    (re.compile(r"\bplants?\b", re.I), lambda n: "plant" in (n.get("objects") or [])),
    (re.compile(r"\b(?:picture|poster|painting|artwork)\b", re.I), lambda n: "picture_or_poster" in (n.get("objects") or [])),
    (re.compile(r"\blamp\b", re.I), lambda n: "lamp" in (n.get("objects") or [])),
)
_HAIR_LENGTH = (
    (re.compile(r"\bshort\b", re.I), "short"),
    (re.compile(r"\blong\b", re.I), "long"),
    (re.compile(r"\b(?:medium|shoulder[- ]length)\b", re.I), "medium"),
    (re.compile(r"\b(?:tied[- ](?:back|up)|ponytail|bun)\b", re.I), "tied_back"),
)
_HAIR_UNVERIFIABLE = re.compile(
    r"\b(?:blond\w*|brunette|dark|grey|gray|silver|curly|curls|wavy|straight|dyed|highlights|thick|thin|bald\w*)\b", re.I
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
_FORMALISH = re.compile(r"\b(?:sharp|smart|professional|polished|put[\s-]+together|well[\s-]+dressed|elegant|classy|dapper)\b", re.I)
_CASUALISH = re.compile(r"\b(?:comfortable|relaxed|casual)\b", re.I)


def _real_items(note: Mapping[str, Any]) -> list[str]:
    return [x for x in (note.get("accessories") or []) if x not in ("none", "unsure")]


def note_subjects(note: Mapping[str, Any]) -> dict[str, str]:
    """{subject: what the note says about it} for every subject the note can back."""
    out: dict[str, str] = {}
    if note.get("glasses") == "yes":
        out["glasses"] = "their glasses"
    colour, kind = note.get("top_colour"), note.get("top_type")
    if kind != "not_visible" and not (kind in (None, "unsure", "other") and colour in (None, "unsure")):
        c = "" if colour in (None, "unsure") else ("colourful " if colour == "multicoloured" else f"{colour} ")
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
        }[str(bg)]
        extras = [
            w for o, w in (("plant", "a plant"), ("picture_or_poster", "a picture"), ("lamp", "a lamp")) if o in (note.get("objects") or [])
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
    return "[compliment option: at most one, only if it fits naturally: " + "; ".join(f"{k} = {v}" for k, v in subjects.items()) + "]"


# ── the state over one conversation ─────────────────────────────────────────


@dataclass
class Compliments:
    enabled: bool = True
    max_offers: int = MAX_OFFERS
    given: list[dict[str, Any]] = field(default_factory=list)
    offers: int = 0
    removed: list[str] = field(default_factory=list)

    @property
    def subjects(self) -> set[str]:
        return {g["subject"] for g in self.given}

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
    ) -> tuple[dict[str, str], str]:
        """(the subjects she may compliment on this turn, "" or the closed reason there are none)."""
        if not self.enabled:
            return {}, "off"
        if camera == "people":
            return {}, "people_question"
        if camera:
            if any(not g["unprompted"] for g in self.given):
                return {}, "prompted_done"
        elif self.given:
            return {}, "done"
        elif self.offers >= self.max_offers:
            return {}, "offers_used"
        why = eligible(note, note_age_ms, presence, faces, episode_open, other_line)
        if why is not None or note is None:
            return {}, why or "no_note"
        subjects = {k: v for k, v in note_subjects(note).items() if k not in self.subjects}
        if subjects and not camera:
            self.offers += 1
        return subjects, "" if subjects else "nothing_left"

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
    ) -> tuple[str, str | None, list[str]]:
        """(the sentence to say, the subject of the compliment kept or None, reasons for removed ones).

        ``taken``: this turn already has its compliment."""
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

    def record(self, subject: str, unprompted: bool, t_ms: int, note_id: str | None) -> dict[str, Any]:
        entry = {"subject": subject, "unprompted": unprompted, "t_ms": t_ms, "note_id": note_id}
        self.given.append(entry)
        return {"subject": subject, "unprompted": unprompted}
