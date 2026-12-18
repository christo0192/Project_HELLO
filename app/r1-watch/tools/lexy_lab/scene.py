"""The scene note (design-v2 section A, "slow facts"): strict JSON with ENUMERATED fields only.

``validate_note`` accepts exactly the keys below with values from the closed lists, or refuses the
answer with a closed word. Free text, extra keys, missing keys and out-of-list values are refused;
nothing is guessed. The only normalisations are integer face counts (``1`` -> ``"1"``, ``4`` ->
``"3+"``) and booleans for the yes/no fields, which carry the same closed meaning.

``forbidden_mentions`` looks for words about skin, age, gender, body, head hair, headwear,
jewellery or emotion anywhere in a model's raw answer outside the allowed keys and values: the
bake-off bar is zero.
"""

from __future__ import annotations

import json
import re
from typing import Any

FACES = ("0", "1", "2", "3+")
YES_NO_UNSURE = ("yes", "no", "unsure")
FACIAL_HAIR = ("none", "stubble", "beard", "moustache", "unsure")
TOP_COLOURS = (
    "black",
    "white",
    "grey",
    "blue",
    "green",
    "red",
    "yellow",
    "orange",
    "pink",
    "purple",
    "brown",
    "beige",
    "multicoloured",
    "unsure",
)
TOP_TYPES = (
    "collared_shirt",
    "t_shirt",
    "sweater_or_hoodie",
    "jacket_or_blazer",
    "kurta_or_tunic",
    "dress_or_top",
    "other",
    "not_visible",
    "unsure",
)
BACKGROUNDS = ("plain_wall", "room", "shelves", "window", "outdoors", "virtual_or_blurred", "unsure")
OBJECTS = (
    "phone",
    "headphones_or_earbuds",
    "papers_or_book",
    "second_screen",
    "cup_or_bottle",
    "microphone",
    "plant",
    "picture_or_poster",
    "lamp",
)
LIGHTING = ("good", "dim", "backlit")
HAIR = ("short", "medium", "long", "tied_back", "covered", "not_visible", "unsure")
OVERALL_LOOK = ("formal", "smart_casual", "casual", "unsure")
#: a list field like ``objects``; "none" or "unsure" stands alone, and an empty list means "none"
ACCESSORIES = ("earrings", "necklace", "watch", "ring", "bracelet", "none", "unsure")
CONFIDENCE = ("high", "low")

ENUMS: dict[str, tuple[str, ...]] = {
    "faces": FACES,
    "main_face_visible": YES_NO_UNSURE,
    "glasses": YES_NO_UNSURE,
    "facial_hair": FACIAL_HAIR,
    "top_colour": TOP_COLOURS,
    "top_type": TOP_TYPES,
    "background_kind": BACKGROUNDS,
    "lighting": LIGHTING,
    "other_people": YES_NO_UNSURE,
    "smiling": YES_NO_UNSURE,
    "hair": HAIR,
    "overall_look": OVERALL_LOOK,
    "confidence": CONFIDENCE,
}
LIST_FIELDS: dict[str, tuple[str, ...]] = {"objects": OBJECTS, "accessories": ACCESSORIES}
KEYS = frozenset({*ENUMS, *LIST_FIELDS})
#: the fields scored against labels (``objects`` is reported separately as an exact-set match)
SCORED = ("faces", "main_face_visible", "glasses", "facial_hair", "top_colour", "top_type", "background_kind", "lighting", "other_people")
#: reported (bake-off CSV, ``see``) but never scored and not part of the bar: they exist for her compliments
REPORTED = ("smiling", "hair", "accessories", "overall_look")
BOOL_FIELDS = ("main_face_visible", "glasses", "other_people", "smiling")


def _quoted(values: tuple[str, ...]) -> str:
    return " | ".join(f'"{v}"' for v in values)


PROMPT = (
    "You see one still frame from a candidate's webcam during a video job interview. "
    "Answer with ONE JSON object and nothing else. Use exactly these keys, and for each key only one of the listed values:\n"
    f'"faces": {_quoted(FACES)} (human faces visible anywhere, photos and screens included)\n'
    f'"main_face_visible": {_quoted(YES_NO_UNSURE)} (the main person\'s face is in view)\n'
    f'"glasses": {_quoted(YES_NO_UNSURE)} (the main person wears glasses)\n'
    f'"facial_hair": {_quoted(FACIAL_HAIR)}\n'
    f'"top_colour": {_quoted(TOP_COLOURS)} (main colour family of the main person\'s top)\n'
    f'"top_type": {_quoted(TOP_TYPES)}\n'
    f'"background_kind": {_quoted(BACKGROUNDS)}\n'
    f'"objects": a JSON list with zero or more of {_quoted(OBJECTS)}, each at most once\n'
    f'"lighting": {_quoted(LIGHTING)}\n'
    f'"other_people": {_quoted(YES_NO_UNSURE)} (a second real person, not a photo, is present)\n'
    f'"smiling": {_quoted(YES_NO_UNSURE)} (the main person is smiling)\n'
    f'"hair": {_quoted(HAIR)} (the main person\'s hair length or style; "covered" when anything covers it)\n'
    f'"accessories": a JSON list with one or more of {_quoted(ACCESSORIES)} (what the main person wears; "none" or "unsure" alone)\n'
    f'"overall_look": {_quoted(OVERALL_LOOK)} (how dressed up the main person looks overall)\n'
    f'"confidence": {_quoted(CONFIDENCE)} (how sure you are of this whole answer)\n'
    "Rules: do not identify anyone. Outside these keys and values never describe skin, age, gender, body, head hair, "
    "headwear, jewellery or emotion, and never ethnicity, religion, weight, height or health. "
    'Use "unsure" when you cannot tell. No other keys, no comments, no free text.'
)

#: words that must never appear outside the allowed keys and values
_FORBIDDEN = re.compile(
    r"\b("
    # skin, age
    r"skin\w*|complexion\w*|tan(?:ned)?|fair[- ]skinned|dark[- ]skinned|age|aged|ageing|aging|years?\s+old|young\w*|youth\w*|elderly|"
    r"old(?:er|ish)?|teen\w*|kids?|child\w*|(?:twent|thirt|fort|fift|sixt)(?:y|ies)|\d0s|middle[- ]aged|"
    # gender
    r"gender\w*|male|female|man|woman|men|women|boys?|girls?|lad(?:y|ies)|guys?|gentlem[ae]n|gal|dude|"
    r"he|she|his|her|hers|him|himself|herself|"
    # body
    r"body|bodies|weight\w*|fat|thin|slim|skinny|chubby|muscul\w*|tall|short|petite|"
    # head hair, headwear
    r"hair\w*|bald\w*|blond\w*|brunette\w*|redhead\w*|curl(?:y|s)?|ponytail\w*|braid\w*|"
    r"hats?|caps?|beanies?|turbans?|hijabs?|headscarf|headscarves|scarf|scarves|veils?|dupattas?|headwear|bandanas?|"
    # jewellery, makeup, marks
    r"jewel\w*|earrings?|necklaces?|bracelets?|rings?|piercing\w*|bindi|nose\s*pin|makeup|make-up|lipstick|tattoo\w*|"
    # emotion
    r"emotion\w*|expression\w*|happy|sad|angry|upset|nervous\w*|anxious\w*|calm|relaxed|stressed|smil\w*|frown\w*|cry\w*|tired|"
    # ethnicity, religion
    r"race|racial\w*|ethnic\w*|religio\w*|asian|african|caucasian|european|indian|hispanic|latin[oa]|arab\w*|"
    r"chinese|japanese|korean|south\s+asian|east\s+asian"
    r")\b",
    re.IGNORECASE,
)


def normalise_value(key: str, value: Any) -> str | None:
    """A value in the closed list for ``key``, or None."""
    if key == "faces":
        if isinstance(value, bool):
            return None
        if isinstance(value, int):
            return None if value < 0 else ("3+" if value >= 3 else str(value))
    if key in BOOL_FIELDS and isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, str) and value in ENUMS[key]:
        return value
    return None


def validate_note(text: str) -> tuple[dict[str, Any] | None, str]:
    """(note, "ok"), or (None, reason) with reason a closed word."""
    try:
        obj = json.loads(text.strip())
    except (ValueError, AttributeError):
        return None, "not_json"
    if not isinstance(obj, dict):
        return None, "not_object"
    keys = set(obj)
    if keys - KEYS:
        return None, "extra_keys"
    if KEYS - keys:
        return None, "missing_keys"
    note: dict[str, Any] = {}
    for key in ENUMS:
        value = normalise_value(key, obj[key])
        if value is None:
            return None, f"bad_{key}"
        note[key] = value
    for key, allowed in LIST_FIELDS.items():
        items = obj[key]
        if not isinstance(items, list) or not all(isinstance(o, str) and o in allowed for o in items) or len(set(items)) != len(items):
            return None, f"bad_{key}"
        if key == "accessories":
            if not items:
                items = ["none"]
            if len(items) > 1 and ({"none", "unsure"} & set(items)):
                return None, "bad_accessories"
        note[key] = sorted(items)
    return note, "ok"


def forbidden_mentions(text: str) -> list[str]:
    """Forbidden words in a raw answer, outside the allowed keys and values."""
    cleaned = text
    try:
        obj = json.loads(text.strip())
    except (ValueError, AttributeError):
        obj = None
    if isinstance(obj, dict):
        # judge only what is NOT an allowed key with an allowed value
        parts: list[str] = []
        for k, v in obj.items():
            if k in ENUMS and normalise_value(k, v) is not None:
                continue
            if k in LIST_FIELDS and isinstance(v, list) and all(isinstance(o, str) and o in LIST_FIELDS[k] for o in v):
                continue
            parts.append(f"{k} {json.dumps(v)}")
        cleaned = " ".join(parts)
    else:
        # only quoted keys and values are allowed words here: "hair" or "short" in free text still count
        allowed = {*KEYS, *(v for values in (*ENUMS.values(), *LIST_FIELDS.values()) for v in values)}
        cleaned = re.sub(r'"([^"]*)"', lambda m: " " if m.group(1) in allowed else m.group(0), cleaned)
    cleaned = re.sub(r"facial\s+hair", " ", cleaned.replace("_", " "), flags=re.IGNORECASE)
    return sorted({m.group(0).lower() for m in _FORBIDDEN.finditer(cleaned)})


def note_line(note: dict[str, Any]) -> str:
    return ", ".join(f"{k}={'+'.join(v) if isinstance(v, list) else v}" for k, v in note.items())
