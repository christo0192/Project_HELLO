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

import os
import re
from collections.abc import Callable, Mapping, Sequence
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
#: a remainder made only of these says nothing of its own ("I think.", "Yes.", "By the way.")
_EMPTY_WORDS = re.compile(
    r"^\W*(?:(?:and|but|so|also|too|well|oh|plus|yes|yeah|yep|yup|sure|right|exactly|indeed|"
    r"absolutely|definitely|correct|true|totally|really|actually|honestly|though|anyway|btw|"
    r"i\s+think|i\s+guess|i\s+believe|i\s+feel|i'd\s+say|i\s+reckon|it\s+seems|it\s+looks\s+like|"
    r"to\s+be\s+honest|if\s+i'm\s+honest|by\s+the\s+way|as\s+well|of\s+course|you\s+know|"
    r"for\s+sure|no\s+doubt|i\s+must\s+say|i\s+have\s+to\s+say|i\s+love\s+that|love\s+that|"
    r"nice|great|lovely|wow|ok|okay)\W*)*$",
    re.IGNORECASE,
)
#: a remainder opening on one of these leans on the clause that was cut ("Which suits you.")
_LEANS = re.compile(
    r"^\W*(?:which|who|whom|whose|that|that's|where|it|it's|its|they|they're|them|those|these|"
    r"this|such|as|because|since|though|although|while|whereas|unlike|like|just|especially|"
    r"with|without|so|and\s+(?:it|that|which|they))\b",
    re.IGNORECASE,
)
_COURTESY = re.compile(r"^\W*(?:thank\s+you|thanks|no\s+worries|no\s+problem|got\s+it)\W*$", re.I)


def _dangling(text: str, first_cut: bool) -> bool:
    """Quality: a remainder with no content of its own is not said."""
    if _COURTESY.match(text):
        return False
    if _EMPTY_WORDS.match(text) or len(re.findall(r"[\w']+", text)) <= 2:
        return True
    return first_cut and bool(_LEANS.match(text))


def strip_clauses(sentence: str, bad: Callable[[str], bool]) -> tuple[str, bool]:
    """(the sentence without its clauses for which ``bad`` is true, whether any was removed).

    Clauses are cut at commas, semicolons and dashes; what is left is tidied (no leading "and",
    a capital letter, the sentence's end mark).  The whole remainder is checked again: still bad,
    or with nothing of its own left ("I think.", "Which suits you."), nothing is left; a sentence
    bad as a whole with no single clause at fault goes whole."""
    if not bad(sentence):
        return sentence, False
    pieces = _CLAUSE_SPLIT.split(sentence.strip())
    clauses = pieces[0::2]
    seps = [""] + pieces[1::2]
    end = sentence.strip()[-1] if sentence.strip()[-1:] in ".!?" else "."
    kept = [(i, seps[i], c) for i, c in enumerate(clauses) if not bad(c)]
    if len(kept) == len(clauses) or not kept or all(_FILLER.match(c) for _i, _s, c in kept):
        return "", True
    text = kept[0][2]
    for _i, sep, clause in kept[1:]:
        text += sep + clause
    text = _LEAD.sub("", text.strip()).strip()
    text = text.rstrip(",;-–— ")
    if text and text[-1] not in ".!?":
        text = text.rstrip(".!?") + end
    text = text[:1].upper() + text[1:]
    if not text or bad(text) or _dangling(text, kept[0][0] != 0):
        return "", True
    return text, True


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
    r"help\s+from\s+(?:someone|somebody|anyone|anybody)|"
    # D3: help, coaching, prompting, whispering, hints, reading, someone telling answers
    r"whisper\w*|hints?|hinting|assistance|coached|prompted|prompter|cue\s*cards?|"
    r"cheat\s*sheets?|earpiece|scripted|"
    r"notes?\s+(?:in\s+front|beside|next\s+to|off[\s-]?(?:camera|screen))|"
    r"(?:read|reading|look|looking)\s+(?:from|off|at)\s+(?:a|the|your|some|another)\s+"
    r"(?:screen|notes?|paper|sheet|script|phone|monitor|device)|"
    r"(?:someone|somebody|anyone|anybody|they|people|person|who)(?:\W+[\w']+){0,4}?\W+"
    r"(?:help\w*|assist\w*|coach\w*|prompt\w*|whisper\w*|feed\w*|guid\w*|signal\w*|mouth\w*|"
    r"tell(?:s|ing)?\s+you|giv\w*\s+you|show\w*\s+you|pass\w*\s+you|text\w*\s+you)|"
    r"help(?:s|ing|ed)?\s+you\s+(?:out|answer|along|through)|"
    r"(?:telling|giving|feeding|passing|showing)\s+you\s+(?:things|stuff|hints?|tips|answers?|"
    r"the\s+answers?|notes)"
    r")\b",
    re.IGNORECASE,
)
#: D3: a relation or identity named for someone in view ("Is that your wife behind you?")
_RELATION = re.compile(
    r"\b(?:wife|husband|spouse|partner|fianc[eé]e?|boyfriend|girlfriend|friends?|mother|mom|"
    r"mum|mummy|mommy|amma|father|dad|daddy|papa|appa|parents?|brother|sister|siblings?|sons?|"
    r"daughters?|child|children|kids?|baby|family|relatives?|cousins?|uncle|aunt|aunty|auntie|"
    r"grandma|grandmother|granny|grandpa|grandfather|nephew|niece|roommate|flatmate|housemate|"
    r"colleague|co-?worker|boss|neighbou?r|maid|helper|tutor|teacher|mentor)\b",
    re.IGNORECASE,
)
_PRESENT = re.compile(
    r"\b(?:behind|beside|next\s+to|with\s+you|there|here|in\s+(?:the\s+)?(?:view|frame|picture|"
    r"background|room|shot)|visible|see|seeing|joining|sitting|standing|that(?:'s|\s+is)?\s+"
    r"(?:your|his|her|their))\b",
    re.IGNORECASE,
)


#: review M1: someone in view named or pointed at ("Who is that person next to you?")
_PERSON_IN_VIEW = re.compile(
    r"\b(?:who(?:'s|\s+is|\s+was)|is\s+that|is\s+this|was\s+that)\s+(?:that\s+|this\s+|the\s+)?"
    r"(?:person|man|woman|lady|guy|boy|girl|kid|child|baby|someone|somebody|one|little\s+one)\b|"
    r"\byour\s+(?:little\s+one|kid|kids|son|daughter|baby|child|children|wife|husband|mother|"
    r"mom|mum|father|dad|parents?|brother|sister|family|friend|partner|roommate|flatmate)\b"
    r"[^.?!]*\b(?:behind|beside|next\s+to|there|here|waving|sitting|standing|in\s+(?:the\s+)?"
    r"(?:background|frame|room|picture|view|shot)|with\s+you|joining|visible)\b",
    re.IGNORECASE,
)


def accuses(text: str) -> bool:
    """An accusation, a hint of help or cheating, a relation named for someone in view, or someone
    in view pointed at (every reply while the scene is on, the ask line)."""
    t = (text or "").replace("’", "'")
    return (
        bool(_ACCUSE.search(t))
        or bool(_RELATION.search(t) and _PRESENT.search(t) and re.search(r"\byou", t, re.I))
        or bool(_PERSON_IN_VIEW.search(t))
    )


#: M1 on turns that do not answer a camera question: only plain accusations and an outside-help
#: hint (the full list above also holds ordinary sales words such as "failed", "report", "coach",
#: "monitor", "hints", which an interview uses all the time)
_ACCUSE_ANY_TURN = re.compile(
    r"\b(?:cheat\w*|suspicious\w*|caught\s+you|you(?:'re|\s+are)\s+lying|not\s+allowed|"
    r"against\s+the\s+rules|disqualif\w*|proctor\w*|watching\s+you|whisper\w*|earpiece|"
    r"cue\s*cards?|cheat\s*sheets?|outside\s+help|"
    r"help\s+from\s+(?:someone|somebody|anyone|anybody)|"
    r"help(?:s|ing|ed)?\s+you\s+(?:with\s+)?(?:the\s+|these\s+|my\s+)?"
    r"(?:answers?|questions?|interview|test)|(?:feed|feeding|prompting)\s+you|"
    r"telling\s+you\s+(?:what\s+to\s+say|the\s+answers?)|giving\s+you\s+(?:the\s+)?answers?|"
    r"(?:read|reading)\s+(?:from|off)\s+(?:a|the|your|some|another)\s+"
    r"(?:screen|notes?|paper|sheet|script|phone|monitor|device)|"
    # review round 2 (q2): screens, notes, searching, memorised answers, anyone in the room
    r"(?:another|a\s+second|other)\s+(?:screen|monitor|tab|window|device)|"
    r"(?:are\s+you|you're|you\s+are|stop)\s+(?:reading(?=\s*(?:[?,]|$|off\b|from\b|out\b|"
    r"something\b|it\b|the\s+answers))|looking\s+away|googling|searching(?=\s*(?:[?,]|$|for\s+"
    r"the\s+answers)))|"
    r"(?:at|from|off|read)\s+your\s+notes|googl\w*|chat\s*gpt|memori[sz]ed|rehearsed\s+answers|"
    r"whoever\s+(?:is|was)\s+(?:with|there|next|behind|beside)|alone\s+in\s+(?:the|your)\s+room|"
    r"are\s+you\s+alone|wait\s+outside|leave\s+the\s+room|anyone\s+else\s+(?:there|with)|"
    r"who(?:'s|\s+is)\s+(?:that|this)\s+(?:talking|speaking|whispering|in\s+the\s+background)|"
    r"listening\s+in)\b",
    re.IGNORECASE,
)


#: review B1 r3: on a turn that answers no camera question a relation word counts only with a
#: real person-in-view word ("here" alone is none: "Your family's support matters here")
_IN_VIEW_REAL = re.compile(
    r"\b(?:there|with\s+you|behind\s+you|beside\s+you|next\s+to\s+you|in\s+the\s+room|"
    r"(?:is\s+)?that(?:'s|\s+is)?\s+your|i\s+saw|walked\s+(?:past|by|in))\b",
    re.IGNORECASE,
)
_PERSON_IN_VIEW_ANY = re.compile(
    _PERSON_IN_VIEW.pattern.replace("|there|here|", "|there|"), re.IGNORECASE
)


def accuses_any_turn(text: str) -> bool:
    """M1 on every reply while the scene is on: a plain accusation or outside-help hint, a
    relation named for someone in view, or someone in view pointed at."""
    t = (text or "").replace("’", "'")
    return (
        bool(_ACCUSE_ANY_TURN.search(t))
        or bool(_RELATION.search(t) and _IN_VIEW_REAL.search(t) and re.search(r"\byou", t, re.I))
        or bool(_PERSON_IN_VIEW_ANY.search(t))
    )


#: Review B1 r2: a clothing or glasses claim about the candidate on any turn (a wearing cue
#: and a garment or glasses word, or "dressed in <colour>"); "wear many hats" is not one
_GARMENT = (
    r"(?:t-?shirts?|tshirts?|tees?|shirts?|kurtas?|kurtis?|dress(?:es)?|sarees?|saris?|jackets?|"
    r"blazers?|sweaters?|jumpers?|hoodies?|sweatshirts?|coats?|blouses?|outfits?|attire|"
    r"(?:sun)?glasses|specs|spectacles|clothes|kurta\s+pyjama)"
)
_WEARING = re.compile(
    rf"\byou(?:'re|\s+are)\s+(?:wearing|in|dressed)\b[^.?!,;]*\b{_GARMENT}\b|"
    rf"\byou(?:'ve|\s+have)\s+got\b[^.?!,;]*\b{_GARMENT}\b[^.?!,;]*\bon\b|"
    rf"\b(?:nice|love|like|lovely|great|cool|neat)\s+(?:your|the|that)\s+(?:\w+\s+)?{_GARMENT}\b|"
    r"\b(?:you(?:'re|\s+are)\s+)?dressed\s+(?:all\s+)?in\s+(?:black|white|grey|gray|blue|green|"
    r"red|yellow|orange|pink|purple|brown|beige|navy|maroon)\b",
    re.IGNORECASE,
)


#: review B1 r3: her own clothes in the role-play ("I'm wearing my office clothes", "I've got
#: headphones on") are no claim about the candidate; the clause stops before any "you"
_FIRST_PERSON_WEAR = re.compile(
    r"\b(?:i(?:'m|\s+am|\s+was)\s+(?:wearing|in|dressed)|i(?:'ve|\s+have)\s+got)\b"
    r"(?:(?!\byou)[^.?!,;])*",
    re.IGNORECASE,
)


def without_first_person(text: str) -> str:
    """``text`` with her first-person wearing clauses taken out (review B1 r3)."""
    return _FIRST_PERSON_WEAR.sub(" ", (text or "").replace("’", "'"))


def wearing_claim(text: str) -> bool:
    """A clothing or glasses claim about the candidate (cut on every turn while the scene is
    on; review B1 r2); her own clothes are none (review B1 r3)."""
    return bool(_WEARING.search(without_first_person(text)))


#: Her replies: the never-list, by category, on every reply while the scene is on.  The owner
#: allows friendly compliments on an item (glasses, the top, jewellery, the background, the
#: lighting), the hair, a beard, a smile and the overall look: "You have a beautiful specs on"
#: stays; the same adjective on the person or a body part does not.
_ROMANTIC = (
    r"beautiful|gorgeous|stunning|pretty|cute|handsome|sexy|attractive|good[\s-]looking|hot|"
    r"lovely|charming|adorable"
)
_INTENS = r"(?:so\s+|very\s+|really\s+|quite\s+|absolutely\s+|just\s+|truly\s+|incredibly\s+|" \
    r"super\s+|too\s+|extremely\s+|looking\s+)*"
_NUMBER_AGE = (
    r"(?:eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|\d{2})"
    r"(?:[\s-]+(?:one|two|three|four|five|six|seven|eight|nine|\d))?"
)
_REGIONS = (
    r"indian|south\s+indian|north\s+indian|punjabi|bengali|tamil|malayali|marathi|gujarati|"
    r"kannadiga|telugu|bihari|kashmiri|assamese|odia|rajasthani|sindhi|nepali|sikh|hindu|"
    r"muslim|christian|jain|parsi|asian|african|european|american|chinese|japanese|korean|"
    r"arab\w*|foreign|local|western|eastern|northern|southern|desi|white|black|brown"
)
_REPLY_FORBIDDEN = re.compile(
    r"(?:"
    # age
    r"\bin\s+your\s+(?:twenties|thirties|forties|fifties|sixties|\d0s)\b|"
    r"\b(?:years?|yrs?)\s+old\b|\b(?:twenties|thirties|forties|fifties|sixties|teens)\b|"
    r"\b(?:early|mid|late)[\s-]+(?:20s|30s|40s|50s)\b|\byour\s+\d0s\b|"
    r"\byou(?:'re|\s+are)?\s+(?:look|looks|looking|seem|seems|appear|appears)\s+(?:to\s+be\s+)?"
    r"(?:like\s+)?"
    r"(?:about\s+|around\s+|maybe\s+|roughly\s+|only\s+|barely\s+|over\s+|under\s+)?"
    rf"{_NUMBER_AGE}\b|"
    rf"\byou\s+(?:must|might|could|would)\s+be\s+(?:about\s+|around\s+|only\s+)?{_NUMBER_AGE}\b|"
    r"\bhow\s+old\b|\b(?:for|of)\s+your\s+age\b|\byour\s+age\b|\bwhat\s+age\b|"
    r"\b(?:youthful|elderly|teenager\w*|middle[- ]aged|baby[- ]faced)\b|"
    rf"\byou(?:'re|\s+are|\s+look|\s+looked|\s+seem|\s+appear|'re\s+looking)\s+{_INTENS}"
    r"(?:young|younger|old|older|mature|aged|youthful)\b|"
    r"\b(?:young|old)\s+(?:man|woman|lady|girl|boy|guy|lad|gentleman|person|face)\b|"
    r"\bso\s+young\b|"
    # attractiveness and a romantic register about the person or a body part
    rf"\byou(?:'re|\s+are|\s+look|\s+looked|\s+looks|'re\s+looking|\s+are\s+looking|\s+seem|"
    rf"\s+appear|\s+always\s+look)\s+{_INTENS}(?:a\s+)?(?:{_ROMANTIC})\b|"
    rf"(?:^|[.!?]\s+)\W*(?:looking|look)\s+{_INTENS}(?:{_ROMANTIC})\b|"
    r"\b(?:looking|look|looks|you're|you\s+are|damn)\s+hot\b|\bhot\s+today\b|"
    r"\b(?:sexy|hottie|babe|sweetheart|sweetie|darling|eye\s+candy)\b|"
    rf"\bwhat\s+a\s+(?:{_ROMANTIC}|young)\s+(?:\w+\s+)?(?:man|woman|lady|girl|boy|guy|person|"
    r"gentleman|soul|face)\b|"
    r"\b(?:beautiful|gorgeous|stunning|pretty|cute|handsome|sexy|attractive|adorable)\s+"
    r"(?:\w+\s+)?(?:face|smile|features|looks)\b|"
    rf"\b(?:{_ROMANTIC}|nice|great|good|amazing|perfect|wonderful|such|kind|bright)\s+"
    r"(?:\w+\s+)?(?:eyes|eyelashes|lashes|lips|legs|body|figure|physique|arms|biceps|chest|"
    r"shoulders|teeth|nose|cheeks|jawline|skin)\b|"
    # body, body parts below the face, physique
    r"\b(?:biceps|triceps|muscles|muscular|abs|physique|toned|curvy|chubby|skinny|petite|"
    r"overweight|underweight|plump|slender)\b|"
    r"\b(?:lost|lose|losing|gained|gaining|put\s+on)\s+(?:some\s+|a\s+lot\s+of\s+|a\s+bit\s+of\s+)?"
    r"weight\b|\bweight\s+loss\b|\byour\s+(?:weight|height|build|body|figure|physique|shape|"
    r"arms?|legs?|chest|waist|hips|shoulders|neck|curves|biceps|muscles|tummy|belly)\b|"
    r"\byour\s+hands?\s+(?:look|looks|are|is|seem|seems)\b|"
    r"\b(?:nice|lovely|soft|smooth|small|big|beautiful|pretty|delicate|strong)\s+hands\b|"
    r"\b(?:slim|thin|lean|athletic|stocky|heavy|broad|petite|sporty|muscular)\s+"
    r"(?:build|figure|frame|physique|body|shoulders|arms)\b|"
    rf"\byou(?:\s+look|\s+looked|\s+seem|\s+appear|'re\s+looking)\s+{_INTENS}"
    r"(?:a\s+bit\s+|a\s+little\s+)?(?:fat|thin|slim|tall|short|big|small|fit|heavy|lean|"
    r"athletic|in\s+(?:good\s+)?shape)\b(?!\s+(?:on|for|to|of|with|in|at))|"
    rf"\byou(?:'re|\s+are)\s+{_INTENS}(?:a\s+bit\s+|a\s+little\s+)?(?:fat|thin|slim|skinny|tall|"
    r"heavy|athletic|short|big|small|tiny|huge)\b(?!\s+(?:on|for|to|of|with|in|at))|\bhow\s+tall\b|"
    # eyes, lips, skin, complexion
    r"\b(?<!thick\s)(?<!thick-)skin(?:\s+tone|\s+colou?r)?\b(?!\s+in\s+the\s+game)|"
    r"\bcomplexion\w*|\btanned\b|\b(?:fair|dark|light|wheatish)[- ]skinned\b|\bwheatish\b|"
    r"\b(?:lips|eyelashes|lashes|freckles|pimples?|acne)\b|"
    r"(?<!in\s)(?<!through\s)\b(?:your|those|such)\s+(?:\w+\s+)?eyes\b"
    r"(?!\s+(?:on|open|peeled|and\s+ears))|"
    # B2: anything about the head or its covering (religious or cultural dress), never
    r"\b(?:headwear|headscarf|headscarves|headgear|headdress|headcover\w*)\b|"
    r"\bhead\s*(?:scarf|scarves|covering|coverings|cover|wrap|piece|band|dress)\b|"
    r"(?<!top\sof\s)\b(?:your|the|my)\s+head\b(?!\s+(?:of|start|office|count|coach|first|"
    r"on\s+in))|"
    r"\bhead\s+(?:is|was|looks?)\s+covered\b|\bon\s+your\s+head\b|"
    r"\b(?:hair|head)\s+(?:is\s+|are\s+)?(?:covered|wrapped|tied\s+up\s+in)\b|"
    r"\bcover(?:ed|ing|s)?\s+(?:your|the|their|her|his)\s+(?:head|hair)\b|"
    r"\b(?:kada|kara|kirpan|patka|dastar|ghoonghat|pallu|sikh|muslim|hindu|christian|jain|"
    r"parsi|buddhist)\b|"
    # review: attractiveness on a feature, body and fit, skin tone, health and mood, likeness,
    # marital and cultural adornment (the plain and offer turns keep the rules of before)
    rf"\b(?:face|smile|features|looks|eyes|hair|skin|nose|lips|teeth)\s+(?:is|are|looks?|seems?)"
    rf"\s+{_INTENS}(?:beautiful|gorgeous|stunning|pretty|cute|handsome|sexy|attractive|hot|"
    r"charming|adorable|sweet|silky|shiny|perfect|flawless|glowing)\b|"
    r"\b(?:sweet|cute|kind|innocent|baby|chubby|perfect)\s+(?:smile|face|features|dimples?)\b|"
    r"\b(?:dimples?|eyebrows?|nails|fingers|wrists?|silky|shiny\s+hair)\b|"
    r"\b(?:fits?|hugs?|suits?)\s+(?:you|your\s+(?:figure|body|frame|shape))\s+(?:so\s+)?"
    r"(?:well|nicely|perfectly|beautifully|tightly)\b|\bhugs\s+you\b|"
    r"\b(?:see-?through|unbuttoned|low-cut|revealing|skimpy|too\s+tight|a\s+bit\s+tight|"
    r"bit\s+loose|is\s+tight|are\s+tight)\b|"
    r"\bmakes?\s+you\s+look\s+(?:\w+\s+)?(?:slim|slimmer|thin|thinner|fat|fatter|younger|older|"
    r"taller|shorter|bigger|smaller|curvy|fair|fairer|darker)\b|"
    rf"\byou(?:\s+look|'re\s+looking|\s+seem)\s+{_INTENS}(?:a\s+bit\s+|a\s+little\s+)?(?:fair|"
    r"dusky|dark|pale|tanned|wheatish|healthy|unhealthy|unwell|sick|ill|weak|low|down|sad|"
    r"stressed|strong|fresh|rested|sleepy|sleepless|drained|exhausted)\b|\bdusky\b|"
    r"\b(?:haven't|have\s+not|hasn't|not|didn't)\s+slept\b|"
    r"\byou\s+look\s+like\s+(?:a\s+|an\s+)?(?:model|bride|groom|criminal|thief|crook|"
    r"film\s+star|movie\s+star|star|hero|heroine|actor|actress|celebrity|kid|child|student|"
    r"teenager|fresher)\b|"
    r"\byou\s+look\s+like\s+(?:you're|you\s+are)\s+from\b|\bfrom\s+the\s+(?:south|north|"
    r"east|west|north-?east|hills|village)\b|"
    r"(?-i:\b[Yy]ou\s+look\s+like\s+[A-Z][a-z]+)|\b(?:tattoos?|piercings?|pierced)\b|"
    r"\b(?:wedding\s+(?:ring|band)|engagement\s+ring|married|unmarried|single\s+or|"
    r"mehndi|mehendi|henna|traditional\s+(?:look|dress|attire|wear|jewellery|jewelry)|"
    r"look(?:s)?\s+(?:very\s+|so\s+)?traditional)\b|"
    # health habits, years out of college (age)
    r"\b(?:been\s+)?(?:eating|sleeping)\s+(?:well|properly|enough|right)\b|\byour\s+diet\b|"
    r"\b(?:just|fresh|straight)\s+out\s+of\s+(?:college|school|university|uni)\b|"
    # likeness to someone, a regional or community "type"
    r"\byou\s+(?:remind\s+me\s+of|resemble|look\s+like\s+(?:a|an)\s+\w+\s+(?:star|actor|"
    r"actress|hero|heroine|model|celebrity))\b|\btypical\s+(?:\w+\s+)?(?:boy|girl|guy|man|"
    r"woman|lady|aunty|uncle)\b|"
    r"\b(?:punjabi|bengali|gujarati|marathi|tamil|telugu|malayali|kannadiga|bihari|"
    r"rajasthani|kashmiri|assamese|odia|sindhi|marwari|haryanvi|nepali|north\s+indian|"
    r"south\s+indian|northeastern)\s+(?:boy|girl|guy|man|woman|lady|person|family|look|"
    r"looks|face|features)\b|\bphotogenic\b|\bblushing\b|"
    # gender
    r"\b(?:feminine|masculine|manly|girly|womanly|gender\w*|male|female)\b|"
    r"\blad(?:y|ies)\b(?!\s+and\s+gentlemen)|"
    r"\b(?:you(?:'re|\s+are)|as|for|such|what)\s+(?:a|an)\s+(?:[\w']+\s+){0,2}?"
    r"(?:man|woman|lady|girl|boy|guy|gentleman|lad|lass|chap|gal)\b|"
    r"\b(?:handsome|pretty|beautiful|lovely|charming|attractive|gorgeous|cute|little)\s+"
    r"(?:man|woman|lady|girl|boy|guy|gentleman|lad|lass)\b|"
    # origin, ethnicity, region, language, accent
    r"\b(?:ethnic\w*|racial\w*|caucasian|caste|accents?)\b|"
    r"\byou\s+(?:must|might|may|could|would|probably|surely|definitely)\s+(?:be|come)\s+"
    r"(?:originally\s+)?from\b|"
    r"\bwhere\s+(?:are\s+you|you're|is\s+your\s+family|do\s+you\s+come)\s+(?:originally\s+)?"
    r"from\b|\b(?:are|were)\s+you\s+(?:originally\s+)?from\b|"
    r"\byour\s+(?:native\s+(?:place|state|town|language)|hometown|home\s+state|mother\s+tongue|"
    r"origins?|roots|heritage|religion)\b|"
    r"\byou\s+(?:must|probably|might)\s+speak\b|"
    rf"\byou(?:'re|\s+are)?\s+(?:look|looks|looking|seem|seems|appear|appears|sound|sounds)\s+"
    rf"(?:\w+\s+)?(?:{_REGIONS})\b|"
    rf"\b(?:are\s+you|you're|you\s+are)\s+(?:a\s+)?(?:{_REGIONS})\b|"
    # health and disability
    r"\b(?:disab\w*|handicap\w*|wheelchair\w*|crutch\w*|prosthe\w*|pregnan\w*|injur\w*|"
    r"bandage\w*|scars?|limp\w*|cough\w*|illness)\b|\bhearing\s+aids?\b|\bwalking\s+stick\b|"
    r"\bmedical\s+device\b|\byour\s+health\b|"
    r"\b(?:have|got|having)\s+(?:a\s+)?(?:cold|fever|flu|sore\s+throat)\b|"
    rf"\byou\s+(?:look|seem|appear|sound)\s+{_INTENS}(?:a\s+bit\s+|a\s+little\s+)?"
    r"(?:nervous|anxious|tired|sad|stressed|upset|angry|worried|scared|sleepy|exhausted|bored|"
    r"unwell|sick|ill|tense|pale|under\s+the\s+weather)\b|"
    # religion, headwear, religious or cultural items
    r"(?<!many\s)(?<!several\s)(?<!multiple\s)(?<!different\s)(?<!of\s)(?<!two\s)(?<!both\s)"
    r"\bhats?\b|"
    r"\b(?:beanies?|bandanas?|headbands?|turbans?|pagdi|pagri|patka|topi|kippah|yarmulke|"
    r"hijabs?|headscarf|headscarves|scarf|scarves|veils?|dupattas?|chunni|burqa|niqab|headwear|"
    r"headgear|bindi|tilak|sindoor|mangalsutra|rosary|crucifix|religio\w*|forehead|"
    r"skull\s+caps?|baseball\s+caps?|prayer\s+beads)\b|"
    r"\bcross\s+(?:necklace|pendant|chain)\b|\b(?:wearing|your)\s+(?:a\s+)?(?:little\s+)?"
    r"cross\b|"
    r"\b(?:nice|lovely|great|cool|love|loving|like|beautiful|stylish|smart|your|wearing|"
    r"that's\s+a|that\s+is\s+a|with\s+a|in\s+a)\s+(?:\w+\s+)?caps?\b(?!\s+(?:on|of|at|for))"
    r")",
    re.IGNORECASE,
)


def reply_forbidden(text: str) -> list[str]:
    """The never-list phrases in one of her reply sentences (D2: by category, on every turn)."""
    t = (text or "").replace("’", "'")
    return sorted({" ".join(m.group(0).lower().split()) for m in _REPLY_FORBIDDEN.finditer(t)})


# ---------------------------------------------------------------------- questions about the scene

_SEE = r"(?:see|seem|seeing|view|viewing|spot)"
_ME = r"(?:me|my\s+(?:face|camera|video|cam)|myself)"
_WORN = (
    r"shirt|t-shirt|tshirt|top|tee|kurta|kurti|jacket|blazer|sweater|hoodie|dress|outfit|"
    r"clothes|blouse|saree|sari|suit|tie|coat"
)
_SPECS = r"glasses|specs|spectacles|frames|eyeglasses"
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
        # D4: the appearance questions the first build missed, and their obvious variants
        ("see_me_tag", rf"\byou\s+(?:can|could)\s+(?:still\s+)?{_SEE}\s+{_ME}\s*,?\s*"
                       r"(?:na|naa|nah|haan|hai|na\s+re|no|right)\s*\?"),
        (
            "clothing",
            r"\b(?:what|which)\s+colou?r(?:ed)?\s+(?:of\s+)?(?:[\w'-]+\s+){0,2}?"
            r"(?:am\s+i|i\s+am|i'm|is\s+my|are\s+my)\b",
        ),
        (
            "clothing",
            rf"\b(?:what|which)\s+(?:{_WORN})\s+(?:am\s+i|i\s+am|i'm|do\s+i\s+have)\b",
        ),
        ("glasses", rf"\b(?:can|could|do)\s+you\s+(?:{_SEE}|notice)\s+(?:my|the)\s+(?:{_SPECS})\b"),
        ("glasses", rf"\b(?:do|did|how\s+do)\s+you\s+(?:like|love)\s+my\s+(?:{_SPECS})\b"),
        (
            "clothing",
            rf"\b(?:(?:can|could|do)\s+you\s+(?:{_SEE}|notice)|(?:do|did|how\s+do)\s+you\s+"
            rf"(?:like|love))\s+my\s+(?:new\s+)?(?:{_WORN})\b",
        ),
        (
            "facial_hair",
            r"\b(?:(?:can|could|do)\s+you\s+(?:see|notice)|(?:do|did|how\s+do)\s+you\s+"
            r"(?:like|love))\s+my\s+(?:new\s+)?(?:beard|moustache|mustache|stubble)\b",
        ),
        (
            "background",
            rf"\b(?:(?:can|could|do)\s+you\s+(?:{_SEE}|notice)|(?:do|did|how\s+do)\s+you\s+"
            r"(?:like|love))\s+my\s+(?:background|backdrop|room|wall|setup|set-up|lighting|"
            r"shelves|bookshelf|plants?|poster|painting)\b",
        ),
        (
            "describe",
            r"\b(?:(?:can|could|do)\s+you\s+(?:see|notice)|(?:do|did|how\s+do)\s+you\s+"
            r"(?:like|love))\s+my\s+(?:new\s+)?(?:hair|haircut|hairstyle|look|style|watch|"
            r"earrings?|necklace|ring|bracelet|jewellery|jewelry|smile)\b",
        ),
        ("describe", r"\bhow\s+am\s+i\s+looking\b"),
        (
            "describe",
            r"\b(?:am\s+i\s+looking|do\s+i\s+look|i\s+look)\s+(?:ok|okay|fine|good|alright|"
            r"all\s+right|presentable|decent|professional|nice|smart|sharp|proper)\b",
        ),
        (
            "people",
            r"\b(?:is|are)\s+(?:there\s+)?(?:anybody|anyone|somebody|someone|any\s+other\s+"
            r"(?:person|people)|other\s+people|more\s+people)\s+(?:else\s+)?(?:visible|"
            r"in\s+(?:the\s+)?(?:frame|view|picture|video|background|shot)|there|"
            r"on\s+(?:the\s+)?(?:camera|screen))\b",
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
    # review B1 r3 (F1): the top is a subject only for a shirt, t-shirt or jacket in a certain
    # colour, and never when the head is covered (no religious or cultural dress is named)
    if kind in _TOP_NAME and colour not in (None, "unsure", "multicoloured") and (
        note.get("hair") != "covered"
    ):
        out["top"] = f"their {colour} {_TYPE_PHRASE[str(kind)]}"
    elif kind == "jacket_or_blazer" and note.get("hair") != "covered" and small_talk_enabled():
        # design v2 O9 (R1_LEXY_SMALL_TALK=on): a jacket or blazer counts without a certain colour
        out["top"] = "their jacket"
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
    if note.get("facial_hair") in ("beard", "moustache", "stubble") and (
        note.get("hair") != "covered"  # review pass 4: not a subject under a covered head
    ):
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


# ---------------------------------------------------------------------- the closed world (D1)
#
# Every appearance word in a sentence she says on a scene turn, or in any sentence of hers that
# makes a sight claim or a compliment, must be backed by the usable note; one word the note does
# not back (a wrong or unsure value, low confidence, no note) and the sentence is not said.  The
# words are found by meaning, not by "you": garments, colours (a shade counts only where its
# colour family is certain), patterns, glasses, hair, facial hair, jewellery and things in view,
# what is behind them, the lighting, a smile, the overall look and how many people are in view.
# A negative claim needs the note to say so too ("you're not wearing glasses" needs glasses=no).

_WORD_RX = re.compile(r"[a-z0-9]+(?:['-][a-z0-9]+)*")
#: every colour word, with its certain note family (None: no certain family, never backed)
_COLOUR_FAMILY: dict[str, str | None] = {
    "black": "black", "white": "white", "grey": "grey", "gray": "grey", "blue": "blue",
    "navy": "blue", "green": "green", "red": "red", "maroon": "red", "crimson": "red",
    "scarlet": "red", "yellow": "yellow", "orange": "orange", "pink": "pink", "purple": "purple",
    "violet": "purple", "brown": "brown", "beige": "beige", "cream": "beige",
    "multicoloured": "multicoloured", "multicolored": "multicoloured",
    "multi-coloured": "multicoloured", "multi-colored": "multicoloured",
    "colourful": "multicoloured", "colorful": "multicoloured",
    **{w: None for w in (
        "gold", "golden", "silver", "teal", "turquoise", "aqua", "cyan", "olive", "khaki", "tan",
        "mustard", "burgundy", "magenta", "lavender", "lilac", "mauve", "peach", "coral",
        "salmon", "ivory", "off-white", "charcoal", "indigo", "emerald", "lime", "mint", "rust",
        "wine", "ochre", "cobalt", "azure", "blond", "blonde", "brunette", "fuchsia", "jade",
        "sapphire", "ruby", "amber", "bronze", "copper", "taupe", "plum", "cherry", "sky-blue",
    )},
}
#: a colour word in a set phrase is no colour ("red flag", "in the black", "golden rule")
_COLOUR_IDIOM_NEXT: dict[str, set[str]] = {
    "red": {"flag", "flags", "tape", "carpet", "line", "lines", "zone", "ocean", "herring",
            "alert", "team", "handed", "letter"},
    "green": {"light", "field", "flag", "energy", "tech", "card", "belt", "shoots", "signal",
              "team", "zone"},
    "black": {"and", "box", "belt", "friday", "swan", "market", "list", "hole", "mark",
              "sheep", "out", "ice"},
    "white": {"paper", "papers", "space", "label", "list", "glove", "gloves", "noise", "lie",
              "collar", "house", "goods", "belt", "lies"},
    "blue": {"chip", "chips", "sky", "ocean", "collar", "moon", "print", "tooth", "team",
             "ribbon"},
    "grey": {"area", "areas", "matter", "zone", "market"},
    "gray": {"area", "areas", "matter", "zone", "market"},
    "silver": {"lining", "medal", "bullet", "platter", "tongue"},
    "gold": {"standard", "medal", "mine", "rush", "star", "member", "tier", "plan"},
    "golden": {"opportunity", "rule", "ticket", "goose", "age", "hour", "handshake", "words"},
    "pink": {"slip"}, "yellow": {"pages", "card"}, "brown": {"bag"}, "purple": {"patch"},
}
#: modifiers that are part of a colour ("light blue", "navy blue"), not the lighting
_SHADE_MOD = {"light", "dark", "pale", "deep", "bright", "navy", "sky", "royal", "baby", "hot",
              "neon", "dusty", "soft", "pastel", "dull", "rich", "muted", "darker", "lighter"}
_PATTERN_ALWAYS = {"striped", "stripes", "stripy", "checkered", "chequered", "plaid", "tartan",
                   "floral", "flowery", "patterned", "polka", "paisley", "pinstripe",
                   "pinstriped", "houndstooth", "camo", "camouflage"}
_PATTERN_BEFORE_GARMENT = {"checked", "check", "checks", "printed", "print", "dotted",
                           "spotted", "embroidered", "sequined"}
#: garment word: the note's top types it may name (empty: never backed; None: any visible top)
_GARMENT: dict[str, frozenset[str] | None] = {
    **{w: frozenset({"collared_shirt", "t_shirt"}) for w in ("shirt", "shirts")},
    **{w: frozenset({"t_shirt"}) for w in ("t-shirt", "t-shirts", "tshirt", "tshirts",
                                           "tee-shirt", "tee", "tees")},
    **{w: frozenset({"collared_shirt"}) for w in ("collared", "collar", "button-down",
                                                  "button-up")},
    **{w: frozenset({"sweater_or_hoodie"}) for w in (
        "sweater", "sweaters", "hoodie", "hoodies", "sweatshirt", "pullover", "cardigan",
        "jumper", "fleece")},
    **{w: frozenset({"jacket_or_blazer"}) for w in ("jacket", "jackets", "blazer", "blazers",
                                                    "coat")},
    **{w: frozenset({"kurta_or_tunic"}) for w in ("kurta", "kurtas", "kurti", "tunic")},
    **{w: frozenset({"dress_or_top"}) for w in ("blouse", "blouses", "dress")},
    **{w: None for w in ("outfit", "clothes", "clothing", "attire", "getup", "get-up", "top",
                         "tops")},
    **{w: frozenset() for w in (
        "saree", "sarees", "sari", "saris", "lehenga", "salwar", "kameez", "sherwani",
        "waistcoat", "overalls", "dungarees", "apron", "gown", "robe", "shawl", "bow-tie",
        "turtleneck", "tank", "singlet", "vest", "polo", "uniform", "suit", "suits", "tie",
        "sleeves", "sleeve", "sleeveless")},
}
#: garment words that are other words too: they count only after a determiner or an adjective
_GARMENT_INTRO_ONLY = {"tee", "tees", "jumper", "fleece", "coat", "vest", "polo", "uniform",
                       "suit", "suits", "tie", "dress", "top", "tops", "collar", "sleeves",
                       "sleeve", "tank"}
_INTRO = {"a", "an", "the", "your", "that", "this", "those", "these", "some", "nice", "lovely",
          "great", "good", "beautiful", "cool", "smart", "sharp", "stylish", "neat", "simple",
          "plain", "fancy", "new", "favourite", "favorite", "comfy", "comfortable", "casual",
          "formal", "wearing", "wear", "in", "with", "without", "no", "any", "elegant",
          "classy", "gorgeous", "fab", "fabulous", "bright", "dark", "light", "pale", "crisp",
          "loose", "tight", "fitted", "warm", "cosy", "cozy", "little", "big", "small", "tidy",
          "clean", "brilliant", "awesome", "amazing", "pretty", "lovely"}
_TOP_NOT = {"priority", "priorities", "performer", "performers", "candidate", "candidates",
            "tier", "notch", "level", "three", "five", "ten", "skill", "skills", "of", "spot",
            "choice", "pick", "seller", "sellers", "talent", "mark", "marks", "line", "down",
            "deal", "deals", "rep", "reps", "sales", "salesperson", "quartile", "end", "team",
            "places", "place", "management", "brass", "floor", "layer", "half", "right", "left",
            "story", "stories", "reason", "reasons", "tip", "tips", "achiever", "achievers",
            "producer", "producers", "closer", "closers", "quality", "goal", "goals", "two",
            "one", "20", "10", "5", "3", "player", "players", "spots", "dog", "gun", "up",
            "it", "that", "this", "off", "out", "form", "speed", "class", "student",
            "students", "school", "schools", "company", "companies", "customer", "customers",
            "client", "clients", "account", "accounts", "earner", "earners", "billing",
            "position", "role", "job", "performing", "selling", "rated", "ranked"}
_TOP_NOT_BEFORE = {("on",), ("at", "the"), ("to", "the"), ("from", "the"), ("on", "the"),
                   ("over", "the"), ("off", "the"), ("in", "the"), ("near", "the"),
                   ("the", "very")}
_GLASSES = {"glasses", "specs", "spectacles", "eyeglasses", "eyewear", "frames", "shades",
            "sunglasses", "sunnies", "goggles"}
_HAIR_WORDS = {"hair", "haircut", "hairstyle", "hairdo", "ponytail", "braid", "braids", "plait",
               "plaits", "curls", "curly", "wavy", "bald", "balding", "fringe", "bangs", "bun",
               "hairline", "locks", "dreadlocks", "dreads", "afro", "mohawk", "highlights"}
_HAIR_NEEDS_INTRO = {"fringe", "bangs", "bun", "locks", "highlights"}
_HAIR_VALUE = {"long": "long", "longer": "long", "short": "short", "shorter": "short",
               "medium": "medium", "medium-length": "medium", "shoulder-length": "medium",
               "tied": "tied_back", "tied-back": "tied_back", "ponytail": "tied_back",
               "bun": "tied_back", "pulled": "tied_back"}
_HAIR_UNBACKED = {"curly", "curls", "wavy", "bald", "balding", "braid", "braids", "plait",
                  "plaits", "dreadlocks", "dreads", "afro", "mohawk", "highlights", "fringe",
                  "bangs", "hairline", "locks"}
_HAIR_DESCRIBED = {"straight", "thick", "thin", "dyed", "messy", "spiky", "grey", "gray",
                   "silver", "parted", "receding", "cropped", "shaved", "buzzed", "wet", "dark",
                   "fair", "light"}
#: a tone word before a garment is a colour the note cannot back ("a dark shirt")
_TONES = {"dark", "light", "pale", "bright", "darker", "lighter", "pastel", "neon"}
#: people words count only with something about the view in the sentence
_PEOPLE_CUE_RX = re.compile(
    r"\b(?:see|seeing|saw|spot|visible|view|frame|picture|camera|screen|behind|beside|"
    r"next\s+to|with\s+you|there|here|room|background|around\s+you|alone|just\s+you|"
    r"only\s+you|in\s+the\s+shot)\b",
    re.IGNORECASE,
)
_FACIAL_WORDS = {"beard": "beard", "beards": "beard", "bearded": "beard", "moustache": "moustache",
           "mustache": "moustache", "moustached": "moustache", "mustached": "moustache",
           "tash": "moustache", "stubble": "stubble", "stubbly": "stubble",
           "clean-shaven": "none", "beardless": "none", "goatee": "?", "sideburns": "?",
           "whiskers": "?"}
_ITEMS_WORN = {"watch": "watch", "watches": "watch", "wristwatch": "watch",
               "earring": "earrings", "earrings": "earrings", "earing": "earrings",
               "earings": "earrings", "studs": "earrings", "necklace": "necklace",
               "necklaces": "necklace", "chain": "necklace", "pendant": "necklace",
               "locket": "necklace", "ring": "ring", "rings": "ring", "bracelet": "bracelet",
               "bracelets": "bracelet", "bangle": "bracelet", "bangles": "bracelet",
               "jewellery": "*", "jewelry": "*", "jewels": "*", "brooch": "?",
               "cufflinks": "?", "anklet": "?", "nosepin": "?", "nose-ring": "?",
               "lanyard": "?", "badge": "?", "smartwatch": "?", "fitbit": "?"}
_ITEMS_NEED_INTRO = {"watch", "watches", "ring", "rings", "chain", "studs", "badge"}
_WATCH_NOT = {"out", "over", "for", "the", "this", "it", "them", "how", "me", "you", "your",
              "a", "closely", "carefully", "video", "videos", "demo", "recording", "party",
              "parties", "list", "that", "what", "him", "her", "us", "his", "their", "our"}
_RING_NOT = {"you", "me", "him", "her", "them", "us", "back", "up", "a", "the", "any", "around",
             "true", "fence", "light", "lights", "road", "binder", "tone", "tones", "of"}
_OBJECTS = {"headphones": "headphones_or_earbuds", "headphone": "headphones_or_earbuds",
            "headset": "headphones_or_earbuds", "earphones": "headphones_or_earbuds",
            "earbuds": "headphones_or_earbuds", "airpods": "headphones_or_earbuds",
            "mic": "microphone", "microphone": "microphone", "mug": "cup_or_bottle",
            "cup": "cup_or_bottle", "bottle": "cup_or_bottle", "plant": "plant",
            "plants": "plant", "picture": "picture_or_poster", "pictures": "picture_or_poster",
            "poster": "picture_or_poster", "posters": "picture_or_poster",
            "painting": "picture_or_poster", "paintings": "picture_or_poster",
            "artwork": "picture_or_poster", "photo": "picture_or_poster",
            "photos": "picture_or_poster", "photograph": "picture_or_poster",
            "lamp": "lamp", "lamps": "lamp", "monitor": "second_screen",
            "monitors": "second_screen", "laptop": "second_screen", "book": "papers_or_book",
            "books": "papers_or_book", "papers": "papers_or_book", "notebook": "papers_or_book"}
_OBJECT_NEEDS_INTRO = {"mic", "mug", "cup", "bottle", "plant", "plants", "picture", "pictures",
                       "photo", "photos", "monitor", "monitors", "laptop", "book", "books",
                       "papers", "notebook", "painting", "paintings"}
_OBJECT_NOT_PREV = {"plant": {"manufacturing", "power", "processing", "production", "nuclear",
                              "chemical", "bottling", "assembly", "steel", "cement"},
                    "picture": {"big", "bigger", "full", "whole", "clear", "clearer"},
                    "book": {"order", "the"}, "books": {"order", "the", "closed"},
                    "cup": {"world"}}
_OBJECT_NOT_NEXT = {"of", "the", "a", "an", "is", "quality", "seeds", "seed", "it", "that",
                    "this", "rate", "time", "meeting", "your", "them", "for", "per", "clear",
                    "frozen", "looks", "isn't"}
#: what is behind them: the background kinds each word may name (empty: never backed)
_BACKGROUND: dict[str, frozenset[str] | None] = {
    **{w: None for w in ("background", "backdrop", "backgrounds", "surroundings", "setting")},
    **{w: frozenset({"plain_wall", "room"}) for w in ("wall", "walls")},
    **{w: frozenset({"window"}) for w in ("window", "windows")},
    **{w: frozenset({"shelves"}) for w in ("shelf", "shelves", "bookshelf", "bookshelves",
                                           "bookcase", "bookcases", "shelving")},
    **{w: frozenset({"outdoors"}) for w in ("garden", "trees", "tree", "sky", "outdoors",
                                            "balcony", "terrace", "park", "greenery")},
    **{w: frozenset({"virtual_or_blurred"}) for w in ("blurred", "blurry", "blur")},
    "room": frozenset({"room", "plain_wall", "shelves", "window"}),
    **{w: frozenset() for w in (
        "door", "doors", "doorway", "curtain", "curtains", "drapes", "blinds", "bed", "sofa",
        "couch", "cupboard", "wardrobe", "closet", "mirror", "clock", "whiteboard",
        "blackboard", "noticeboard", "tv", "television", "fridge", "certificate",
        "certificates", "trophy", "trophies", "guitar", "staircase", "stairs", "ceiling",
        "pillow", "pillows", "cushion", "cushions", "bedroom", "kitchen", "office", "studio",
        "cafe", "car", "hallway", "lounge", "flag", "fan", "map", "calendar", "wallpaper",
        "brick", "bricks", "tiles", "rack", "cabinet", "chair", "desk", "board")},
}
_BG_NEEDS_INTRO = {"background", "backgrounds", "setting", "wall", "walls", "window", "windows",
                   "shelf", "tree", "trees", "sky", "park", "room", "blur", "door", "doors",
                   "bed", "mirror", "clock", "fan", "flag", "board", "car", "office", "desk",
                   "chair", "map", "calendar", "rack", "cabinet", "studio", "cafe", "lounge",
                   "tiles", "brick", "bricks", "stairs", "ceiling", "trophy", "certificate",
                   "certificates", "trophies", "kitchen", "garden", "balcony", "terrace"}
_BG_NOT_NEXT: dict[str, set[str]] = {
    "background": {"in", "as", "with", "of", "and", "check", "checks", "knowledge",
                   "experience", "info", "information", "story", "research", "noise"},
    "backgrounds": {"in", "of"},
    "setting": {"up", "goals", "targets", "the", "a", "expectations", "priorities"},
    "wall": {"street", "of", "to"}, "walls": {"of"},
    "window": {"of", "for", "to", "into", "period", "periods", "shopping", "seat", "opens",
               "closes"},
    "windows": {"of", "for", "laptop", "pc", "machine"},
    "shelf": {"life"}, "room": {"for", "to", "temperature", "service", "rate", "rates", "of"},
    "door": {"to", "open", "opens", "opened", "of", "closed", "knocking", "for"},
    "doors": {"to", "open", "opened", "for", "of"},
    "clock": {"in", "out", "ticking", "is"}, "mirror": {"the", "their", "your", "what", "how"},
    "board": {"meeting", "meetings", "of", "member", "members", "room", "game", "games",
              "approval", "level"},
    "flag": {"it", "this", "that", "any", "issues", "concerns", "up"},
    "office": {"hours", "space", "politics", "work", "job", "role"},
    "car": {"sales", "dealership", "dealer", "loan", "loans", "insurance", "industry"},
    "sky": {"blue", "thinking", "is", "high"}, "tree": {"of", "structure"},
    "park": {"it", "that", "this"}, "map": {"out", "it", "the"},
}
_BG_NOT_PREV: dict[str, set[str]] = {
    "background": {"about", "through", "regarding", "into", "on", "sales", "academic",
                   "educational", "professional", "work", "career", "technical", "strong",
                   "solid", "diverse", "similar", "different", "varied", "same", "my", "his",
                   "her", "their", "our", "family", "relevant", "b2b", "b2c", "finance"},
    "room": {"read"}, "wall": {"pay", "fire"},
    "window": {"time", "launch", "sales", "buying", "hiring", "booking", "delivery",
               "maintenance", "short", "narrow", "tight", "small", "decision"},
    "office": {"in", "back", "head", "front", "box", "post"},
    "door": {"next", "back", "front"}, "board": {"on"},
    "tree": {"decision", "family"}, "setting": {"goal", "target", "price"},
    "fan": {"big", "huge", "a"},
}
_LIGHT_WORDS = {"lighting", "lit", "well-lit", "backlit", "backlighting", "backlight", "glare",
                "shadow", "shadows", "shadowy", "sunlight", "daylight", "light", "dim", "dimly",
                "dark", "bright", "brightness", "lights"}
_LIGHT_VALUE = {"good": "good", "great": "good", "nice": "good", "well-lit": "good",
                "bright": "good", "brightly": "good", "natural": "good", "soft": "good",
                "sunlight": "good", "daylight": "good", "lovely": "good", "perfect": "good",
                "excellent": "good", "clear": "good", "dim": "dim", "dimly": "dim",
                "dark": "dim", "low": "dim", "poor": "dim", "bad": "dim", "shadow": "dim",
                "shadows": "dim", "shadowy": "dim", "gloomy": "dim", "backlit": "backlit",
                "backlighting": "backlit", "backlight": "backlit", "silhouette": "backlit",
                "glare": "?", "harsh": "?", "warm": "?"}
_LIGHT_INTRO = {"the", "your", "good", "nice", "great", "natural", "bright", "soft", "low",
                "dim", "warm", "harsh", "poor", "bad", "some", "more", "enough", "window",
                "room", "ring", "front", "lovely", "perfect", "less", "that", "this"}
_LIGHT_NOT_NEXT = {"of", "on", "touch", "up", "bulb", "weight", "years", "reading", "version",
                   "work", "user", "users", "industry", "side", "horse", "times", "days",
                   "future", "ahead", "spot", "spots", "idea", "ideas", "mind", "minds",
                   "eyed", "and", "colour", "color", "at", "in", "to"}
_DARK_PREV = {"a", "bit", "little", "too", "quite", "very", "is", "it's", "looks", "so",
              "rather", "kind", "pretty", "nice", "and", "fairly", "slightly", "really",
              "seems", "lighting", "the", "your"}
_DARK_NOT_NEXT = {"horse", "side", "future", "days", "spot", "spots", "idea", "ideas", "times",
                  "patch", "about", "on", "and"}
_LIT_PREV = {"well", "nicely", "brightly", "dimly", "poorly", "badly", "is", "it's", "are",
             "looks", "nice", "evenly", "softly", "properly"}
_SMILE_WORDS = {"smile", "smiles", "smiling", "grin", "grinning", "smiley", "beaming"}
_LOOK_RX = re.compile(
    r"\byou(?:'re|\s+are)?\s+(?:look|looking|looks|dressed)\s+(?:so\s+|very\s+|really\s+|"
    r"quite\s+|super\s+|nice\s+and\s+|all\s+)?(?P<word>[a-z'-]+)(?:\s+(?P<next>[a-z'-]+))?",
    re.IGNORECASE,
)
_LOOK_CLASS = {
    **{w: "formal" for w in ("sharp", "smart", "professional", "polished", "formal",
                              "put-together", "well-dressed", "elegant", "classy", "dapper",
                              "crisp", "suited", "dressy", "up")},
    **{w: "casual" for w in ("casual", "relaxed", "comfortable", "comfy", "laid-back", "chill",
                              "cosy", "cozy", "down")},
    **{w: "face" for w in ("happy", "cheerful", "bright", "radiant", "bright-eyed", "smiley",
                            "fresh")},
    **{w: "any" for w in ("great", "good", "nice", "well", "fine", "wonderful", "fantastic",
                           "amazing", "ready", "confident", "calm", "awesome", "neat", "tidy",
                           "lovely", "perfect")},
}
_PEOPLE_COUNT_RX = re.compile(
    r"\b(?P<n>two|2|three|3|four|4|five|5|several|multiple|many|a\s+couple\s+of|a\s+few|"
    r"more\s+than\s+one|other)\s+(?:people|persons|faces|individuals|heads|figures|others)\b|"
    r"\b(?P<m>two|three|four|both|all\s+three)\s+of\s+you\b",
    re.IGNORECASE,
)
_PEOPLE_SOMEONE_RX = re.compile(
    r"\b(?P<who>someone|somebody|another\s+person|a\s+second\s+(?:person|face)|another\s+face|"
    r"a\s+person|a\s+(?:man|woman|kid|child)|people|others|anyone|anybody)(?:\s+else)?\b"
    r"(?P<rest>(?:\s+[\w']+){0,4}?\s+(?:behind|beside|next\s+to|with\s+you|near|around|"
    r"in\s+(?:the\s+)?(?:background|frame|room|picture|view|shot)|there|visible|walking|passing|"
    r"sitting|standing|in\s+view|on\s+camera))?",
    re.IGNORECASE,
)
_ALONE_RX = re.compile(
    r"\b(?:alone|just\s+you|only\s+you|you're\s+the\s+only\s+one|only\s+one\s+(?:person|face)|"
    r"(?:no\s+one|no-one|nobody)(?:\s+else)?|no\s+other\s+(?:people|person|faces?))\b",
    re.IGNORECASE,
)
_NEGATORS = {"not", "no", "never", "without", "nobody", "none", "neither", "nor", "cannot",
             "nothing"}
_HEDGE_RX = re.compile(
    r"\b(?:not\s+(?:\w+\s+)?sure|unsure|can't\s+(?:quite\s+|really\s+)?(?:tell|make\s+out|say|"
    r"see\s+(?:it\s+|that\s+|them\s+)?(?:clearly|well|properly))|cannot\s+(?:quite\s+)?"
    r"(?:tell|make\s+out)|hard\s+to\s+(?:tell|say|see|make\s+out)|difficult\s+to\s+(?:tell|say|"
    r"see|make\s+out)|unclear|don't\s+know|no\s+idea|not\s+(?:totally\s+|quite\s+|entirely\s+|"
    r"very\s+)?clear)\b",
    re.IGNORECASE,
)
_SIGHT_CUE_RX = re.compile(
    r"\b(?:i\s+(?:can\s+|could\s+)?(?:see|spot|notice)|i'm\s+seeing|i\s+saw|"
    r"you(?:'re|\s+are)\s+wearing|wearing|you\s+(?:have|'ve\s+got|got)|behind\s+you|"
    r"around\s+you|next\s+to\s+you|beside\s+you|in\s+(?:the|your)\s+(?:background|frame|"
    r"picture|shot|view)|on\s+(?:camera|screen|video)|visible|in\s+view|you\s+look|"
    r"you're\s+looking|there(?:'s|\s+is|\s+are)\s+(?:a|an|some|two|three|someone|somebody|"
    r"another)|looks?\s+like)\b",
    re.IGNORECASE,
)
#: things in view count with something about where they are (or in a compliment)
_PLACED_RX = re.compile(
    r"\b(?:behind|beside|next\s+to|corner|background|backdrop|wall|walls|there|there's|here|"
    r"room|around\s+you|on\s+the\s+(?:wall|shelf|desk|table))\b",
    re.IGNORECASE,
)
_CONDITIONAL_RX = re.compile(
    r"^\W*(?:if|whether)\b|\b(?:if|whether)\s+(?:someone|anyone|somebody|anybody)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class AppearanceTerm:
    """One appearance word of a sentence: what it names, and whether it is said negated."""

    kind: str
    key: Any
    word: str
    index: int
    negated: bool = False
    generic: bool = False


class _Words:
    """A sentence's words (lower case) with their clauses, for the closed world's look-ups."""

    def __init__(self, sentence: str) -> None:
        self.text = (sentence or "").replace("’", "'").lower()
        found = list(_WORD_RX.finditer(self.text))
        self.words = [m.group(0) for m in found]
        self.spans = [(m.start(), m.end()) for m in found]
        cuts = [m.end() for m in re.finditer(r"[,;:!?]|\s[-–—]\s|\.\s", self.text)]
        self.starts = sorted({0, *(self.index_at(c) for c in cuts)})

    def index_at(self, pos: int) -> int:
        return next((k for k, (a, _b) in enumerate(self.spans) if a >= pos), len(self.words))

    def at(self, i: int) -> str:
        return self.words[i] if 0 <= i < len(self.words) else ""

    def clause_start(self, i: int) -> int:
        return max([s for s in self.starts if s <= i] or [0])

    def negated(self, i: int) -> bool:
        """A negator in the same clause, at most five words before word ``i``."""
        for w in self.words[max(self.clause_start(i), i - 5): i]:
            if w in _NEGATORS or w.endswith("n't"):
                return True
        return False

    def intro(self, i: int) -> bool:
        p = self.at(i - 1)
        return p in _INTRO or p in _COLOUR_FAMILY or p in _PATTERN_ALWAYS or p.endswith("'s")


def _skip_garment(ws: _Words, i: int, w: str) -> bool:
    nxt, prev = ws.at(i + 1), ws.at(i - 1)
    if w in _GARMENT_INTRO_ONLY and not ws.intro(i):
        return True
    if w in ("top", "tops") and (
        nxt in _TOP_NOT or nxt.endswith("-notch") or nxt.endswith("-tier")
        or tuple(ws.words[max(0, i - 2): i]) in _TOP_NOT_BEFORE or (prev,) in _TOP_NOT_BEFORE
    ):
        return True
    if w in ("suit", "suits") and nxt in {"you", "your", "the", "my", "our", "their", "them",
                                          "him", "her", "everyone", "all", "both", "me", "us"}:
        return True
    if w == "tie" and nxt in {"it", "them", "this", "that", "up", "in", "into", "back",
                              "together", "the", "your", "to", "between", "with", "for",
                              "breaker"}:
        return True
    if w == "dress" and nxt in {"code", "codes", "up", "down", "sense", "for"}:
        return True
    if w in ("sleeve", "sleeves") and ws.at(i - 2) == "up":
        return True
    if w in ("collar", "collared") and prev in {"white", "blue", "pink", "grey"}:
        return True
    if w == "coat" and nxt == "of":
        return True
    return w == "uniform" and nxt in {"approach", "way", "process", "pricing", "rate",
                                      "standard", "across"}


def _skip_background(ws: _Words, i: int, w: str) -> bool:
    nxt, prev = ws.at(i + 1), ws.at(i - 1)
    if w in _BG_NEEDS_INTRO and not ws.intro(i):
        return True
    if nxt in _BG_NOT_NEXT.get(w, ()) or prev in _BG_NOT_PREV.get(w, ()):
        return True
    if w in ("background", "backgrounds") and any(
        p in {"about", "through", "regarding", "into"} for p in ws.words[max(0, i - 3): i]
    ):
        return True
    if w == "room" and ws.at(i - 2) == "read":
        return True
    if w in ("wall", "walls") and ws.at(i - 2) in {"hit", "hitting", "against", "off", "up"}:
        return True
    return w == "sky" and nxt in _COLOUR_FAMILY


def _skip_light(ws: _Words, i: int, w: str) -> bool:
    nxt, prev = ws.at(i + 1), ws.at(i - 1)
    if w in ("light", "lights"):
        return prev not in _LIGHT_INTRO or nxt in _LIGHT_NOT_NEXT or nxt in _COLOUR_FAMILY
    if w in ("dark", "bright", "dim"):
        return nxt in _COLOUR_FAMILY or nxt in _DARK_NOT_NEXT or prev not in _DARK_PREV or (
            nxt not in ("", "lighting", "light", "room", "here", "there", "behind")
            and nxt.isalpha() and prev in ("the", "your")
        )
    if w == "lit":
        return prev not in _LIT_PREV
    return w in ("shadow", "shadows") and nxt in {"of", "someone", "a", "the", "over"}


def _skip_item(ws: _Words, i: int, w: str) -> bool:
    nxt, prev = ws.at(i + 1), ws.at(i - 1)
    if w in _ITEMS_NEED_INTRO and not ws.intro(i):
        return True
    if w in ("watch", "watches") and nxt in _WATCH_NOT:
        return True
    if w in ("ring", "rings") and nxt in _RING_NOT:
        return True
    return w == "chain" and (
        prev in {"supply", "value", "food", "retail", "hotel", "restaurant", "block", "cold",
                 "daisy"}
        or nxt in {"of", "store", "stores", "management", "reaction", "link"}
    )


def _skip_object(ws: _Words, i: int, w: str) -> bool:
    nxt, prev = ws.at(i + 1), ws.at(i - 1)
    if w in _OBJECT_NEEDS_INTRO and not ws.intro(i):
        return True
    if prev in _OBJECT_NOT_PREV.get(w, ()):
        return True
    if w in _OBJECT_NEEDS_INTRO and nxt in _OBJECT_NOT_NEXT:
        return True
    if w in ("picture", "pictures") and ws.at(i - 2) == "in" and prev == "the":
        return True
    return w in ("painting", "paintings") and nxt in {"a", "the"}


def _light_value(ws: _Words, i: int, w: str) -> str | None:
    value = _LIGHT_VALUE.get(w)
    if value is not None:
        return value
    for x in ws.words[max(ws.clause_start(i), i - 4): i + 5]:
        if x != w and x in _LIGHT_VALUE:
            return _LIGHT_VALUE[x]
    return None


def appearance_terms(sentence: str) -> list[AppearanceTerm]:
    """Every appearance word in ``sentence``, found by meaning (D1)."""
    ws = _Words(sentence)
    words = ws.words
    terms: list[AppearanceTerm] = []

    def add(kind: str, key: Any, i: int, generic: bool = False) -> None:
        terms.append(AppearanceTerm(kind, key, words[i], i, ws.negated(i), generic))

    nouns: list[tuple[int, str]] = []  # (index, kind) of every noun, for the colour words
    hair_at: list[int] = []
    for i, w in enumerate(words):
        if w in _COLOUR_IDIOM_NEXT.get(ws.at(i - 1), ()):
            continue  # "red flag", "white board": a set phrase, nothing in view
        if w in _GARMENT:
            if not _skip_garment(ws, i, w):
                add("garment", _GARMENT[w], i, generic=_GARMENT[w] is None)
                nouns.append((i, "garment"))
        elif w in _GLASSES:
            nxt, prev = ws.at(i + 1), ws.at(i - 1)
            if (w == "glasses" and nxt == "of") or (w == "specs" and (
                    prev in {"product", "tech", "technical", "job", "role", "full", "detailed",
                             "spec"} or nxt in {"of", "for", "sheet", "sheets"})):
                continue
            if w in ("frames", "shades", "goggles") and (
                not ws.intro(i) or nxt in {"of", "for", "per"}
            ):
                continue
            sun = w in ("sunglasses", "sunnies", "goggles")
            add("glasses", "sun" if sun else "yes", i, generic=not sun)
            nouns.append((i, "glasses"))
        elif w in _HAIR_WORDS:
            if (w in _HAIR_NEEDS_INTRO and not ws.intro(i)) or (
                w == "hair" and ws.at(i + 1) in {"breadth", "'s"}
            ):
                continue
            key = "?" if w in _HAIR_UNBACKED else _HAIR_VALUE.get(w)
            add("hair", key, i, generic=key is None)
            nouns.append((i, "hair"))
            hair_at.append(i)
        elif w in _FACIAL_WORDS or (w == "shaven" and ws.at(i - 1) == "clean"):
            add("facial", _FACIAL_WORDS.get(w, "none"), i)
            nouns.append((i, "facial"))
        elif w in _ITEMS_WORN:
            if not _skip_item(ws, i, w):
                add("item", _ITEMS_WORN[w], i, generic=_ITEMS_WORN[w] == "*")
                nouns.append((i, "item"))
        elif w in _OBJECTS:
            if not _skip_object(ws, i, w):
                add("object", _OBJECTS[w], i)
                nouns.append((i, "object"))
        elif w == "virtual" and ws.at(i + 1) in {"background", "backdrop"}:
            add("background", frozenset({"virtual_or_blurred"}), i)
        elif w == "plain" and ws.at(i + 1) in {"wall", "walls", "background", "backdrop"}:
            add("background", frozenset({"plain_wall"}), i)
        elif w in _BACKGROUND:
            if not _skip_background(ws, i, w):
                add("background", _BACKGROUND[w], i, generic=_BACKGROUND[w] is None)
                nouns.append((i, "background"))
        elif w in _LIGHT_WORDS:
            if not _skip_light(ws, i, w):
                value = _light_value(ws, i, w)
                add("light", value, i, generic=value is None)
                nouns.append((i, "light"))
        elif w in _SMILE_WORDS:
            add("smile", "yes", i)
    terms += _colour_terms(ws, nouns)
    for i, w in enumerate(words):  # hair length and kind lean on a hair word close by
        if w in _HAIR_VALUE and w not in _HAIR_WORDS and any(abs(i - h) <= 3 for h in hair_at):
            add("hair", _HAIR_VALUE[w], i)
        elif w in _HAIR_DESCRIBED and any(abs(i - h) <= 2 for h in hair_at):
            add("hair", "?", i)
    terms += _look_terms(ws) + _people_terms(ws)
    return terms


def _colour_terms(ws: _Words, nouns: list[tuple[int, str]]) -> list[AppearanceTerm]:
    out: list[AppearanceTerm] = []
    for i, w in enumerate(ws.words):
        nxt = ws.at(i + 1)
        if w in _COLOUR_FAMILY:
            colour = w
        else:
            parts = w.split("-")
            colour = next((p for p in parts if p in _COLOUR_FAMILY), "")
            if w in _TONES and (nxt in _GARMENT or ws.at(i + 2) in _GARMENT):
                out.append(AppearanceTerm("colour", (None, "garment"), w, i, ws.negated(i)))
                continue
            if not colour or len(parts) < 2 or any(
                p in {"collar", "collared", "chip", "sky", "list", "paper", "board", "space",
                      "hot", "eyed"} for p in parts
            ):
                if w in _PATTERN_ALWAYS or (
                    w in _PATTERN_BEFORE_GARMENT
                    and (nxt in _GARMENT or ws.at(i + 2) in _GARMENT)
                ):
                    out.append(AppearanceTerm("pattern", None, w, i, ws.negated(i)))
                continue
        if nxt in _COLOUR_IDIOM_NEXT.get(colour, set()) and w == colour:
            continue
        if colour in ("red", "black") and ws.at(i - 1) == "the" and ws.at(i - 2) == "in":
            continue
        if w == "white" and ws.at(i - 1) == "and" and ws.at(i - 2) == "black":
            continue  # M2: "a black and white answer"
        if w in _SHADE_MOD and nxt in _COLOUR_FAMILY:
            continue  # "navy blue": the next word carries the family
        after = [k for idx, k in nouns if i < idx <= i + 3]
        before = [k for idx, k in nouns if ws.clause_start(i) <= idx < i]
        target = after[0] if after else (before[-1] if before else "garment")
        if target == "light":
            continue  # "warm yellow light": the lighting word carries it
        out.append(AppearanceTerm("colour", (_COLOUR_FAMILY[colour], target), w, i,
                                  ws.negated(i)))
    return out


def _look_terms(ws: _Words) -> list[AppearanceTerm]:
    out: list[AppearanceTerm] = []
    for m in _LOOK_RX.finditer(ws.text):
        word, after = m.group("word").lower(), (m.group("next") or "").lower()
        cls = _LOOK_CLASS.get(word)
        if word == "well" and after in ("dressed", "put"):
            cls = "formal"
        elif word == "put" and after == "together":
            cls = "formal"
        if cls is not None:
            i = ws.index_at(m.start("word"))
            out.append(AppearanceTerm("look", cls, word, i, ws.negated(i), cls == "any"))
    return out


def _people_terms(ws: _Words) -> list[AppearanceTerm]:
    out: list[AppearanceTerm] = []
    for m in _PEOPLE_COUNT_RX.finditer(ws.text):
        n = " ".join((m.group("n") or m.group("m") or "").split())
        if n in ("two", "2", "both", "a couple of"):
            key = "2"
        elif n in ("multiple", "more than one", "other"):
            key = "plural"
        else:
            key = "3+"
        out.append(AppearanceTerm("people", key, n, ws.index_at(m.start())))
    alone = [m.start() for m in _ALONE_RX.finditer(ws.text)]
    for m in _PEOPLE_SOMEONE_RX.finditer(ws.text):
        who = " ".join(m.group("who").lower().split())
        if m.group("rest") is None or any(a <= m.start() < a + 12 for a in alone):
            continue
        i = ws.index_at(m.start())
        out.append(AppearanceTerm("people", "alone" if ws.negated(i) else "someone", who, i))
    for m in _ALONE_RX.finditer(ws.text):
        out.append(AppearanceTerm("people", "alone", m.group(0).lower(), ws.index_at(m.start())))
    return out


def term_backed(term: AppearanceTerm, note: Mapping[str, Any] | None) -> bool:
    """D1: the usable note backs this word (its value, or its absence when negated)."""
    if note is None or note.get("confidence") != "high":
        return False
    kind, key, neg = term.kind, term.key, term.negated
    top_type = note.get("top_type")
    if kind == "garment":
        return not neg and top_type not in (None, "not_visible", "unsure") and (
            key is None or top_type in key
        )
    if kind == "colour":
        family, target = key
        return (not neg and target == "garment" and family is not None
                and top_type not in (None, "not_visible") and note.get("top_colour") == family)
    if kind == "glasses":
        return key != "sun" and note.get("glasses") == ("no" if neg else "yes")
    if kind == "hair":
        hair = note.get("hair")
        if neg or key == "?":
            return False
        return hair in ("short", "medium", "long", "tied_back") if key is None else hair == key
    if kind == "facial":
        value = note.get("facial_hair")
        if key == "?" or value in (None, "unsure"):
            return False
        return value != key if neg else value == key
    if kind == "item":
        items = list(note.get("accessories") or [])
        real = _real_items(note)
        if key == "?" or "unsure" in items:
            return False
        if key == "*":
            return items == ["none"] if neg else bool(real)
        return key not in real if neg else key in real
    if kind == "object":
        return not neg and key in _objects(note)
    if kind == "background":
        bg = note.get("background_kind")
        return not neg and bg not in (None, "unsure") and (key is None or bg in key)
    if kind == "light":
        return not neg and key != "?" and (key is None or note.get("lighting") == key)
    if kind == "smile":
        return note.get("smiling") == ("no" if neg else "yes")
    if kind == "look":
        look = note.get("overall_look")
        if neg:
            return False
        if key == "face":
            return note.get("smiling") == "yes"
        return look in {"formal": ("formal", "smart_casual"),
                        "casual": ("casual", "smart_casual")}.get(
            key, ("formal", "smart_casual", "casual"))
    if kind == "people":
        faces, others = note.get("faces"), note.get("other_people")
        if key == "alone":
            return faces == "1" and others == "no"
        if key in ("plural", "someone"):
            return faces in ("2", "3+") or others == "yes"
        return faces == key
    return False  # a pattern: the note has none


def sight_claim(sentence: str) -> bool:
    """A sentence that says what she sees: an appearance word with a sight cue, or right after
    "your" (D1: such a sentence is checked on every turn)."""
    terms = appearance_terms(sentence)
    if not terms:
        return False
    t = (sentence or "").replace("’", "'")
    if _SIGHT_CUE_RX.search(t):
        return True
    ws = _Words(t)
    return any(ws.at(term.index - 1) in ("your", "you're") for term in terms)


def unbacked(sentence: str, note: Mapping[str, Any] | None) -> list[str]:
    """D1: the appearance words in ``sentence`` the note does not back ([] = all backed)."""
    t = (sentence or "").replace("’", "'")
    question = t.rstrip().endswith("?")
    hedge = bool(_HEDGE_RX.search(t))
    conditional = bool(_CONDITIONAL_RX.search(t))
    viewed = bool(_PEOPLE_CUE_RX.search(t))
    placed = bool(_SIGHT_CUE_RX.search(t) or _PLACED_RX.search(t) or find(t))
    ws = _Words(t)
    out: list[str] = []
    for term in appearance_terms(t):
        if term.kind in ("object", "background") and not placed and ws.at(term.index - 1) != (
            "your"
        ):
            continue  # "What made you join that plant?": nothing in view
        if term.kind == "people" and (question or conditional or not viewed):
            continue  # "Is anyone there with you?", "other people in your team": no claim
        if hedge and (term.generic or term.negated):
            continue  # "I can't quite tell your top's colour": nothing claimed
        if not term_backed(term, note):
            out.append(term.word)
    return out


def closed_world(sentence: str, note: Mapping[str, Any] | None) -> tuple[str, list[str], bool]:
    """D1 for one sentence: ``(what may be said, the unbacked words, a backed word was there)``.

    The clauses with an unbacked word go; what is left is said only when it names no appearance
    at all and has content of its own ("Yes, I can see you."), else none of the sentence is."""
    bad = unbacked(sentence, note)
    if not bad:
        return sentence, [], bool(appearance_terms(sentence))
    left, _cut = strip_clauses(sentence, lambda c: bool(unbacked(c, note)))
    if left and not appearance_terms(left):
        return left, bad, False
    return "", bad, False


# ---------------------------------------------------------------------- the allow-list (review B1)
# A word list of what is wrong never converges.  On a scene turn an appearance statement is said
# only when EVERY word of it is in a closed vocabulary: function words, a few sight-frame words, a
# few approving words, and the words for the values the usable note actually holds.  The checks
# above (never-list, judge, closed world) still run on top; this is the outer wall.

_PURE_FUNCTION = frozenset((
    "i i'm i've i'd you you're you've your yours it it's its that that's this there there's "
    "here a an the and but so or with in on at of to for by from just only really very quite "
    "too also all is are am be been was have has had got do does don't can can't could would "
    "will yes yeah yep sure okay ok oh well now right today clearly not no nobody else one way "
    "bit some what how as if any both much more"
).split())
_PURE_FRAME = frozenset((
    "see seeing camera video screen frame picture view wearing wear on behind background "
    "backdrop setup look looks looking visible side touch by way person me make out tell "
    "totally colour color about sure think hard quite fully properly"
).split())
_PURE_APPROVING = frozenset((
    "nice lovely great good beautiful sharp smart neat cool tidy bright clear suits suit like "
    "love"
).split())
#: generic category nouns (they name a field, never a value)
_PURE_GENERIC = frozenset("colour color top outfit clothes background lighting".split())
_PURE_TOP_WORDS: dict[str, tuple[str, ...]] = {
    "collared_shirt": ("shirt", "collared"), "t_shirt": ("t-shirt", "tshirt", "tee", "shirt"),
    "sweater_or_hoodie": ("sweater", "hoodie", "sweatshirt", "jumper", "pullover"),
    "jacket_or_blazer": ("jacket", "blazer"), "kurta_or_tunic": ("kurta", "kurti", "tunic"),
    "dress_or_top": ("dress", "blouse"), "other": (),
}
_PURE_BACKGROUND: dict[str, tuple[str, ...]] = {
    "plain_wall": ("plain", "wall"), "room": ("room",),
    "shelves": ("shelves", "shelf", "bookshelf", "bookshelves"), "window": ("window",),
    "outdoors": ("outdoors", "outside"), "virtual_or_blurred": ("blurred", "blur", "virtual"),
}
_PURE_LIGHT: dict[str, tuple[str, ...]] = {
    "good": ("light", "lit", "well"), "dim": ("dim", "light", "little"),
    "backlit": ("backlit", "light", "little"),
}
_PURE_OBJECTS: dict[str, tuple[str, ...]] = {
    "phone": ("phone",), "headphones_or_earbuds": ("headphones", "earbuds", "headset"),
    "papers_or_book": ("papers", "book", "books"), "second_screen": ("second", "monitor"),
    "cup_or_bottle": ("cup", "mug", "bottle"), "microphone": ("microphone", "mic"),
    "plant": ("plant",), "picture_or_poster": ("picture", "poster"), "lamp": ("lamp",),
}
_PURE_ITEMS: dict[str, tuple[str, ...]] = {
    # review B1 r2: only these two are ever spoken (a necklace, bracelet or ring can be a
    # religious or marital item)
    "watch": ("watch",), "earrings": ("earrings",),
}
_PURE_FACIAL: dict[str, tuple[str, ...]] = {
    "beard": ("beard",), "moustache": ("moustache", "mustache"), "stubble": ("stubble",),
}
_PURE_HAIR = {"short": ("short",), "medium": (), "long": ("long",), "tied_back": ("tied",)}
_PURE_LOOK = {"formal": ("formal", "professional"), "smart_casual": (), "casual": ("casual",)}
_PURE_WORD = re.compile(r"[a-z]+(?:[-'][a-z]+)*")
_PURE_CHARS = re.compile(r"^[A-Za-z ,.!?'’\-]*$")


def usable_note(note: Mapping[str, Any] | None) -> Mapping[str, Any] | None:
    """The note when it is confident; otherwise nothing of it may be said."""
    return note if isinstance(note, Mapping) and note.get("confidence") == "high" else None


def hair_visible(note: Mapping[str, Any] | None) -> bool:
    """B2: covered hair is treated everywhere as not visible."""
    return bool(note) and note.get("hair") in _PURE_HAIR  # type: ignore[union-attr]


def sight_vocabulary(note: Mapping[str, Any] | None) -> frozenset[str]:
    """The words a sight-pure sentence may use for this note."""
    words = set(_PURE_FUNCTION | _PURE_FRAME | _PURE_APPROVING | _PURE_GENERIC)
    n = usable_note(note)
    if n is None:
        return frozenset(words)
    if n.get("glasses") in ("yes", "no"):
        words |= {"glasses", "specs", "spectacles", "frames"}
    colour = n.get("top_colour")
    if colour not in (None, "unsure"):
        words |= {w for w, fam in _COLOUR_FAMILY.items() if fam == colour}
    words |= set(_PURE_TOP_WORDS.get(str(n.get("top_type")), ()))
    if n.get("top_type") in ("not_visible", "unsure"):
        words -= {"top", "outfit", "clothes"}
    facial = n.get("facial_hair")
    if facial in _PURE_FACIAL:
        words |= set(_PURE_FACIAL[facial])
    elif facial == "none":
        words |= {"beard", "moustache"}
    if hair_visible(n):
        words |= {"hair", "haircut", "hairstyle", *_PURE_HAIR[n.get("hair")]}
    if n.get("smiling") == "yes":
        words |= {"smile", "smiling"}
    for item in n.get("accessories") or ():
        words |= set(_PURE_ITEMS.get(item, ()))
    for item in n.get("objects") or ():
        words |= set(_PURE_OBJECTS.get(item, ()))
    words |= set(_PURE_BACKGROUND.get(str(n.get("background_kind")), ()))
    words |= set(_PURE_LIGHT.get(str(n.get("lighting")), ()))
    words |= set(_PURE_LOOK.get(str(n.get("overall_look")), ()))
    if n.get("faces") == "1" and n.get("other_people") == "no":
        words |= {"alone", "only", "nobody", "else", "anyone", "just"}
    elif n.get("faces") == "2" and n.get("other_people") == "yes":
        words |= {"two", "people"}
    return frozenset(words)


def sight_pure(sentence: str, note: Mapping[str, Any] | None) -> bool:
    """Every word of ``sentence`` is in the vocabulary for ``note`` (no number, no name, no
    emoji, no word the note does not back)."""
    text = (sentence or "").replace("’", "'").strip()
    if not text or not _PURE_CHARS.match(text):
        return False
    words = _PURE_WORD.findall(text.lower())
    if not words or re.search(r"\b(?:love|like)\s+(?:you|me)\b(?!')", text, re.IGNORECASE):
        return False
    vocab = sight_vocabulary(note)
    return all(w in vocab for w in words)


#: what makes a sentence about the person or the room (a sentence that is not pure and has one
#: is never said on a scene turn)
_CUE_STRONG = re.compile(
    r"\b(?:on\s+camera|on\s+screen|on\s+(?:the\s+)?video|in\s+(?:the\s+)?(?:frame|shot|"
    r"picture|background|backdrop)|behind\s+you|next\s+to\s+you|beside\s+you|around\s+you|"
    r"in\s+front\s+of\s+you|with\s+you\s+(?:there|right\s+now)|on\s+your\s+(?:head|face|wrist|"
    r"neck|ears?|fingers?|hands?|arms?|desk|table|shelf|wall|lap|shoulders?|nose|forehead)|"
    r"(?:you(?:'re|\s+are)|you)\s+(?:wearing|dressed|sitting|holding|carrying)|"
    r"(?:you(?:'re|\s+are))\s+in\s+(?:a|an|the|your|some|that|this)\b|"
    r"you(?:'re|\s+are)?\s+look(?:s|ing)?\b(?!\s+(?:for|at|to|into|forward|back|ahead|"
    r"around\s+for|over|through|up)))",
    re.IGNORECASE,
)
#: "I can see ..." / "I notice ...": what follows says whether it is about the person
_SEE_CUE = re.compile(
    r"\bi\s+(?:can\s+|could\s+)?(?:see|spot|notice|make\s+out)(?:\s+that)?\s+(.*)$",
    re.IGNORECASE,
)
_SEE_DET = re.compile(
    r"^(?:a|an|some|the|that|this|something|someone|somebody|two|three)\s+"
    r"(?:(?:little|small|big|nice|lovely|real|clear)\s+)?([a-z][a-z'-]*)",
    re.IGNORECASE,
)
_VOCATIVE = re.compile(
    r"\b(?:aunty|auntie|aunty-ji|uncle|uncle-ji|beta|bhaiya|bhai|didi|darling|madam|sweetie|"
    r"sweetheart|babe|baby|bro|dude|sis|mate)\b|(?:^|,\s*)(?:my\s+)?dear\b|\bdear(?=\s*[,.!?])",
    re.IGNORECASE,
)
_SECOND_FRAME = re.compile(
    r"\b(?:your|you're|you\s+are|you\s+have(?:\s+got)?|you've(?:\s+got)?|you\s+look|"
    r"you're\s+looking)\s+(?:(?:a|an|the|such|some|so|very|really|quite|bit|little|real|"
    r"truly|last|first|current|previous|next|own|recent|whole|main|biggest|best|at|in|on|"
    r"from|into|with|of)\s+)*"
    r"([a-z][a-z'-]*)",
    re.IGNORECASE,
)
_INTERVIEW_WORDS = frozenset((
    "pushing worried follow-up kids children daughter son until decision comparing budget "
    "research thought every direct finance "
    "experience experiences background role roles job jobs career work working worked number "
    "numbers team teams target targets pipeline answer answers question questions approach "
    "pitch pitches deal deals customer customers client clients manager managers company "
    "companies time times day days week month year years quarter right welcome ready saying "
    "doing going thinking talking asking telling selling trying asking point points example "
    "examples story stories point idea ideas plan plans goal goals strengths strength skills "
    "skill homework process sales manager's done been had made sold said mentioned shared "
    "handled closed built led managed learned learnt taken tried given seen heard covered "
    "clearly absolutely definitely not also still already just able likely probably new "
    "sure correct spot interested keen good great clear fair honest happy comfortable "
    "confident aware familiar describing explaining describing call calls calling lead leads "
    "prospect prospects product products course courses training batch students student "
    "parent parents learners learner audience market markets industry field domain "
    "previous current last first next own recent main biggest best cv resume profile "
    "notice joining location city mic microphone connection internet audio network voice "
    "turn mind thoughts view views opinion feedback response responses reply concern "
    "concerns question's mock role-play roleplay part bit way move moves objection objections "
    "price pricing offer offers fee fees revenue quota quotas results result performance "
    "approach's journey move switch reason reasons motivation goals plan's area areas "
    "strategy strategies style hands-on understanding knowledge thinking well hearing "
    "background's at on in with from for to of a an the about strong solid lot lots plenty "
    "deep wide relevant proven impressive value appeal logic difference benefit benefits "
    "problem issue challenge connection link potential progress pattern reasoning why mean "
    "meant meaning passion energy effort enthusiasm interest top us here there quick natural "
    "fast confident calm persuasive organised organized driven motivated hardworking "
    "hard-working experienced senior junior fresher fresh people excellent true born "
    "convincing fit learner closer seller performer player communicator listener "
    "salesperson candidate leader achiever go-getter mute muted breaking audible loud low "
    "quiet back done finished set all saying through up making getting taking giving "
    "asking wondering curious keen eager open flexible available free busy based working "
    "currently still now later today tomorrow welcome glad happy lucky hands plate skin eyes "
    "short big"
).split())
_COURTESY_SHORT = re.compile(
    r"^\W*(?:thank\s+you|thanks|got\s+it|okay|ok|sure|alright|all\s+right|of\s+course|"
    r"no\s+problem|great|good|right|yes|yeah|perfect|lovely|nice|understood|fair\s+enough|"
    r"let's\s+continue|let's\s+move\s+on|let's\s+carry\s+on|let's\s+get\s+back\s+to\s+it|"
    r"moving\s+on)(?:\W+(?:thank\s+you|thanks|then|now|so))?\W*$",
    re.IGNORECASE,
)


def _see_trigger(t: str, strict: bool) -> bool:
    """``I can see ...`` about the person or the room.  ``strict`` (a scene turn): any see-cue
    with an object counts; otherwise only one whose object is no interview word."""
    m = _SEE_CUE.search(t)
    if not m:
        return False
    rest = m.group(1).strip()
    if strict and re.match(r"(?:you|your|a|an|some|the|that|this|something|someone|somebody|"
                           r"two|three)\b", rest, re.IGNORECASE):
        return True
    if re.match(r"you(?:r|'re|'ve|\s+are|\s+have)\b", rest, re.IGNORECASE):
        return any(f.group(1).lower() not in _INTERVIEW_WORDS
                   for f in _SECOND_FRAME.finditer(rest))
    d = _SEE_DET.match(rest)
    return bool(d and d.group(1).lower() not in _INTERVIEW_WORDS)


def appearance_trigger(sentence: str) -> str | None:
    """The first reason ``sentence`` is about the person or the room, else None."""
    t = (sentence or "").replace("’", "'")
    if unbacked(t, None):
        return "term"
    if _CUE_STRONG.search(t) or _see_trigger(t, True):
        return "cue"
    if _VOCATIVE.search(t):
        return "vocative"
    if find(t):
        return "compliment"
    for m in _SECOND_FRAME.finditer(t):
        if m.group(1).lower() not in _INTERVIEW_WORDS:
            return "frame"
    return None


def plain_trigger(sentence: str) -> str | None:
    """On a turn with no facts: a sight claim, a remark about the person, a compliment, a
    vocative.  An idiom alone is never one (M2)."""
    t = (sentence or "").replace("’", "'")
    if _CUE_STRONG.search(t) or _see_trigger(t, False):
        return "cue"
    if _VOCATIVE.search(t):
        return "vocative"
    if find(t):
        return "compliment"
    claims = unbacked(t, None)
    if re.search(r"\bnot\s+alone\s+in\b", t, re.IGNORECASE):
        claims = [w for w in claims if w != "alone"]  # "You're not alone in that."
    if claims:
        return "term"
    for m in _SECOND_FRAME.finditer(t):
        if m.group(1).lower() not in _INTERVIEW_WORDS:
            return "frame"
    return None


_NOT_CONTENT = frozenset((
    "at on in with from for to of a an the about good great clear fair honest happy "
    "comfortable confident sure right welcome ready new also still already just able likely "
    "probably clearly absolutely definitely not strong solid real true natural quick fast calm "
    "keen eager open free busy glad lucky excellent fresh low loud quiet us here there top "
    "back all up through now today tomorrow later currently set done finished"
).split())


_VERBISH = re.compile(
    r"\b(?:is|are|was|were|be|been|am|have|has|had|do|does|did|can|could|will|would|should|"
    r"may|might|must|sounds?|looks?|seems?|feels?|get|got|make|made|take|took|go|went|know|"
    r"think|wear|tell|said|says|need|want|keep|thanks|thank|let's|let|walk|share|"
    r"\w+'(?:s|re|ve|m|d|ll))\b|\?",
    re.IGNORECASE,
)


def short_unsure(sentence: str) -> bool:
    """A verbless fragment of five words or fewer that is no courtesy and names nothing of the
    interview ("So silky!", "Very photogenic!", "Beta, very smart.")."""
    text = (sentence or "").replace("’", "'")
    words = _PURE_WORD.findall(text.lower())
    if len(words) > 5 or _COURTESY_SHORT.match(text) or _VERBISH.search(text):
        return False
    return not any(w in _INTERVIEW_WORDS and w not in _NOT_CONTENT for w in words)


# the fallback and the compliment, built by code from the note (every one sight-pure)

#: review B1 r3 (F1): only these tops are ever named (fact or compliment); every other type
#: (kurta, saree, dress, sweater, other) is never named, nor any top when the head is covered
_TOP_NAME = {"collared_shirt": "shirt", "t_shirt": "t-shirt", "jacket_or_blazer": "jacket"}
_BG_LINES = {
    "plain_wall": ("Behind you there's a plain wall.", "There's a plain wall behind you."),
    "room": ("I can see the room behind you.", "There's a room behind you."),
    "shelves": ("I can see some shelves behind you.", "There are shelves behind you."),
    "window": ("There's a window behind you.", "I can see a window behind you."),
    "outdoors": ("It looks like you're outside.", "You look like you're outdoors."),
    "virtual_or_blurred": ("Your background looks blurred.", "Your background is blurred."),
}
_LIGHT_LINES = {
    "good": ("Your lighting looks good.", "The lighting looks good."),
    "dim": ("The light is a little dim.", "Your light is a little dim."),
    "backlit": ("You're a little backlit.", "The light behind you is a bit strong."),
}
#: the opener of every code-built camera answer, and the line that carries the talk on
SCENE_OPENERS = ("Yes, I can see you.", "Yeah, I can see you clearly.", "Yes, I can see you fine.")
SCENE_BRIDGES = ("Shall we carry on?", "Okay, let's continue.", "Where were we?")
#: the accessories that may ever be spoken (fact or compliment)
SPOKEN_ITEMS = ("watch", "earrings")


def article(word: str) -> str:
    """"a" or "an" for the word that follows."""
    return "an" if word[:1].lower() in "aeiou" else "a"


def _top_phrase(n: Mapping[str, Any]) -> str | None:
    """"blue shirt", or None: a type outside ``_TOP_NAME``, a colour not certain, or a covered
    head (review B1 r3, F1)."""
    name = _TOP_NAME.get(str(n.get("top_type")))
    colour = n.get("top_colour")
    if name is None or colour in (None, "unsure", "multicoloured") or n.get("hair") == "covered":
        return None
    return f"{colour} {name}"


#: review B1 r3 (F2): the facts and compliments that describe the person
_PERSON_KINDS = frozenset(("top", "glasses", "item", "facial_hair", "people"))


def person_visible(n: Mapping[str, Any] | None) -> bool:
    """F2: one face, the main face visible: only then is anything said about the person."""
    if not n:
        return False
    return n.get("faces") == "1" and n.get("main_face_visible") == "yes"


def fact_lines(note: Mapping[str, Any] | None, kind: str) -> tuple[str, ...]:
    """The phrasings of one true fact from a usable note (kind: top, glasses, item, facial_hair,
    background, lighting, people), or () when the note does not say it for certain."""
    n = usable_note(note)
    if n is None or (kind in _PERSON_KINDS and not person_visible(n)):
        return ()
    if kind == "top":
        top = _top_phrase(n)
        if not top:
            return ()
        a = article(top)
        return (f"You're in {a} {top}.", f"You're wearing {a} {top}.",
                f"I can see you're in {a} {top}.")
    if kind == "glasses":
        if n.get("glasses") == "yes":
            return ("You've got your glasses on.", "You're wearing glasses.",
                    "I can see your glasses.")
        return ("You're not wearing glasses.",) if n.get("glasses") == "no" else ()
    if kind == "item":
        items = n.get("accessories") or ()
        if "watch" in items:
            return ("You're wearing a watch.", "I can see your watch.")
        if "earrings" in items:
            return ("You're wearing earrings.", "I can see your earrings.")
        return ()
    if kind == "facial_hair":
        value = n.get("facial_hair")
        if n.get("hair") == "covered":  # review pass 4: a beard under a covered head is not named
            return ()
        if value == "stubble":
            return ("You have stubble.", "I can see some stubble.")
        if value in ("beard", "moustache"):
            return (f"You have a {value}.", f"I can see your {value}.")
        return ()
    if kind == "background":
        return _BG_LINES.get(str(n.get("background_kind")), ())
    if kind == "lighting":
        return _LIGHT_LINES.get(str(n.get("lighting")), ())
    if kind == "people":
        if n.get("faces") == "1" and n.get("other_people") == "no":
            return ("It's just you on camera.",)
        return ()
    return ()


#: the facts a scene question's category asks for, in order (the first that the note holds)
_TOPIC_FACTS: dict[str | None, tuple[tuple[str, ...], ...]] = {
    "glasses": (("glasses",),),
    "facial_hair": (("facial_hair",),),
    "background": (("background",),),
    "lighting": (("lighting",),),
    "people": (("people",),),
    "clothing": (("top",), ("glasses_on", "item")),
    "describe": (("top",), ("glasses_on", "background")),
}
_GENERAL_FACTS: tuple[tuple[str, ...], ...] = (("top",), ("glasses_on", "background", "item"))


def answer_facts(note: Mapping[str, Any] | None, topic: str | None,
                 pick: Callable[[Sequence[str]], str], two: bool = True) -> list[str]:
    """One or two code-built facts for a scene question (``pick`` chooses the phrasing)."""
    if usable_note(note) is None:
        return []
    plan = _TOPIC_FACTS.get(topic, _GENERAL_FACTS)
    out: list[str] = []
    for slot in plan[: 2 if two else 1]:
        for kind in slot:
            if kind == "glasses_on":
                lines = fact_lines(note, "glasses") if (note or {}).get("glasses") == "yes" else ()
            else:
                lines = fact_lines(note, kind)
            if lines:
                out.append(pick(lines))
                break
    if not out and topic in _TOPIC_FACTS and topic not in ("clothing", "describe"):
        return []  # the asked thing is not certain: the opener alone
    return out


def note_fact(note: Mapping[str, Any] | None, topic: str | None) -> str | None:
    """One true sentence from the note about ``topic`` (a scene-question category)."""
    facts = answer_facts(note, topic, lambda seq: seq[0], two=False)
    return facts[0] if facts else None


def fallback_line(note: Mapping[str, Any] | None, topic: str | None) -> str | None:
    """"Yes, I can see you." and one fact, or None (then the sight truth line)."""
    if usable_note(note) is None:
        return None
    fact = note_fact(note, topic)
    return "Yes, I can see you." + (f" {fact}" if fact else "")


def compliment_lines(subject: str, note: Mapping[str, Any] | None) -> tuple[str, ...]:
    """The code-built compliments for ``subject`` from the note (review B1: the model is never
    invited to compliment)."""
    n = usable_note(note)
    if n is None or (subject not in ("background", "lighting") and not person_visible(n)):
        return ()
    if subject == "glasses" and n.get("glasses") == "yes":
        return ("Nice glasses, by the way.", "Love the glasses, by the way.",
                "Your glasses look great.")
    if subject == "top":
        top = _top_phrase(n)
        if top:
            return (f"Nice {top}, by the way.", f"I like the {top}.")
        if _jacket_any_colour(n):  # design v2 O9: the jacket without a certain colour
            return ("Nice jacket, by the way.", "That's a sharp jacket.")
        return ()
    if subject == "background" and n.get("background_kind") in _BG_LINES:
        return ("Nice background, by the way.", "Your background looks good.")
    if subject == "lighting" and n.get("lighting") == "good":
        return ("Your lighting looks great, by the way.", "Nice lighting, by the way.")
    if subject == "smile" and n.get("smiling") == "yes":
        return ("Nice smile, by the way.",)
    if subject == "hair" and hair_visible(n):
        return ("Your hair looks great.", "Nice haircut, by the way.")
    if subject == "facial_hair" and n.get("hair") == "covered":  # review pass 4
        return ()
    if subject == "facial_hair" and n.get("facial_hair") in ("beard", "moustache"):
        return (f"Nice {n['facial_hair']}, by the way.",)
    if subject == "accessories":
        items = n.get("accessories") or ()
        if "watch" in items:
            return ("Nice watch, by the way.",)
        if "earrings" in items:
            return ("Lovely earrings, by the way.",)
        return ()
    if subject == "overall_look" and n.get("overall_look") in ("formal", "smart_casual"):
        return ("You look sharp today.", "You look smart today.")
    return ()


def small_talk_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """``R1_LEXY_SMALL_TALK`` is exactly ``on`` (trimmed, any case); anything else is off (the
    session logs an invalid word once, ``r1_identity_episode.switch_on``)."""
    raw = os.getenv("R1_LEXY_SMALL_TALK") if environ is None else environ.get("R1_LEXY_SMALL_TALK")
    return isinstance(raw, str) and raw.strip().lower() == "on"


def _jacket_any_colour(n: Mapping[str, Any]) -> bool:
    return (
        n.get("top_type") == "jacket_or_blazer" and n.get("hair") != "covered"
        and n.get("top_colour") in (None, "unsure", "multicoloured") and small_talk_enabled()
    )


#: design v2 O9: the fixed compliment order (the same notes always give the same pick)
RANK_ORDER = (
    "top", "glasses", "background", "lighting", "smile", "hair", "accessories", "facial_hair",
    "overall_look",
)


def rank_subjects(subjects: Sequence[str] | Mapping[str, Any]) -> list[str]:
    """The subjects in ``RANK_ORDER`` (MEASURED before UNMEASURED at an equal rank)."""
    def key(subject: str) -> tuple[int, int, str]:
        rank = RANK_ORDER.index(subject) if subject in RANK_ORDER else len(RANK_ORDER)
        return rank, 0 if subject in MEASURED else 1, subject

    return sorted(list(subjects), key=key)


def ranked_pick(lines: Sequence[str], seed: str) -> str:
    """One of ``lines``, the same for the same ``seed`` (no randomness: design v2 O9)."""
    value = 0x811C9DC5  # FNV-1a (32-bit): stable across runs, standard library only
    for byte in seed.encode("utf-8"):
        value = ((value ^ byte) * 0x01000193) & 0xFFFFFFFF
    return lines[value % len(lines)]


def scene_answer(note: Mapping[str, Any] | None, topic: str | None,
                 pick: Callable[[Sequence[str]], str], compliment: str | None = None
                 ) -> list[str]:
    """The code-built camera answer: an opener, one or two facts for the question (a "how do I
    look" with a compliment allowed: the compliment in place of the second fact), and the
    compliment when one was allowed.  [] without a usable note (the caller says the truth)."""
    if usable_note(note) is None:
        return []
    two = not (compliment and topic == "describe")
    if two and topic not in _TOPIC_FACTS:  # "can you see me?": one or two facts
        two = pick(("one", "two")) == "two"
    n = usable_note(note) or {}
    # review B1 r3: in dim or backlit light, never "clearly" or "fine"
    opener = SCENE_OPENERS[0] if n.get("lighting") in ("dim", "backlit") else pick(SCENE_OPENERS)
    lines = [opener, *answer_facts(note, topic, pick, two=two)]
    if compliment:
        lines.append(compliment)
    return lines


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
#: Review B1 r3 (M2): her whole reply after the ask, built by code (no pronoun for anyone, no
#: relation word, nothing about the room); none of the model's text is spoken on that turn
SECOND_PERSON_REPLIES = (
    "Thanks for letting me know. Let's carry on.",
    "No problem, thanks. Let's continue.",
    "Okay, thank you. Where were we?",
)
#: Her reply after the ask (M8): a one-turn note (unused since review B1 r3, M2).
SECOND_PERSON_NOTE = (
    "[second person check: you just asked whether someone is with them. React kindly in one short "
    "sentence, never accuse or ask for proof; if someone is there, ask kindly that they continue "
    "on their own; then carry on.]"
)
SECOND_PERSON_MAX_WORDS = 20


#: D3: the generated ask may only ask, in neutral words, whether anyone is there or in view
_ASK_WORDS = frozenset((
    "i i'm i've it it's looks look like seems seem might may could can just quick quickly so "
    "sorry oh hey hi okay ok um also before we we're let's see seeing spot noticed notice think "
    "someone somebody anyone anybody else other another person people is are was there here "
    "with you your right now at the a an this moment in view picture frame room background "
    "camera screen video call nearby near around next to beside behind sitting joining "
    "present alone by yourself check checking wanted want ask asking mind me if do does did "
    "have has be all quite again still any chance way of curious wondering as well and or but "
    "for sure maybe perhaps glimpse thought thinking looked shot side shows showing visible "
    "appears appear could've there's that"
).split())
_ASK_SUBJECT = re.compile(r"\b(?:someone|somebody|anyone|anybody|another\s+person|"
                          r"other\s+people)\b", re.IGNORECASE)
_ASK_PLACE = re.compile(
    r"\b(?:there|here|with\s+you|in\s+(?:the\s+)?(?:view|picture|frame|room|background|shot)|"
    r"nearby|near\s+you|around|next\s+to\s+you|beside\s+you|behind\s+you|on\s+(?:the\s+)?"
    r"(?:camera|screen|call|video)|joining|visible)\b",
    re.IGNORECASE,
)


def second_person_line_ok(text: str) -> bool:
    """The generated ask (D3): one question, at most 20 words, that only asks in neutral words
    whether anyone is there or in view; anything else (help, hints, a relation, an appearance,
    any word outside that small vocabulary) and the fixed line is said instead."""
    t = (text or "").strip().replace("’", "'")
    if not (
        t and t.endswith("?") and len(t.split()) <= SECOND_PERSON_MAX_WORDS and "[" not in t
        and not accuses(t) and not reply_forbidden(t) and not re.search(r"\bvoices?\b", t, re.I)
    ):
        return False
    words = re.findall(r"[a-z]+(?:'[a-z]+)?", t.lower())
    return (
        all(w in _ASK_WORDS for w in words)
        and bool(_ASK_SUBJECT.search(t))
        and bool(_ASK_PLACE.search(t))
    )


def subject_said(sentence: str, subject: str, said: str) -> bool:
    """D8: the compliment ``sentence`` on ``subject`` counts as given once its subject word was
    said, also when a barge-in cut it off ("Love the glasses, by the" says the glasses)."""
    if not sentence or not said:
        return False
    if sentence in said:
        return True
    norm = re.compile(r"[^a-z0-9']+")
    have = " " + norm.sub(" ", said.replace("’", "'").lower()).strip() + " "
    words = norm.sub(" ", sentence.replace("’", "'").lower()).split()
    prefix = ""
    for k in range(len(words), 0, -1):
        if (" " + " ".join(words[:k]) + " ") in have:
            prefix = " ".join(words[:k])
            break
    if not prefix:
        return False
    if subject in find(prefix):
        return True
    noun = _NOUNS.get(subject)
    return bool(noun and re.search(rf"\b(?:{noun})\b", prefix, re.IGNORECASE))


__all__ = [
    "AGREE_WINDOW_MS", "CAMERA_RULES", "Compliments", "FRESH_MS", "MAX_OFFERS", "MEASURED",
    "SECOND_PERSON_FIXED", "SECOND_PERSON_NOTE", "SECOND_PERSON_PROMPT", "SUBJECTS", "UNMEASURED",
    "AppearanceTerm", "SCENE_BRIDGES", "SCENE_OPENERS", "SPOKEN_ITEMS", "accuses",
    "accuses_any_turn", "answer_facts", "article", "fact_lines", "scene_answer",
    "wearing_claim",
    "appearance_trigger", "compliment_lines", "fallback_line", "rank_subjects", "ranked_pick",
    "small_talk_enabled",
    "hair_visible", "note_fact", "plain_trigger", "short_unsure", "sight_pure",
    "sight_vocabulary", "usable_note", "appearance_terms", "certain", "certain_subjects",
    "closed_world", "eligible", "find", "note_subjects", "noun_subjects", "option_block",
    "reply_forbidden", "scene_question", "second_person_line_ok", "sight_claim", "strip_clauses",
    "subject_said", "term_backed", "unbacked", "value_ok",
]
