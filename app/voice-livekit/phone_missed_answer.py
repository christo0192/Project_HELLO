"""M036 S24: missed-answer repair (PHONE_MISSED_ANSWER_REPAIR, dark).

Behind ``PHONE_MISSED_ANSWER_REPAIR`` and the M036 master ``PHONE_M036_BUNDLE``
(both default OFF; master OFF always wins). The child is effective only with
its prerequisites S06 (``PHONE_REPEAT_PRESENCE_REPAIR``), S20
(``PHONE_REPAIR_BUDGET``) and S13 (``PHONE_GENERAL_FOLLOWUPS``) ON. OFF, the
coordinator never calls anything here.

The 2026-12-02 demo call (RCA ``rca-jerin-call.md``) moved past four planned
questions whose replies did not answer them: an off-topic correction (q3), a
bare "Sure." to the two-part day-shift and office question (q4), a deferral
with an unpunctuated question back (q6) and a garbled reply (q10); and it
answered a late clarification in the closing Q&A as if it were a question.
This module holds the pure readers the coordinator consults for those shapes:

* ``missed_answer_kind``: ONE missed-answer repair of the SAME question
  (correction of an earlier detail, or a garble on a reviewed two-part
  question), or the bare yes / no on a reviewed multi-part question
  (``bare_binary_open_parts`` names the parts still open);
* ``question_back_shape``: an explicit deferral or an indirect question to
  the interviewer with no question mark, routed through the existing
  question-back path (answered briefly, then the same question);
* ``qna_late_statement``: a declarative late answer or correction in the
  closing Q&A, acknowledged as a statement instead of answered as a question.

"When in doubt, advance": every reader abstains on any sign of an answer (a
figure, slots, coverage, a plain answer, a decline, a question mark, a short
yes / no to a question with no reviewed shape). Nothing here reads the
environment except the flag reader, authors question text, waits or logs.
"""

from __future__ import annotations

import os
import re
from typing import Any

import phone_m036_bundle
import phone_question_slots as slots

FLAG = "PHONE_MISSED_ANSWER_REPAIR"
LOG_TYPE = "phone_missed_answer"

#: Repair kinds (logged as ``error_category`` suffixes; content-free).
CORRECTION = "correction"
GARBLE = "garble"
BARE_BINARY = "bare_binary"
KINDS = (CORRECTION, GARBLE, BARE_BINARY)


def missed_answer_repair_enabled() -> bool:
    """S24 is phone-only and dark unless the master, its own switch and its
    prerequisites S06, S20 and S13 are all ON (each read literally)."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_MISSED_ANSWER_REPAIR") or "").strip().lower() == "on"
    s06_on = (os.getenv("PHONE_REPEAT_PRESENCE_REPAIR") or "").strip().lower() == "on"
    s20_on = (os.getenv("PHONE_REPAIR_BUDGET") or "").strip().lower() == "on"
    s13_on = (os.getenv("PHONE_GENERAL_FOLLOWUPS") or "").strip().lower() == "on"
    return master_on and child_on and s06_on and s20_on and s13_on


def _clean(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    return " ".join(text.replace("’", "'").replace("‘", "'").strip().split())


_TOKEN_RE = re.compile(r"[a-z']+")
#: Any figure (digits or a spelled cardinal): a number may be the answer.
_FIGURE_RE = re.compile(
    r"\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|"
    r"fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|"
    r"ninety|hundred|thousand|lakh|lakhs|lac|lacs|crore|crores|half|couple)\b",
    re.I,
)
#: First person: a garble repair never fires on the candidate talking about
#: themselves ("I have never done that" is an answer the evaluators miss).
_FIRST_PERSON_RE = re.compile(
    r"\b(?:i|i'm|im|i've|ive|i'd|i'll|me|my|mine|myself|we|we're|we've|our|us|mujhe|mera|meri|mere|main|hum)\b",
    re.I,
)
#: An explicit correction of an earlier detail ("it is not X, it is Y",
#: "by the way", "correction", "I meant"). Only these make a correction.
_CORRECTION_RE = re.compile(
    r"\b(?:by\s+the\s+way|correction|i\s+meant|i\s+misspoke|let\s+me\s+correct|to\s+correct\s+(?:you|that|myself)|"
    r"(?:it'?s|it\s+is|that'?s|that\s+is|its)\s+not\s+[\w'-]+(?:\s+[\w'-]+){0,2},?\s+(?:it'?s|it\s+is|its|but)\b|"
    r"not\s+[\w'-]+(?:\s+[\w'-]+){0,2},?\s+(?:it'?s|it\s+is|its)\s+[\w'-]+)",
    re.I,
)
#: Words that make a short reply a yes / no / stance (the bare-binary reading).
_BINARY_WORDS = frozenset("""
yes yeah yep yup ya haan han ji sure okay ok fine absolutely definitely of course no nope nah nahi nahin
not really
""".split())
_FILLER_WORDS = frozenset("""
um umm uh uhh hmm hm ah oh so well okay ok like right sir ma'am maam madam mam actually see
""".split())
_BINARY_CORE = frozenset("""
yes yeah yep yup ya haan han ji sure absolutely definitely course no nope nah nahi nahin
""".split())
_LEAD_FILLER_RE = re.compile(r"^\W*(?:(?:um+|uh+|hmm+|hm+|ah+|oh+|so|well|like|actually|see)\W+)+", re.I)


def strip_lead_filler(text: Any) -> str:
    """The reply without leading spoken fillers ("um, yeah." -> "yeah.").
    Used only for S13's slot reading when S24 is ON (a filler before a
    yes / no made both parts UNCERTAIN: 2026-11-30 "um, yeah.")."""
    clean = _clean(text)
    stripped = _LEAD_FILLER_RE.sub("", clean)
    return stripped if stripped.strip() else clean


#: The yes / no words a short reply is normalised by (S2: "Haan ji." reads
#: as "Yes."). The first one found decides.
_YES_CORE = frozenset("yes yeah yep yup ya haan han ji sure absolutely definitely course okay ok fine".split())
_NO_CORE = frozenset("no nope nah nahi nahin".split())


def slot_reading_text(text: Any) -> str:
    """What S13's slot readers (and S24's bare yes / no reading) see, with S24
    ON: a short yes / no reply ("Sure.", "Okay sure.", "Haan ji.", "Yeah.",
    "Of course.", "Nahi.", with a leading filler) reads exactly as "Yes." or
    "No."; any other reply is the reply without its leading filler (review
    S2). The caller uses it only with S24 ON (flag-off bytes unchanged)."""
    clean = _clean(text)
    tokens = [t.strip("'") for t in _TOKEN_RE.findall(clean.casefold()) if t.strip("'")]
    if tokens and "not" in tokens and "really" in tokens and all(
            t in {"not", "really"} or t in _FILLER_WORDS for t in tokens):
        return "No."  # "Not really." / "um, not really."
    if short_binary(clean):
        for token in tokens:
            if token in _NO_CORE:
                return "No."
            if token in _YES_CORE:
                return "Yes."
    return strip_lead_filler(clean)


def short_binary(text: Any) -> bool:
    """A short yes / no / stance reply with nothing else ("Sure.", "um, yeah.",
    "No ma'am.", "Okay sure"): at most five word tokens, every one a yes / no /
    stance or filler word, at least one a real yes / no word."""
    tokens = [t.strip("'") for t in _TOKEN_RE.findall(_clean(text).casefold())]
    tokens = [t for t in tokens if t]
    if not tokens or len(tokens) > 5:
        return False
    if not all(t in _BINARY_WORDS or t in _FILLER_WORDS or t in {"of", "course", "not", "really"}
               for t in tokens):
        return False
    return any(t in _BINARY_CORE for t in tokens)


#: A turn ending like this is unfinished (a split final): never repaired.
_UNFINISHED_TAILS = (":", ",", "-", "…", "...", ";")
#: Words that carry no correction content of their own.
_CORRECTION_FILLER = frozenset("""
sorry so um uh hmm okay ok actually just a small the that this it is it's its was and but well yes yeah no
by way correction i meant misspoke let me correct to not
""".split())


def _askable_mandatory(spec: Any) -> list[Any]:
    return [slot for slot in spec.slots if slot.mandatory and slot.askable]


#: Review S2 (orchestrator decision): the bare yes / no repair applies only
#: to the reviewed day-shift-and-office shape (q4), the owner's case. On the
#: other two-part shapes a yes / no is read as "Yes." / "No." and S13's
#: own part logic decides.
BARE_BINARY_SPEC_PREFIX = "q4."


def bare_binary_open_parts(question_text: Any, text: Any) -> tuple[str, ...] | None:
    """The slot keys a bare yes / no leaves open on a reviewed question with
    two or more askable parts, when it settles NONE of them; else None.

    Only a reviewed template shape (``phone_question_slots``): a question
    with no reviewed shape is never probed here (a bare "Yes." to a closed
    question is a complete answer)."""
    if not short_binary(text):
        return None
    resolved = slots.resolve_question_spec(question_text)
    if resolved is None:
        return None
    spec, _ = resolved
    if not spec.spec_id.startswith(BARE_BINARY_SPEC_PREFIX):
        return None  # review S2: only the day-shift-and-office shape (the owner's case)
    askable = _askable_mandatory(spec)
    if len(askable) < 2:
        return None
    results = slots.evaluate_slots(resolved, [slot_reading_text(text)])
    if any(results[slot.slot_id].status == slots.ANSWERED for slot in spec.slots if slot.mandatory):
        return None  # one part is settled: S13 owns a single missing part
    open_parts = tuple(
        spec.spec_id.split(".")[0] + "." + slot.slot_id for slot in askable
        if results[slot.slot_id].status in (slots.UNCERTAIN, slots.DEFINITELY_MISSING)
    )
    return open_parts if len(open_parts) >= 2 else None


def part_labels(question_text: Any, part_keys: Any) -> list[str]:
    """Neutral third-person descriptions of the open parts (S13's one table,
    ``PART_LABEL``), filled only from the plan question. Never question text."""
    resolved = slots.resolve_question_spec(question_text)
    values: dict[str, str] = {}
    if resolved is not None:
        values = {k: " ".join(str(v).split()) for k, v in resolved[1].groupdict().items() if v}
    labels = []
    for key in part_keys or ():
        template = slots.PART_LABEL.get(key)
        if template is None:
            continue
        try:
            labels.append(template.format(**values))
        except (KeyError, IndexError):
            continue
    return labels


def _blocked(question_text: Any, text: str, dims: Any) -> bool:
    """Any sign of an answer, a question, a control or a claimed shape."""
    if not text or "?" in text or not isinstance(dims, dict):
        return True
    if dims.get("disposition") != "answered":
        return True  # non-answers / declines keep the inherited gate
    if dims.get("answer_evidence") or dims.get("slots") or dims.get("clarification") \
            or dims.get("decline") or dims.get("candidate_question") or dims.get("directed_question"):
        return True
    if _FIGURE_RE.search(text):
        return True
    if slots.plain_answer(question_text, [text]) is not None:
        return True  # load-bearing: "Whitefield." / "I stay in <area>." are answers
    return False


# ── Fix 1 (2026-12-03): S24's own reading of a correction ──────────────
#
# ``phone.phone_turn_dimensions`` calls a reply "related" as soon as it
# carries ANY work word ("company", "manager", "role" ...), so "By the way, my
# last company is Scalar, not Scale." read as on topic for the talk-time
# question and was never repaired (combined paid test, 3 of 3). That reader
# is shared and stays as it is; S24 reads the shape itself, narrowly:
#
# * a "related" reply is a correction only when it is NOTHING BUT a naming
#   statement about a company / employer / manager / name ("<my last company>
#   is Scalar, not Scale", "<manager's name> is not Rajiv, it is Ravi"),
#   optionally after a correction marker, whose two sides are names
#   (``_name_like``), and it shares no content word (light stem) and no word
#   family (``_FAMILIES``) with the question;
# * an "unrelated" reply keeps today's rule, except that a contrast whose two
#   sides are ordinary words ("it's not the money, it's the growth") is an
#   answer shape, never a correction.

#: A contrast "not Z, it is Y" (z first) or "Y, not Z" (y first).
_CONTRAST_ZY_RE = re.compile(
    r"\bnot\s+(?P<z>[\w'&-]+(?:\s+[\w'&-]+){0,2}?)\s*,?\s+(?:it'?s|it\s+is|its|it\s+was|but|rather)\s+"
    r"(?P<y>[\w'&-]+(?:\s+[\w'&-]+){0,2})",
    re.I,
)
_CONTRAST_YZ_RE = re.compile(
    # The token starts a word (review NOTE 1: no quadratic scan of a long token).
    r"(?<![\w'&-])(?P<y>[\w'&-]+)\s*,?\s+not\s+(?P<z>[\w'&-]+(?:\s+[\w'&-]+){0,2})",
    re.I,
)
_DETERMINERS = frozenset("the a an my our their his her its".split())
_PRONOUN_I = frozenset("i i'm i've i'd i'll".split())


def _head(words: str, *, last: bool = False) -> str:
    tokens = [t for t in words.split() if t.casefold().strip("'") not in _DETERMINERS]
    if not tokens:
        return ""
    return (tokens[-1] if last else tokens[0]).strip("'.,")


def _edit_distance(a: str, b: str) -> int:
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        current = [i]
        for j, cb in enumerate(b, 1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ca != cb)))
        previous = current
    return previous[-1]


def _name_like(y: str, z: str) -> bool:
    """The two sides of a contrast are names, not ordinary words: both
    capitalised (never the pronoun "I"), or two spellings of one name
    ("acme" / "acmex", "scale" / "scalar": a prefix or at most two edits,
    four letters or more, not the same word)."""
    if not y or not z:
        return False
    if all(w[:1].isupper() and w.casefold() not in _PRONOUN_I for w in (y, z)):
        return True
    a, b = y.casefold(), z.casefold()
    if a == b or min(len(a), len(b)) < 4 or not a.isalpha() or not b.isalpha():
        return False
    if a.startswith(b) or b.startswith(a):
        return True
    if max(len(a), len(b)) > 24 or abs(len(a) - len(b)) > 2:
        return False  # review NOTE 1: bounded cost on every turn
    return _edit_distance(a, b) <= 2


def _contrasts(clean: str) -> list[tuple[str, str]]:
    """Every contrast in the reply as (y head, z head)."""
    pairs = [(_head(m.group("y")), _head(m.group("z"))) for m in _CONTRAST_ZY_RE.finditer(clean)]
    pairs += [(_head(m.group("y"), last=True), _head(m.group("z"))) for m in _CONTRAST_YZ_RE.finditer(clean)]
    return [(y, z) for y, z in pairs if y and z]


#: The naming subject of a correction in a "related" reply.
_NAMING_SUBJECT = (
    r"(?:company(?:'s)?(?:\s+name)?|employer(?:'s)?(?:\s+name)?|organi[sz]ation(?:'s)?(?:\s+name)?|"
    r"firm(?:'s)?(?:\s+name)?|manager(?:'s)?(?:\s+name)?|boss(?:'s)?(?:\s+name)?|name)"
)
#: A name: one word in any case, then at most two more CAPITALISED words
#: (case-sensitive on purpose). No "." inside (review BLOCKER 1: "Scale. Yes."
#: must not become one name).
_NAME_WORDS = r"[A-Za-z][\w'&-]*(?:\s+[A-Z][\w'&-]*){0,2}"
_NAMING_YZ_RE = re.compile(
    r"\b(?P<subject>(?i:" + _NAMING_SUBJECT + r"))\s+(?i:is|was)\s+(?P<y>" + _NAME_WORDS
    + r")\s*,?\s+(?i:not)\s+(?P<z>" + _NAME_WORDS + r")(?P<end>\W*)$",
)
_NAMING_ZY_RE = re.compile(
    r"\b(?P<subject>(?i:" + _NAMING_SUBJECT + r"))\s+(?i:is|was)\s+(?i:not)\s+(?P<z>" + _NAME_WORDS
    + r")\s*,?\s+(?i:it'?s|it\s+is|its|but)\s+(?P<y>" + _NAME_WORDS + r")(?P<end>\W*)$",
)
#: Review BLOCKER 1: any sentence break inside the statement means a further
#: sentence follows it (an answer may ride there): advance.
_SENTENCE_BREAK_RE = re.compile(r"[.!?;…]")
#: Words allowed before the naming statement: a correction marker, fillers,
#: determiners and "last / previous / current" (nothing that can answer).
#: Review BLOCKER 2: no word that can itself be an answer (yes, no, okay,
#: sure, haan, ji, nahi, fine, right ...): "Yes, by the way, <name fix>"
#: answers a closed question.
_NAMING_LEAD = frozenset("""
by the way correction let me correct to you that myself i misspoke sorry so um uh hmm actually just a
small quick oh sir ma'am maam madam and also my our last previous current old earlier former
""".split())
#: Word families: a question that names one of these (or a word of the
#: same family) is about what the naming statement says, so it may be an
#: answer: advance.
_FAMILIES = (
    frozenset("company companies employer employers organisation organization organisations organizations "
              "firm firms workplace startup work worked working job jobs client clients customer customers "
              "account accounts brand brands vendor vendors partner partners employ employed employment "
              "employee placed mnc edtech industry domain".split()),
    frozenset("manager managers boss bosses supervisor supervisors report reported reporting lead "
              "leader leaders tl head heads senior".split()),
    frozenset("name names named called".split()),
)
#: Review SHOULD 1 / NOTE 8: a naming statement with NO strong marker is
#: ambiguous (it may name what was asked). It is repaired only when the
#: question is clearly about something else: never on an entity question
#: (who / whom / whose / which / where, "name of") or on a question about the
#: candidate and their work.
_ABOUT_YOU_WORDS = frozenset("""
role roles yourself background experience profile career employ employed employment employee placed mnc edtech
industry domain product products
""".split())
_ENTITY_QUESTION_RE = re.compile(r"\b(?:who|whom|whose|which|where|name\s+of)\b", re.I)
#: An explicit side-note / correction marker (the marker alternatives of
#: ``_CORRECTION_RE``). Orchestrator review 2026-12-03: with one of these the
#: unrelated branch keeps main's rule exactly, and a bare "name" statement
#: is a correction only after one of these.
_STRONG_MARKER_RE = re.compile(
    r"\b(?:by\s+the\s+way|correction|i\s+meant|i\s+misspoke|let\s+me\s+correct|"
    r"to\s+correct\s+(?:you|that|myself))\b",
    re.I,
)
#: ``phone._TOPIC_STOPWORDS`` (copied; pinned equal in the tests): the
#: question words that are never a content anchor.
_QUESTION_STOPWORDS = frozenset(
    "a about an and any are as at be been but by can could did do does for "
    "from had has have how i if in is it its me my of on or our so tell that "
    "the their them they this to us walk we what when which who why will "
    "with would you your please briefly describe share me currently".split()
)
_COVERAGE_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _stem(token: str) -> str:
    for suffix in ("ing", "ed", "es", "s"):
        if token.endswith(suffix) and len(token) - len(suffix) >= 3:
            return token[: -len(suffix)]
    return token


def _shares_question_word(question_text: Any, clean: str) -> bool:
    """A content word (light stem) or a word family in common with the
    question: the reply may be about what was asked."""
    question = question_text.casefold() if isinstance(question_text, str) else ""
    q_tokens = {t for t in _COVERAGE_TOKEN_RE.findall(question) if t not in _QUESTION_STOPWORDS}
    a_tokens = set(_COVERAGE_TOKEN_RE.findall(clean.casefold()))
    if {_stem(t) for t in q_tokens} & {_stem(t) for t in a_tokens}:
        return True
    return any(family & q_tokens and family & a_tokens for family in _FAMILIES)


def _named_correction(question_text: Any, clean: str) -> bool:
    """A "related" reply that is only a naming statement correcting a name
    (see the block comment above). Pure; abstains on anything else."""
    match = _NAMING_YZ_RE.search(clean) or _NAMING_ZY_RE.search(clean)
    if match is None:
        return False
    if not _name_like(_head(match.group("y")), _head(match.group("z"))):
        return False
    statement = clean[match.start():].rstrip(" \t.!?…")
    if _SENTENCE_BREAK_RE.search(statement):
        return False  # review BLOCKER 1: a further sentence follows: advance
    lead_text = clean[: match.start()]
    lead = [t.strip("'") for t in _TOKEN_RE.findall(lead_text.casefold())]
    if any(t and t not in _NAMING_LEAD for t in lead):
        return False  # anything else in the turn may be an answer: advance
    marked = _STRONG_MARKER_RE.search(lead_text) is not None
    if match.group("subject").casefold() == "name" and not marked:
        # "The name is Ravi, not Rajiv." may answer "who referred you": a bare
        # "name" statement is a correction only after an explicit marker.
        return False
    if not marked:
        question = question_text if isinstance(question_text, str) else ""
        if _ENTITY_QUESTION_RE.search(question):
            return False  # review SHOULD 1: it may name what was asked
        if set(_COVERAGE_TOKEN_RE.findall(question.casefold())) & _ABOUT_YOU_WORDS:
            return False  # review NOTE 8: about the candidate and their work
    return not _shares_question_word(question_text, clean)


def missed_answer_kind(question_text: Any, text: Any, dims: Any) -> str | None:
    """``correction`` / ``garble`` / ``bare_binary`` when the reply to a
    delivered question settled nothing of it; None (advance, today's path)
    on anything else.

    * ``bare_binary``: a reviewed question with two or more askable parts,
      a short yes / no that settles none of them.
    * ``correction``: any question; an explicit correction marker, topic
      unrelated, no first-person answer shape beyond the marker.
    * ``garble``: a reviewed question with two or more askable mandatory
      parts, every part UNCERTAIN, topic unrelated, no first person, at least
      four words, not a short yes / no.

    The caller has already excluded every other claim (S06, S07, S13, the
    NONANSWER re-ask, identity / conflict, continuation, S23)."""
    clean = _clean(text)
    if not isinstance(dims, dict) or not clean:
        return None
    if clean.rstrip().endswith(_UNFINISHED_TAILS):
        return None  # review S3: "Yes," / "Sure," is a fragment, never repaired
    if bare_binary_open_parts(question_text, clean) is not None:
        if "?" in clean or dims.get("answer_evidence") or dims.get("slots") \
                or dims.get("decline") or dims.get("clarification"):
            return None
        return BARE_BINARY
    if short_binary(clean):
        return None  # a short yes / no anywhere else is an answer
    if clean.rstrip().endswith(_UNFINISHED_TAILS):
        return None  # a fragment ("Sorry, correction:"): its continuation may follow
    if _blocked(question_text, clean, dims):
        return None
    if dims.get("topic_relation") == "related":
        # Fix 1: work words made it "related"; only a pure naming correction
        # that shares nothing with the question is repaired (never a garble).
        return CORRECTION if _named_correction(question_text, clean) else None
    if dims.get("topic_relation") != "unrelated":
        return None
    if _CORRECTION_RE.search(clean):
        if _STRONG_MARKER_RE.search(clean) is None:
            # The contrast shape alone made it match (no explicit marker).
            if slots.resolve_question_spec(question_text) is None:
                # Review NOTE 4: on a question with no reviewed spec ("Which
                # city are you based in?" / "It's not Mumbai, it's Bangalore.")
                # a contrast is an answer: advance.
                return None
            contrasts = _contrasts(clean)
            if contrasts and not any(_name_like(y, z) for y, z in contrasts):
                # Fix 1: "it's not the money, it's the growth" is an answer
                # shape; with a marker main's rule stands.
                return None
        rest = [t for t in _TOKEN_RE.findall(clean.casefold())
                if t.strip("'") and t not in _CORRECTION_FILLER]
        return CORRECTION if len(rest) >= 2 else None
    resolved = slots.resolve_question_spec(question_text)
    if resolved is None:
        return None  # no reviewed shape: only an explicit marker repairs
    spec, _ = resolved
    askable = _askable_mandatory(spec)
    if len(askable) < 2:
        return None  # single-part shapes: S07 / the gate own them
    if _FIRST_PERSON_RE.search(clean):
        return None
    tokens = [t for t in _TOKEN_RE.findall(clean.casefold()) if t.strip("'")]
    if len(tokens) < 4:
        return None
    results = slots.evaluate_slots(resolved, [clean])
    if any(results[slot.slot_id].status != slots.UNCERTAIN for slot in spec.slots if slot.mandatory):
        return None
    return GARBLE


# ── RC1b: deferral / indirect question back with no question mark ─────

_DEFERRAL_RE = re.compile(
    r"\b(?:(?:i'?ll|i\s+will|i\s+can|let\s+me|we\s+can|we'?ll|can\s+we)\s+(?:come|get|go)\s+(?:back\s+)?to\s+"
    r"(?:that|this|it)|(?:tell|share|answer|say|give)\s+(?:you\s+)?(?:that\s+|this\s+|it\s+)?"
    r"(?:later|afterwards|in\s+a\s+(?:bit|while|minute|moment))|before\s+i\s+answer(?=\s*,)|"
    r"first\s+(?:i\s+(?:want|would\s+like|need)\s+to\s+(?:ask|know|check|understand|confirm|clarify)|"
    r"let\s+me\s+(?:ask|check|know)|tell\s+me|can\s+you))\b",
    re.I,
)
_INDIRECT_RE = re.compile(
    r"\b(?:i\s+(?:want|wanted|would\s+like|need|wish)\s+to\s+(?:know|understand|check|ask|confirm|clarify)|"
    r"do\s+you\s+know|have\s+you\s+(?:heard|seen|worked)|(?:can|could|would)\s+you\s+(?:tell|explain|share|let)\s+me|"
    r"tell\s+me\s+(?:about|more|what|how|whether|if))\b",
    re.I,
)
_SECOND_PERSON_RE = re.compile(r"\b(?:you|your|yours|you're)\b", re.I)


#: A clause that opens as a question of its own ("can we talk about the role").
_CLAUSE_ASKS_RE = re.compile(
    r"^\W*(?:can|could|shall|should|will|would|do|does|did|is|are|what|how|when|where|which|why|who)\b",
    re.I,
)
#: Clause boundaries for the substantive-answer check.
_CLAUSE_SPLIT_RE = re.compile(r"[,.;:!…]+|\s(?:and|but|so|because|then)\s", re.I)
#: Words that carry no answer content of their own.
_ANSWER_STOPWORDS = frozenset("""
i i'm im i've ive i'd i'll me my mine myself we we're we've our us a an the and or but so to of in on at
for with is am are was were be been it it's its this that these those you your um uh hmm okay ok yeah
yes no just actually well like know mean really very
""".split())


def _substantive_answer(question_text: Any, clean: str, match_spans: list) -> bool:
    """Review B1 safety rule: the turn carries a declarative answer of its
    own, outside the deferral / indirect phrase: any part of a reviewed
    question ANSWERED by S13's evaluators, or a first-person clause with at
    least three content words ("my name is Rahul and I sold courses at
    Unacademy", "I was in customer support at Teleperformance")."""
    resolved = slots.resolve_question_spec(question_text)
    # Only a multi-part shape's evaluators tell an answer apart: a single-part
    # shape reads ANY non-empty reply as ANSWERED (``_eval_single``).
    if resolved is not None and len(_askable_mandatory(resolved[0])) >= 2:
        spec, _ = resolved
        results = slots.evaluate_slots(resolved, [clean])
        if any(results[slot.slot_id].status == slots.ANSWERED for slot in spec.slots if slot.mandatory):
            return True
    rest = clean
    for start, end in sorted(match_spans, reverse=True):
        rest = rest[:start] + " , " + rest[end:]
    for clause in _CLAUSE_SPLIT_RE.split(rest):
        if not _FIRST_PERSON_RE.search(clause) or _CLAUSE_ASKS_RE.search(clause):
            continue  # a question of their own ("can we talk about the role") is no answer
        content = [t for t in _TOKEN_RE.findall(clause.casefold())
                   if t.strip("'") and t not in _ANSWER_STOPWORDS]
        if len(content) >= 3:
            return True
    return False


def question_back_answered(dims: Any) -> bool:
    """Review B1 safety rule, the coordinator's half: an answered turn with
    slots or coverage evidence is never a question back."""
    return isinstance(dims, dict) and dims.get("disposition") == "answered" and bool(
        dims.get("answer_evidence") or dims.get("slots"))


def question_back_blocked(dims: Any) -> bool:
    """The coordinator's check after a question-back shape: an answered turn
    with slots or coverage evidence (review B1) or a declined turn (review
    NOTE 11: "I would rather not say right now, first tell me the budget" is
    a decline the inherited gate owns) is never an S24 question back."""
    return question_back_answered(dims) or (
        isinstance(dims, dict) and (dims.get("disposition") == "declined" or bool(dims.get("decline"))))


def question_back_shape(question_text: Any, text: Any) -> str | None:
    """``deferral`` / ``indirect`` for a turn that puts the question off or
    asks the interviewer something WITHOUT a question mark; None otherwise.

    Abstains on a question mark (the inherited question paths own it), any
    figure, compensation words with a figure, a plain answer, or (review
    B1) any substantive declarative answer outside the phrase itself. The
    coordinator also abstains on slots or coverage evidence
    (``question_back_answered``)."""
    clean = _clean(text)
    if not clean or "?" in clean or _FIGURE_RE.search(clean):
        return None
    if slots.plain_answer(question_text, [clean]) is not None:
        return None
    kind = None
    spans = [m.span() for m in _DEFERRAL_RE.finditer(clean)]
    if spans:
        kind = "deferral"
    elif _SECOND_PERSON_RE.search(clean):
        spans = [m.span() for m in _INDIRECT_RE.finditer(clean)]
        if spans:
            kind = "indirect"
    if kind is None:
        return None
    spans += [m.span() for m in _INDIRECT_RE.finditer(clean)]
    if _substantive_answer(question_text, clean, spans):
        return None
    return kind


# ── RC4: a late answer / correction in the closing Q&A ────────────────

_LATE_CORRECTION_RE = re.compile(
    r"\b(?:i\s+meant|what\s+i\s+meant|i\s+mean\s+to\s+say|i\s+misspoke|correction|let\s+me\s+correct|"
    r"to\s+correct\s+(?:myself|that|what))\b",
    re.I,
)
_LATE_OPENER_RE = re.compile(
    r"^\W*(?:(?:so|and|but|actually|okay|ok|yeah|no|sorry|also|just)\W+)*(?:when|what|where|how)\s+i\s+"
    r"(?:say|said|mention(?:ed)?|told|meant|mean|talk(?:ed)?\s+about|was\s+saying)\b",
    re.I,
)
_LATE_REQUEST_RE = re.compile(
    r"\b(?:want(?:ed)?\s+to\s+(?:know|ask|understand|check|clarify)|would\s+like\s+to\s+(?:know|ask)|"
    r"can\s+you|could\s+you|will\s+you|would\s+you|tell\s+me|do\s+you|did\s+you|are\s+you|is\s+there|"
    r"are\s+there|is\s+it|what\s+(?:is|are|will|would|does|do)|when\s+(?:is|are|will|would|does|do|can)|"
    r"where\s+(?:is|are|will)|how\s+(?:much|many|long|soon|is|are|does|do|will))\b",
    re.I,
)


#: Review B2: an interrogative opening the text after the marker (or any
#: clause of it), or a question phrase anywhere after it.
_LATE_Q_START_RE = re.compile(
    r"^\W*(?:is|are|was|were|does|do|did|should|shall|can|could|will|would|which|whether|who|whom|why|how|"
    r"what|when|where)\b",
    re.I,
)
_LATE_Q_ANY_RE = re.compile(
    r"\b(?:which|whether|why|how|who|should\s+i|need\s+to\s+know|want(?:ed)?\s+to\s+(?:know|ask)|ask)\b",
    re.I,
)
#: Review B2 (orchestrator decision): a role, pay or process noun makes the
#: turn possibly a question about the job: abstain (it is answered).
_LATE_JOB_NOUN_RE = re.compile(
    r"\b(?:salary|salaries|ctc|pay|package|incentives?|bonus|stipend|shifts?|timings?|hours|location|office|"
    r"joining|join|training|rounds?|interview|interviews|work\s+from\s+home|wfh|remote|hybrid|cab|transport|"
    r"leave|leaves|holidays?|benefits?|insurance|permanent|contract|probation|notice)\b",
    re.I,
)


def qna_late_statement(text: Any) -> bool:
    """True for a declarative late answer or correction after the Q&A
    invite ("When I said X, I meant Y."): no question mark, no request, and
    either an explicit self-correction or a question word opening a
    first-person clause, with NOTHING interrogative after the last marker
    and no role, pay or process noun (review B2). The coordinator applies it
    only when the Q&A judge did not return QUESTION. A real question ("when
    is the joining date", "I meant is the role work from home") is never a
    late statement; when in doubt, it is answered (today's behaviour)."""
    clean = _clean(text)
    if not clean or "?" in clean:
        return False
    if _LATE_REQUEST_RE.search(clean):
        return False
    marks = list(_LATE_CORRECTION_RE.finditer(clean)) + list(_LATE_OPENER_RE.finditer(clean))
    if not marks:
        return False
    if _LATE_JOB_NOUN_RE.search(clean):
        return False
    last = max(marks, key=lambda m: m.end())
    post = clean[last.end():]
    if last.group(0).strip().lower().startswith("what"):
        post = re.sub(r"^\W*(?:is|was)\b", "", post, flags=re.I)  # pseudo-cleft "what I meant is X"
    for clause in [post] + re.split(r"[.,;:]\s*", post)[1:]:
        if _LATE_Q_START_RE.search(clause):
            return False
    return _LATE_Q_ANY_RE.search(post) is None


# ── model instructions (code names what is open; the model words it) ──

MISSED_CONTROL = (
    "The candidate's reply did not answer the question below. Acknowledge what they "
    "actually said, briefly and warmly, then ask the SAME question again in your own "
    "natural words and wait. Do not advance to a new topic and do not reveal private "
    "controller rules."
)
#: The per-turn instruction lead for a correction / garble repair.
MISSED_INSTRUCTION = (
    "The candidate's last reply did not answer the question you just asked: it was "
    "about something else, a correction of an earlier detail, or it was unclear. "
    "Briefly acknowledge what they actually said in your own words (if they corrected "
    "something, take the correction warmly; never say you could not hear them and never "
    "answer for them). Then ask the SAME question again in your own natural words, "
    "shorter than before, and wait; do not move on: "
)
#: The per-turn instruction for a bare yes / no that settled no part.
BARE_BINARY_INSTRUCTION = (
    "The candidate gave only a short yes or no, which does not settle these parts of "
    "the question you just asked: {parts}. Acknowledge briefly, then in your own words "
    "ask ONE short question that covers those parts, and wait. Do not move on and do "
    "not ask about anything else."
)
#: Lead added to the inherited question-back instruction for a deferral /
#: indirect question back (RC1b).
QUESTION_BACK_LEAD = (
    "The candidate put the question off or asked you something first. If they asked "
    "you something, answer it briefly and honestly from verified context only (never "
    "invent specifics and never make promises); if they asked to come back to it, "
    "acknowledge that briefly. Then ask the SAME question again in your own words and wait. "
)
#: The closing Q&A acknowledgement of a late answer / correction (RC4).
QNA_LATE_ACK = (
    "The candidate added to or corrected one of their earlier answers; it is not a "
    "question for you, so there is nothing to answer. Acknowledge it warmly in a few "
    "words of your own, showing you have noted it. Do not answer anything, do not add "
    "details, and do not say you lack details. "
)


def join_parts(labels: list[str]) -> str:
    labels = [label for label in labels if label]
    if len(labels) <= 1:
        return labels[0] if labels else ""
    return "; ".join(labels[:-1]) + "; and " + labels[-1]
