"""M036 S27 code-first part reading (pure, deterministic, no provider).

``read_parts(question_text, parts, hints, words)`` returns one letter per part:
``G`` (given), ``M`` (missing), ``?`` (cannot tell) or ``N`` (not needed: a
gated part whose gate was answered the other way).

THE BIAS (owner's first criterion, "not asking same question again even if it
have the answer"): a wrong ``M`` re-asks something the candidate said, so EVERY
route to ``M`` requires the absence of the evidence from the WHOLE reply, and
every doubt reads ``?`` or ``G``. ``?`` never asks anything by itself: the
coordinator's switch decides (``code``: move on; ``model``: one reading).

Hints are DATA from the save-time deriver (units / cues / category words);
they are read here only and never reach a model instruction. A part without
hints never reads ``M`` except by the bare yes / no shortcut elsewhere.

Reused vocabulary: the spoken cardinals of ``phone_question_slots`` (_NUM_WORDS
/ _CARDINALS), the Hindi number words of ``phone_doubt_ask._HINDI_FIGURE_RE``,
the yes / no openings of ``phone_question_slots`` (_AFFIRM_RE / _NEGATE_RE).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Sequence

import phone_question_slots as slots

GIVEN = "G"
MISSING = "M"
UNSURE = "?"
NOT_NEEDED = "N"

_TOKEN_RE = re.compile(r"\d+(?:\.\d+)?|[a-z][a-z0-9+#']*|%|\$|₹")
_NAMED_TOKEN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9+#.']*")
_SENTENCE_RE = re.compile(r"[^.!?;]+")
_CLAUSE_SPLIT_RE = re.compile(r",|;|\band\b|\bbut\b|\bwhile\b|\bwhereas\b", re.I)

#: English spoken numbers (the slot module's cardinals) and quantity words that
#: are a figure on their own.
_CARDINAL_WORDS = frozenset(slots._CARDINALS.split("|")) | frozenset(  # noqa: SLF001
    "thousand lakh lakhs lac lacs crore crores million billion hazaar hazar hajar sau".split())
_QUANTITY_WORDS = frozenset("half couple few dozen double triple zero nil none nothing immediate immediately".split())
#: A figure part asked and answered with a stance instead of a number ("a
#: decent hike", "as per market standards", "what is your budget?"): the
#: reviewed detectors take these as answered, so the part is never M.
_DEFLECT_RE = re.compile(
    r"\b(?:hike|increment|market|industry|standards?|budget|offer|negotiable|norms?|policy|your\s+side|"
    r"discuss|as\s+per|depends|depending|varies|varied|confidential|immediate\s+joiner|serving)\b", re.I)
#: Hindi number words (phone_doubt_ask._HINDI_FIGURE_RE): a figure only when a
#: unit word follows (``do`` and ``das`` are also English / other words).
_HINDI_NUMBERS = frozenset((
    "ek do teen tin char chaar paanch panch chhe chhah saat aath nau das gyarah barah pandrah "
    "bees tees chalis pachas pachaas saath sau dedh dhai sawa aadha hazaar hazar hajar"
).split())
#: Articles that are a figure only right before a unit ("an hour", "a lakh").
_ARTICLES = frozenset({"a", "an", "one"})
#: Words skipped between a figure and its unit ("40 to the 50 minutes",
#: "around uh 20K dollars").
_GAP_WORDS = frozenset("to the or uh um umm around about approx approximately roughly nearly almost a an "
                       "of per".split())
_PRONOUNS = frozenset("i we you they he she who".split())
#: Number suffixes the STT glues to digits ("20k", "10l").
_SUFFIX_UNITS = frozenset({"k", "l", "cr", "lpa", "m"})

#: A closed list of units any figure part may use when its hints name them
#: (the deriver's units are checked against this or the question words).
UNIT_LEXICON = frozenset((
    "minute minutes min mins hour hours hr hrs second seconds day days week weeks month months year years "
    "saal sal mahine mahina ghante ghanta din hafte hafta "
    "call calls dial dials connect connects lead leads conversation conversations customer customers "
    "enrolment enrolments enrollment enrollments admission admissions sale sales deal deals closure closures "
    "k thousand lakh lakhs lac lacs crore crores cr lpa ctc rupee rupees rs inr dollar dollars usd $ ₹ "
    "% percent percentage revenue per daily monthly yearly annual annually"
).split())
#: Cue families: a cue of one member stands for the family.
_CUE_FAMILIES = (
    frozenset("target targets quota quotas goal goals given assigned".split()),
    frozenset("achieved achieve achievement achieving hit crossed exceeded exceed reached closed did "
              "performance performed kiye kiya completed hitting hits performer performing numbers incentive "
              "incentives top above below beyond more less over under exceeding met meet meeting".split()),
)

_STANCE_RE = re.compile(
    r"\b(?:fine|ok|okay|comfortable|no\s+problem|no\s+issues?|sure|happy|willing|ready|can|could|will|"
    r"would|can'?t|cannot|won'?t|not\s+possible|difficult|works?|manageable|manage|prefer|good|"
    r"theek|chalega|haan|nahi|nahin|jaunga|jaungi|shifting|relocat\w*|move|moving)\b",
    re.I,
)
_BOTH_RE = re.compile(r"\b(?:both|either|all\s+(?:of\s+)?(?:them|these|those)|dono|sab)\b", re.I)
_YES_NO_TOKEN_RE = re.compile(r"\b(?:yes|yeah|yep|yup|ya|haan|han|ji|no|nope|nah|nahi|nahin)\b", re.I)
_NEGATION_RE = re.compile(r"\b(?:no|not|never|haven'?t|hasn'?t|didn'?t|don'?t|nahi|nahin|nope|nah)\b", re.I)
_FILLER_SENTENCE_RE = re.compile(r"^\W*(?:(?:okay|ok|um+|uh+|hmm+|so|well|right|yeah\s+yeah|alright)\W*)*$", re.I)


@dataclass(frozen=True)
class Figure:
    index: int          # token index of the number
    unit: str | None    # the unit word found next to it (lower case), if any
    unit_index: int | None
    clause: int         # clause number in the reply


def _clean(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    return " ".join(text.replace("’", "'").replace("‘", "'").split())


def _tokens(text: str) -> list[str]:
    out: list[str] = []
    for match in _TOKEN_RE.finditer(text.lower()):
        token = match.group(0)
        # "20k" / "10l": the digits and the glued unit are two tokens.
        glued = re.fullmatch(r"(\d+(?:\.\d+)?)(k|l|cr|lpa|m)", token)
        if glued:
            out.extend([glued.group(1), glued.group(2)])
        else:
            out.append(token)
    return out


def _stem(token: str) -> str:
    for suffix in ("ing", "ed", "es", "s"):
        if token.endswith(suffix) and len(token) - len(suffix) >= 3:
            return token[: -len(suffix)]
    return token


def _clauses(text: str) -> list[tuple[str, int, int]]:
    """(token, clause number, sentence number) for every token of the reply."""
    out: list[tuple[str, int, int]] = []
    clause = 0
    for sentence_no, sentence in enumerate(_SENTENCE_RE.findall(text.lower())):
        for piece in _CLAUSE_SPLIT_RE.split(sentence):
            for token in _tokens(piece):
                out.append((token, clause, sentence_no))
            clause += 1
    return out


def _token_match(token: str, cue: str) -> bool:
    """Paid check P3: one reply token against one cue token: the same stem,
    or (both 4+ letters) the same first four letters, the label grounding rule
    ("targets" ~ "target", "achieved" ~ "achieve")."""
    if not token or not cue:
        return False
    if _stem(token) == _stem(cue):
        return True
    return len(token) >= 4 and len(cue) >= 4 and token[:4] == cue[:4]


def _matches(tokens: list[str], start: int, phrase: Sequence[str]) -> bool:
    if start + len(phrase) > len(tokens):
        return False
    return all(_token_match(tokens[start + k], word) for k, word in enumerate(phrase))


def _phrase_positions(tokens: list[str], phrase: str) -> list[tuple[int, int]]:
    words = _tokens(phrase)
    if not words:
        return []
    return [(i, i + len(words)) for i in range(len(tokens)) if _matches(tokens, i, words)]


def _is_unitish(token: str, units: frozenset[str]) -> bool:
    return token in units or _stem(token) in {_stem(u) for u in units}


_ARTICLE_UNIT_STEMS = frozenset(_stem(u) for u in (
    "minute minutes hour hours hr day days week weeks month months year years lakh lakhs crore crores "
    "thousand hundred k dozen couple"
).split())


def _unit_phrase_end(tokens: list[str], clause_of: list[int], unit_index: int, all_units: frozenset[str]) -> int:
    """End (exclusive) of the unit phrase that starts at ``unit_index``:
    "20K dollars", "calls per day", "calls a day"."""
    j = unit_index + 1
    while j < len(tokens) and clause_of[j] == clause_of[unit_index] and (
            _is_unitish(tokens[j], all_units) or tokens[j] in {"per", "a", "an", "every", "each"}):
        j += 1
    return j


def _find_figures(tokens: list[str], clause_of: list[int], all_units: frozenset[str]) -> list[Figure]:
    """Every figure in the reply with the unit word found next to it.

    A figure is: digits; an English cardinal or quantity word; an article or a
    Hindi number word directly before a unit ("an hour", "do saal"). A range
    ("20 to 30", "40 to the 50") is two figures that share the unit after it."""
    figures: list[Figure] = []
    consumed: set[int] = set()  # unit tokens already read as a figure's unit
    n = len(tokens)
    for i, token in enumerate(tokens):
        if i in consumed:
            continue
        is_figure = token[0].isdigit() or token in _CARDINAL_WORDS or token in _QUANTITY_WORDS
        if not is_figure and (token in _ARTICLES or token in _HINDI_NUMBERS):
            nxt = tokens[i + 1] if i + 1 < n else ""
            if token in _ARTICLES:
                # "an hour", "a lakh": an amount; "a sales target", "a day" after
                # a figure: not one (the latter is read in the figure's unit phrase).
                is_figure = _stem(nxt) in _ARTICLE_UNIT_STEMS
            else:
                is_figure = _is_unitish(nxt, all_units) or nxt in _SUFFIX_UNITS
            if token == "do" and i > 0 and tokens[i - 1] in _PRONOUNS:
                is_figure = False  # "I do calls": the English verb, not Hindi two
        if not is_figure:
            continue
        if i > 0 and (tokens[i - 1] in _CARDINAL_WORDS or tokens[i - 1][0].isdigit()) \
                and token in _CARDINAL_WORDS:
            continue  # "twenty five", "10 lakh": one figure (counted at its first word)
        unit = unit_index = None
        # Currency before the number ("$ 500", "rs 20000").
        if i > 0 and tokens[i - 1] in {"$", "₹", "rs", "inr", "usd"}:
            unit, unit_index = tokens[i - 1], i - 1
        j = i + 1
        while unit is None and j < n and j <= i + 6 and clause_of[j] == clause_of[i]:
            word = tokens[j]
            if _is_unitish(word, all_units) or word in _SUFFIX_UNITS:
                unit, unit_index = word, j
                break
            if word in _GAP_WORDS or word[0].isdigit() or word in _CARDINAL_WORDS:
                j += 1
                continue
            break
        if unit_index is not None:
            # "half an hour": "an" is not a figure; "150 calls a day": nor is "a day".
            consumed.update(range(i + 1, _unit_phrase_end(tokens, clause_of, unit_index, all_units)))
        figures.append(Figure(i, unit, unit_index, clause_of[i]))
    return figures


#: Review V1: explicit vague-quantity words (English and Hinglish).
_VAGUE_QUANTITY = frozenset(
    "good well decent fine high great lots many much plenty enough bahut kaafi kafi achha accha acha "
    "theek thik badhiya".split())
#: Of those, the ones that are also spoken openers ("Well, ...", "Okay, ..."):
#: they count only when they do not open a clause.
_OPENER_WORDS = frozenset("well okay ok fine achha accha acha theek thik".split())


def _has_vague_quantity(tokens: list[str], clause_of: list[int]) -> bool:
    for i, token in enumerate(tokens):
        if token == "lot" and i > 0 and tokens[i - 1] == "a":
            return True
        if token not in _VAGUE_QUANTITY:
            continue
        if token == "well" and i > 0 and tokens[i - 1] == "as":
            continue  # "as well": also, not a quantity
        opens_clause = i == 0 or clause_of[i] != clause_of[i - 1]
        if token in _OPENER_WORDS and opens_clause:
            continue
        return True
    return False


def _cue_tokens(hint: dict | None) -> list[str]:
    """Paid check P3: the cue phrases as single tokens; filler words inside a
    cue ("average", "each", "expected", "how long") neither match nor fail."""
    out: list[str] = []
    for cue in (hint or {}).get("cues", []):
        if not isinstance(cue, str):
            continue
        for token in _tokens(cue):
            if token not in _CUE_FILLER and token not in _STOPWORDS and len(token) > 1 and token not in out:
                out.append(token)
    return out


def _cue_set(hint: dict | None, drop: frozenset[str] = frozenset()) -> list[str]:
    cues = [c for c in _cue_tokens(hint) if _base(c) not in drop]
    expanded = list(cues)
    for family in _CUE_FAMILIES:
        if any(_stem(w) in {_stem(f) for f in family} for c in cues for w in _tokens(c)):
            expanded.extend(sorted(family))
    return expanded


def _unit_set(hint: dict | None) -> frozenset[str]:
    """Paid check P1/P2: the CODE owns the unit words of each measure; a
    ``count`` part adds its one grounded noun. Model-supplied unit lists are
    ignored (never trusted)."""
    hint = hint or {}
    measure = hint.get("measure")
    out: set[str] = set(MEASURE_UNITS.get(measure, ()))
    noun = hint.get("noun")
    if measure == "count" and isinstance(noun, str):
        for token in _tokens(noun):
            out.update({token, token + "s", _stem(token)})
    # A cue word is never a unit (it must stay free evidence for its part).
    return frozenset(out - _GAP_WORDS - frozenset().union(*_CUE_FAMILIES))


def _bind(figures: list[Figure], tokens: list[str], clause_of: list[int],
          figure_parts: list[int], units: dict[int, frozenset[str]], cues: dict[int, list[str]],
          ) -> dict[int, int | None]:
    """Figure token index -> the figure part it belongs to, or None (unbound).

    The binding rule (K1), in order:
      1. the figure's unit belongs to exactly one figure part: that part;
      2. otherwise the figure part whose cue word is NEAREST to the figure in
         the same clause (a tie, or no cue in the clause: unbound);
      3. a figure with no unit and no cue, on a question with exactly one
         figure part: that part (the only place it can go)."""
    out: dict[int, int | None] = {}
    by_unit: set[int] = set()
    for fig in figures:
        owners = [p for p in figure_parts if fig.unit is not None and _is_unitish(fig.unit, units[p])]
        if len(owners) == 1:
            out[fig.index] = owners[0]
            by_unit.add(fig.index)
            continue
        if (fig.unit is not None and fig.unit in MEASURE_UNITS["percent"] and fig.unit_index is not None
                and tokens[fig.unit_index + 1:fig.unit_index + 2] == ["of"]):
            # "120 percent of target": a share of the target, so neither the
            # target nor (by a cue) any one part: unbound.
            out[fig.index] = None
            continue
        if (not owners and fig.unit is not None and all(units[p] for p in figure_parts)
                and any(_is_unitish(fig.unit, m) for m in MEASURE_UNITS.values())):
            # P4: a figure in a measure no part has ("120 percent" on two money
            # parts) belongs to none of them by a cue: unbound.
            out[fig.index] = None
            continue
        candidates = owners or figure_parts
        best: list[tuple[int, int]] = []
        for p in candidates:
            for cue in cues[p]:
                for start, _end in _phrase_positions(tokens, cue):
                    if clause_of[start] == fig.clause:
                        best.append((abs(start - fig.index), p))
        if best:
            best.sort()
            nearest = [p for d, p in best if d == best[0][0]]
            out[fig.index] = nearest[0] if len(set(nearest)) == 1 else None
            continue
        if fig.unit is None and len(figure_parts) == 1:
            out[fig.index] = figure_parts[0]
            continue
        if fig.unit is not None and len(owners) == 0 and len(figure_parts) == 1 and not units[figure_parts[0]]:
            # One figure part with no unit hints: any figure with a unit is its.
            # With unit hints, a figure in another unit ("for eight years" on a
            # ticket-size part) is not this part's: unbound.
            out[fig.index] = figure_parts[0]
            continue
        out[fig.index] = None
    # 4. A second figure that reached a part only by a cue or by the fallback,
    #    while a sibling figure part has none, is not trusted (it may be the
    #    sibling's: "target 15 per month and maine 18 kiye"): unbound.
    for p in figure_parts:
        mine = [f for f in figures if out.get(f.index) == p]
        starved = any(q != p and not any(out.get(f.index) == q for f in figures) for q in figure_parts)
        if len(mine) >= 2 and starved:
            for f in mine[1:]:
                if f.index not in by_unit:
                    out[f.index] = None
    return out


def _read_figures(tokens: list[str], clause_of: list[int], parts: Sequence[Any],
                  hints: Sequence[dict | None]) -> dict[int, str]:
    figure_parts = [i for i, p in enumerate(parts) if p.kind == "figure"]
    if not figure_parts:
        return {}
    units = {p: _unit_set(hints[p]) for p in figure_parts}
    # P3: a cue token shared by two figure parts is ignored for binding.
    seen: dict[str, int] = {}
    for p in figure_parts:
        for token in {_base(t) for t in _cue_tokens(hints[p])}:
            seen[token] = seen.get(token, 0) + 1
    shared = frozenset(t for t, n in seen.items() if n > 1)
    cues = {p: _cue_set(hints[p], shared) for p in figure_parts}
    all_units = frozenset(UNIT_LEXICON).union(*units.values())
    figures = _find_figures(tokens, clause_of, all_units)
    bound = _bind(figures, tokens, clause_of, figure_parts, units, cues)
    # Tokens consumed by a figure bound to a part (the number and its unit):
    # a sibling's unit word inside them is not evidence for this part.
    consumed: dict[int, set[int]] = {p: set() for p in figure_parts}
    for fig in figures:
        owner = bound.get(fig.index)
        if owner is None:
            continue
        consumed[owner].add(fig.index)
        if fig.unit_index is not None:
            # The whole unit phrase after the number ("20K dollars", "calls per day").
            consumed[owner].update(range(fig.unit_index, _unit_phrase_end(tokens, clause_of, fig.unit_index, all_units)))
    unbound = any(bound.get(f.index) is None for f in figures)
    # No figure at all, but the reply talks about a figure part ("I was given a
    # good target", "above target always"): which part it answers is unknown.
    topical = not figures and any(_phrase_positions(tokens, cue) for q in figure_parts for cue in cues[q])
    deflected = bool(_DEFLECT_RE.search(" ".join(tokens)) or slots._DECLINE_RE.search(" ".join(tokens)))  # noqa: SLF001
    vague = _has_vague_quantity(tokens, clause_of)
    letters: dict[int, str] = {}
    for p in figure_parts:
        if any(bound.get(f.index) == p for f in figures):
            letters[p] = GIVEN
            continue
        if unbound or not hints[p] or deflected:
            letters[p] = UNSURE
            continue
        if not figures and vague and not any(_is_unitish(t, units[p]) for t in tokens):
            # Review V1: no figure of any form anywhere, none of this part's
            # units, and an explicit vague-quantity word ("I was given good
            # target and I was performing well"): vague talk, not a figure
            # said in a form the reader does not know. Cue words do not save it.
            letters[p] = MISSING
            continue
        if topical:
            letters[p] = UNSURE
            continue
        others = set().union(*(consumed[q] for q in figure_parts if q != p)) if len(figure_parts) > 1 else set()
        free = [t for i, t in enumerate(tokens) if i not in others]
        if any(_is_unitish(t, units[p]) for t in free):
            letters[p] = UNSURE  # a unit of this part with no readable number
            continue
        free_tokens = [t if i not in others else "" for i, t in enumerate(tokens)]
        if any(_phrase_positions(free_tokens, cue) for cue in cues[p]):
            letters[p] = UNSURE  # "I crossed the target", "and I achieved it"
            continue
        letters[p] = MISSING
    return letters


# ── yes / no parts ──────────────────────────────────────────────────────

def _sentences(text: str) -> list[str]:
    return [s.strip() for s in _SENTENCE_RE.findall(text) if s.strip()]


def _yes_no_of(sentence: str) -> str | None:
    """'yes' / 'no' when the sentence OPENS with a yes / no word, else None."""
    clean = slots._normalise(sentence)  # noqa: SLF001
    if slots._NEGATE_RE.match(clean):  # noqa: SLF001
        return "no"
    if slots._AFFIRM_RE.match(clean):  # noqa: SLF001
        return "yes"
    return None


def _has_cue(sentence_tokens: list[str], cues: Sequence[str]) -> bool:
    tokens = [t for c in cues for t in _tokens(c) if t not in _CUE_FILLER and t not in _STOPWORDS]
    return any(_token_match(word, cue) for word in sentence_tokens for cue in tokens)


def _echoes_other_part(text: str, question_text: str, parts: Sequence[Any], hints: Sequence[dict | None],
                       index: int) -> bool:
    """The reply repeats a question word that belongs to no OTHER part than
    ``index`` (a place, a product named in the question: "right now I'm
    working in Koramangala"): the part may be answered, so it is not M."""
    others: set[str] = set()
    for k, part in enumerate(parts):
        if k == index:
            continue
        others.update(_base(t) for t in _tokens(part.label))
        others.update(_base(t) for c in (hints[k] or {}).get("cues", []) for t in _tokens(c))
    question = {_base(t) for t in _tokens(question_text)
                if len(t) >= 4 and t not in _STOPWORDS and t not in _FILLERS}
    mine = question - others
    return any(_base(t) in mine for t in _tokens(text))


def _read_yes_no(text: str, question_text: str, parts: Sequence[Any],
                 hints: Sequence[dict | None]) -> dict[int, tuple[str, str | None]]:
    """index -> (letter, polarity). Decides the first independent yes / no part
    from the opening; a later one only from its own cue words, and M only on
    clear absence (K1): no cue word, no second yes / no, no stance or
    "both / either / all" after the first clause."""
    yes_no = [i for i, p in enumerate(parts) if p.kind == "yes_no"]
    if not yes_no:
        return {}
    sentences = [s for s in _sentences(text) if not _FILLER_SENTENCE_RE.match(s)]
    out: dict[int, tuple[str, str | None]] = {}
    opening = _yes_no_of(sentences[0]) if sentences else None
    first_independent = next((i for i in yes_no if parts[i].when_part is None), None)
    for i in yes_no:
        cues = [c for c in (hints[i] or {}).get("cues", []) if isinstance(c, str)]
        cue_sentences = [s for s in sentences if cues and _has_cue(_tokens(s), cues)]
        gates_others = any(p.when_part == i + 1 for p in parts)
        if cue_sentences:
            sentence = cue_sentences[0]
            own = _yes_no_of(sentence)
            polarity = "no" if _NEGATION_RE.search(sentence) else "yes"
            if i == first_independent and opening is not None:
                # The opening decides; a cue sentence that opens the other way
                # ("Yeah yes. No, I'm living in HSR") leaves it unknown.
                contradicted = any(_yes_no_of(s) not in (None, opening) for s in cue_sentences)
                if gates_others:
                    # A gate also needs the cue sentence's own sense to agree
                    # ("No, I / I am already living in Bangalore only").
                    contradicted = contradicted or any(
                        ("no" if _NEGATION_RE.search(s) else "yes") != opening for s in cue_sentences)
                out[i] = (UNSURE, None) if contradicted else (GIVEN, opening)
            elif gates_others and own is None:
                # Only an incidental negation ("not in the city centre") would
                # decide which gated part applies: not by code.
                out[i] = (UNSURE, None)
            elif _STANCE_RE.search(sentence) or own or i == first_independent:
                out[i] = (GIVEN, own or polarity)
            else:
                out[i] = (UNSURE, None)
            continue
        if i == first_independent and opening is not None:
            out[i] = (GIVEN, opening)
            continue
        if i == first_independent or not cues or opening is None:
            out[i] = (UNSURE, None)
            continue
        # A later independent part with no cue word anywhere: M only on clear absence.
        after_first = " ".join(sentences[1:]) + " " + " ".join(_CLAUSE_SPLIT_RE.split(sentences[0])[1:])
        if (_YES_NO_TOKEN_RE.search(after_first) or _STANCE_RE.search(after_first)
                or _BOTH_RE.search(text) or _echoes_other_part(text, question_text, parts, hints, i)):
            out[i] = (UNSURE, None)
        else:
            out[i] = (MISSING, None)
    return out


# ── named parts ─────────────────────────────────────────────────────────

_FILLERS = frozenset("um umm uh uhh hmm hm ah oh so well like actually basically you know okay ok right yeah yes "
                     "ya yep yup no nope sir madam haan han ji achha acha".split())
_STOPWORDS = frozenset((
    "i i'm im i've ive i'd i'll me my mine myself we our us a an the and or but so to of in on at for with "
    "from by is am are was were be been being it it's its this that these those there here they them their "
    "he she his her you your what which who how when where why do did does done have has had having will "
    "would can could should may might must also just very really too more most much many some any all every "
    "each other such than then there's been get got getting make made like as if not about into over up out "
    "back after before during since until while again only one two"
).split())
_VAGUE = frozenset((
    "many lot lots various different several multiple types type kinds kind things thing stuff etc "
    "everything anything something few couple bunch range variety number numbers good great nice best "
    "well past previous current recent earlier before decent okay fine normal usual happy glad sure ready "
    "willing able open comfortable interested flexible possible available last near next"
).split())
_COMMON_VERBS = frozenset((
    "sell sold selling sale sales work worked working used use using handle handled handling deal dealt "
    "dealing manage managed managing sold sell pitch pitched pitching offer offered offering know knew "
    "think thought say said tell told been doing done take took give gave go went come came see saw want"
).split())
#: Hinglish function words (K1): never content.
_HINGLISH = frozenset((
    "maine mai main mein hum humne beche becha bechi hain hai tha thi the ka ke ki ko aur bahut kaafi kafi "
    "kai sab kuch woh wo yeh ye toh to bhi se par pe wala wale wali kiya kiye kar karta karte karti raha rahe "
    "rahi hota hote hoti aanu saare sare saari sari wagera vagaira"
).split())
#: Short tokens that are real content (abbreviations).
_ABBREVIATIONS = frozenset("dsa ml ai sql mba bba b2b b2c ui ux qa crm erp sap aws gcp bi hr pm ca cs ece "
                           "neet jee upsc gre gmat ielts mca bca bsc msc btech mtech".split())


#: Figure words and their companions are never a name ("around 2 lakh each").
_NOT_NAMES = _CARDINAL_WORDS | _QUANTITY_WORDS | _HINDI_NUMBERS | _GAP_WORDS | frozenset(
    "each average approximately ticket size price".split())


def _base(token: str) -> str:
    """Stem without a trailing e: "course" and "courses" meet, "coursera" does not."""
    return _stem(token).rstrip("e")


def _content_tokens(text: str, question_text: str, hint: dict | None) -> list[str]:
    question = {_base(t) for t in _tokens(question_text)}
    category = {_stem(t) for c in (hint or {}).get("category", []) if isinstance(c, str) for t in _tokens(c)}
    out = []
    for raw in _NAMED_TOKEN_RE.findall(text):
        token = raw.lower().strip(".'")
        if not token:
            continue
        stem = _stem(token)
        if token in _FILLERS or token in _STOPWORDS or token in _VAGUE or token in _HINGLISH \
                or token in _COMMON_VERBS or stem in category or token in _NOT_NAMES \
                or _is_unitish(token, UNIT_LEXICON) or re.fullmatch(r"[\d.]+[a-z]{0,3}", token):
            continue
        if _base(token) in question:  # the question's own words ("courses", "tech")
            continue
        short_ok = (any(ch.isdigit() for ch in token) or "+" in token or "#" in token
                    or token in _ABBREVIATIONS or (raw.isupper() and len(raw) >= 2))
        if len(token) <= 3 and not short_ok:
            continue
        out.append(token)
    return out


def _read_named(text: str, question_text: str, parts: Sequence[Any],
                hints: Sequence[dict | None]) -> dict[int, str]:
    named = [i for i, p in enumerate(parts) if p.kind == "named"]
    if not named:
        return {}
    if len(named) > 1:
        return {i: UNSURE for i in named}  # which name answers which part: not by code
    content = _content_tokens(text, question_text, hints[named[0]])
    return {named[0]: GIVEN if content else MISSING}


def _read_open(text: str, parts: Sequence[Any]) -> dict[int, str]:
    """An open part reads M only when the WHOLE reply is filler (nothing
    could answer it); anything else is ``?``."""
    open_parts = [i for i, p in enumerate(parts) if p.kind == "open"]
    if not open_parts:
        return {}
    # A bare yes / no may answer an open part phrased as a choice ("can you
    # join immediately or need some time?"), so only pure filler reads M.
    empty = bool(_FILLER_SENTENCE_RE.match(text))
    return {i: MISSING if empty else UNSURE for i in open_parts}


# ── the reader ─────────────────────────────────────────────────────────

#: Paid check P1: the unit words of each measure (English and the Hindi unit
#: words the repo reads). ``count`` adds the part's own noun; ``other`` has none.
MEASURES = ("duration", "period", "money", "percent", "count", "other")
MEASURE_UNITS: dict[str, frozenset[str]] = {
    "duration": frozenset("minute minutes min mins hour hours hr hrs second seconds ghante ghanta".split()),
    "period": frozenset("day days week weeks month months year years din mahine mahina saal sal hafte "
                        "hafta".split()),
    "money": frozenset("k thousand lakh lakhs lac lacs crore crores cr lpa ctc rupee rupees rs inr rupaye "
                       "dollar dollars usd hazaar hazar $ ₹ l".split()),
    "percent": frozenset("% percent percentage".split()),
}
#: Words inside a cue that carry no part identity (paid check P3).
_CUE_FILLER = frozenset((
    "average averaged each expected expectation expectations annual how long per the a an of their they much "
    "many what in for to that is was were do did current previous recent most this role roles reach"
).split())
#: Label shapes that name a measure, for a figure part the deriver gave no
#: measure (a qp2 row, or a qp3 row without hints).
_LABEL_MEASURES = (
    (re.compile(r"\b(?:talk\s*time|call\s+duration|hours?|minutes?)\b", re.I), "duration"),
    (re.compile(r"\b(?:notice|how\s+long|tenure|stayed|stay|years?|months?)\b", re.I), "period"),
    (re.compile(r"\b(?:ctc|salary|ticket|revenue|price|fee|package|pay|compensation|incentives?)\b", re.I), "money"),
    (re.compile(r"\b(?:percent|percentage)\b", re.I), "percent"),
)
_HOW_MANY_RE = re.compile(r"\bhow\s+many\s+([a-z]+)", re.I)


def _label_content(label: str) -> list[str]:
    out = []
    for token in _tokens(label):
        if (len(token) < 3 or token in _STOPWORDS or token in _CUE_FILLER or token in _FILLERS
                or token in ("whether", "would", "able", "they", "them", "themselves")):
            continue
        out.append(token)
    return out


def _effective_hints(parts: Sequence[Any], hints: list[dict | None]) -> list[dict | None]:
    """Paid check P5: a part the deriver gave no (usable) hints still reads
    from its label: a figure part's measure from the label's shape; a yes / no
    part's cues from the label words no sibling label has; a named part's
    category from its label words. Never invents an M by itself: a figure
    part with neither measure nor cues still has no hints."""
    labels = [_label_content(getattr(p, "label", "") or "") for p in parts]
    out: list[dict | None] = []
    for index, part in enumerate(parts):
        hint = dict(hints[index] or {})
        hint.pop("units", None)  # P2: never trusted
        if part.kind == "figure" and hint.get("measure") not in MEASURES:
            hint.pop("measure", None)
            label = getattr(part, "label", "") or ""
            many = _HOW_MANY_RE.search(label)
            if many and many.group(1).lower() not in _STOPWORDS:
                hint["measure"], hint["noun"] = "count", many.group(1).lower()
            else:
                for pattern, measure in _LABEL_MEASURES:
                    if pattern.search(label):
                        hint["measure"] = measure
                        break
        elif part.kind == "yes_no" and not hint.get("cues"):
            siblings = {_base(t) for k, other in enumerate(labels) if k != index for t in other}
            own = [t for t in labels[index] if _base(t) not in siblings]
            if own:
                hint["cues"] = own[:6]
        elif part.kind == "named" and not hint.get("category"):
            if labels[index]:
                hint["category"] = labels[index][:4]
        out.append(hint or None)
    return out


def read_parts(question_text: Any, parts: Sequence[Any], hints: Sequence[dict | None] | None,
               words: Any) -> tuple[str, ...]:
    """One letter per part (G / M / ? / N). Pure. ``hints`` is aligned with
    ``parts`` (None or a dict per part); missing hints never produce M."""
    text = _clean(words)
    question = _clean(question_text)
    hints = list(hints) if hints is not None else [None] * len(parts)
    hints = [h if isinstance(h, dict) else None for h in hints] + [None] * (len(parts) - len(hints))
    hints = _effective_hints(parts, hints)
    if not text or not parts:
        return tuple(UNSURE for _ in parts)
    triples = _clauses(text)
    tokens = [t for t, _c, _s in triples]
    clause_of = [c for _t, c, _s in triples]
    letters: dict[int, str] = {}
    letters.update(_read_figures(tokens, clause_of, parts, hints))
    yes_no = _read_yes_no(text, question, parts, hints)
    letters.update({i: letter for i, (letter, _pol) in yes_no.items()})
    letters.update(_read_named(text, question, parts, hints))
    letters.update(_read_open(text, parts))
    out = [letters.get(i, UNSURE) for i in range(len(parts))]
    # Review V2: a given gated part implies its gate ("I sold data science
    # courses" answers "have you sold tech courses" with yes).
    polarities = {k: pol for k, (_letter, pol) in yes_no.items()}
    for i, part in enumerate(parts):
        k = part.when_part
        if (k is not None and 1 <= k <= len(parts) and out[i] == GIVEN
                and out[k - 1] != GIVEN and part.when_answer in ("yes", "no")):
            out[k - 1] = GIVEN
            polarities[k - 1] = part.when_answer
    # Gating: a part that applies only after a given answer to part k.
    for i, part in enumerate(parts):
        k = part.when_part
        if k is None or not 1 <= k <= len(parts):
            continue
        gate_letter = out[k - 1]
        polarity = polarities.get(k - 1)
        if gate_letter == GIVEN and polarity is not None and polarity != part.when_answer:
            out[i] = NOT_NEEDED
        elif gate_letter == UNSURE and out[i] == MISSING:
            out[i] = UNSURE
    return tuple(out)
