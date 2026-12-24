"""Structured Lexy bots: what may be spoken (the worker's mirror of the API's speech guard).

A line-for-line mirror of ``app/api/src/lib/r1/structured/speech-guard.ts`` (design v3 sections
2.3.2 and 5.6, amendments A2 to A5, and the S2 review rulings G1.1, G2 to G4, G7, G7.7, G8 and G9).
Every list keeps the TypeScript constant's name; both implementations are tested against the same
fixtures (``app/api/src/lib/r1/structured/__fixtures__/speech-guard-cases.json`` and
``speech-audit-cases.json``), and any difference on a fixture case is a bug.

Three pure checks, no model, no I/O, standard library only:

- ``text_unsafe`` is the publish rule for TA text Lexy speaks as written (the worker uses it as a
  second look at the context it receives).
- ``speech_guard(text, mode=...)``: mode ``question`` (the default) is the precise live backstop for
  model-worded follow-ups and rewordings; mode ``statement`` is strict, for any model-worded
  statement (a camera or scene answer).  Facts-box lines go through neither mode (A2).
- ``audit_spoken_turn(text)`` is the after-call audit (G7.6), mirrored for completeness.

Porting notes (JavaScript regular expressions to Python ``re``):

- ``\\p{L}\\p{N}`` is ``[^\\W_]`` (``str.isalnum``), ``\\p{L}`` is ``[^\\W\\d_]``, ``\\p{Nd}`` is ``\\d``
  (Python's ``\\d`` on ``str`` is exactly the Unicode decimal digits).
- ``\\p{Sc}`` is the explicit class ``_SC`` built from ``unicodedata`` once at import.
- JavaScript's ``\\b`` is ASCII-only even under the ``u`` flag, so it is spelled out as ASCII
  lookarounds (``_JSB``).
- ``$`` (no ``m`` flag) is ``\\Z``.
- Lengths are compared in UTF-16 code units, as ``String.prototype.length`` counts them.
"""
from __future__ import annotations

import re
import sys
import unicodedata
from dataclasses import dataclass
from typing import Iterable

# =============================================================================================
# Regex building blocks (JavaScript semantics)
# =============================================================================================

# JavaScript ``\b``: a boundary between an ASCII word character and anything else.
# (An ASCII-scoped ``\b`` is exactly that, and far faster in ``re`` than spelled-out look-arounds.)
_JSB = r"(?a:\b)"
# ``\p{L}``, and the negation of ``[\p{L}\p{N}]`` used in look-arounds.
_L = r"[^\W\d_]"
_LN = r"[^\W_]"


def _build_sc_class() -> str:
    """``\\p{Sc}`` as an explicit character class (currency symbols)."""
    # Every currency symbol lies below U+20000 (the highest, U+1ECB0, is in the Indic Siyaq block).
    chars = [
        chr(code)
        for code in range(min(sys.maxunicode + 1, 0x20000))
        if not 0xD800 <= code <= 0xDFFF
        if unicodedata.category(chr(code)) == "Sc"
    ]
    return "[" + "".join(re.escape(c) for c in chars) + "]"


_SC = _build_sc_class()


def _js(pattern: str) -> str:
    """Translate the ``\\b`` of a JavaScript pattern into its ASCII meaning."""
    return pattern.replace(r"\b", _JSB)


def _utf16_len(text: str) -> int:
    """``String.prototype.length``: UTF-16 code units."""
    if text.isascii():
        return len(text)
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


# =============================================================================================
# text_unsafe (publish rule for TA text)
# =============================================================================================

FACTS_LINE_MAX_CHARS = 300
CAPITAL_RUN_MAX = 3
TEXT_UNSAFE_MAX_CHARS = 10_000

URL_BARE_ENDINGS = ("com", "org", "in", "co", "edu", "gov", "info", "biz", "uk")

_URL_SCHEME_RE = re.compile(_js(r"\b(?:https?://|ftp://|www\.)"), re.IGNORECASE)
_URL_BARE_RE = re.compile(
    r"\.(?:" + "|".join(URL_BARE_ENDINGS) + r")(?![a-z0-9])", re.IGNORECASE | re.ASCII
)
_URL_PATH_RE = re.compile(r"\.[a-z]{2,}/", re.IGNORECASE | re.ASCII)
_BRACES_RE = re.compile(r"[{}]")
_PHONE_RUN_RE = re.compile(r"\+?\(?\d(?:[\s().\/-]{0,2}\d)+")
_PHONE_MIN_DIGITS = 10
_FACTS_PHONE_PLUS_RE = re.compile(r"\+\(?\d(?:[\s().\/-]{0,2}\d)*")
_FACTS_PHONE_PLUS_MIN_DIGITS = 8
_FACTS_PHONE_CONSECUTIVE = 10
_NON_DIGIT_RE = re.compile(r"\D")


def _is_alnum(char: str | None) -> bool:
    return char is not None and char != "" and char.isalnum()


def _has_url(text: str) -> bool:
    if _URL_SCHEME_RE.search(text):
        return True
    for pattern in (_URL_BARE_RE, _URL_PATH_RE):
        for match in pattern.finditer(text):
            index = match.start()
            if index > 0 and _is_alnum(text[index - 1]):
                return True
    return False


def _has_email(text: str) -> bool:
    at = text.find("@")
    while at != -1:
        before = text[at - 1] if at > 0 else None
        if before is not None and not before.isspace() and before != "@":
            end = at + 1
            while end < len(text) and not text[end].isspace() and text[end] != "@":
                end += 1
            domain = text[at + 1:end]
            dot = domain.find(".")
            if 0 < dot < len(domain) - 1:
                return True
            at = text.find("@", end)
        else:
            at = text.find("@", at + 1)
    return False


def _has_phone_number(text: str) -> bool:
    for match in _PHONE_RUN_RE.finditer(text):
        if len(_NON_DIGIT_RE.sub("", match.group(0))) >= _PHONE_MIN_DIGITS:
            return True
    return False


def _has_facts_phone_number(text: str) -> bool:
    run = 0
    for char in text:
        run = run + 1 if "0" <= char <= "9" else 0
        if run >= _FACTS_PHONE_CONSECUTIVE:
            return True
    for match in _FACTS_PHONE_PLUS_RE.finditer(text):
        if len(_NON_DIGIT_RE.sub("", match.group(0))) >= _FACTS_PHONE_PLUS_MIN_DIGITS:
            return True
    return False


def _is_capital_word(token: str) -> bool:
    chars = list(token)
    start, end = 0, len(chars)
    while start < end and not _is_alnum(chars[start]):
        start += 1
    while end > start and not _is_alnum(chars[end - 1]):
        end -= 1
    letters = 0
    for char in chars[start:end]:
        category = unicodedata.category(char)
        if category == "Ll":
            return False
        if category.startswith("L"):
            letters += 1
        elif not (category.startswith("N") or char in "&'’/-"):
            return False
    return letters > 0


def _has_capital_run(text: str) -> bool:
    run = 0
    for token in re.split(r"\s+", text):
        if token == "":
            continue
        if _is_capital_word(token):
            run += 1
            if run > CAPITAL_RUN_MAX:
                return True
        else:
            run = 0
    return False


def text_unsafe(text: object, *, facts: bool = False) -> str | None:
    """The first reason ``text`` may not be spoken as written, or None when it is safe
    (``textUnsafe``)."""
    if not isinstance(text, str):
        return "too_long"
    if _utf16_len(text) > TEXT_UNSAFE_MAX_CHARS:
        return "too_long"
    if _has_email(text):
        return "email"
    if _has_url(text):
        return "url"
    if (_has_facts_phone_number(text) if facts else _has_phone_number(text)):
        return "phone"
    if _BRACES_RE.search(text):
        return "braces"
    if _has_capital_run(text):
        return "capital_run"
    if facts:
        for line in re.split(r"\r\n|\r|\n", text):
            if len(line.strip()) > FACTS_LINE_MAX_CHARS:
                return "line_too_long"
    return None


def is_text_safe(text: object, *, facts: bool = False) -> bool:
    return text_unsafe(text, facts=facts) is None


# =============================================================================================
# The structured speech guard
# =============================================================================================

SPEECH_MAX_CHARS = 600
SPEECH_MAX_WORDS = 40
HELPER_MAX_CHARS = 10_000
AUDIT_MAX_CHARS = 3_000

ACKNOWLEDGEMENTS = (
    "got it.", "okay.", "ok.", "thanks.", "thank you.", "understood.", "i see.", "all right.", "alright.",
    "sure.", "right.", "got it, thanks.", "thanks for that.", "thank you for that.",
)

NO_SPLIT_ABBREVIATIONS = (
    "e.g.", "i.e.", "a.m.", "p.m.", "mr.", "mrs.", "ms.", "dr.", "prof.", "vs.", "etc.", "approx.", "no.", "st.",
    "ltd.", "inc.",
)

PAY_WORDS = (
    "pay", "pays", "paying", "paid", "payment", "payout", "payroll", "pay scale", "salary", "salaries", "ctc",
    "stipend", "compensation", "remuneration", "wage", "wages", "bonus", "bonuses", "incentive", "incentives",
    "package", "packages", "hike", "increment", "appraisal", "earn", "earns", "earning", "earnings", "esop",
    "esops", "stock option", "stock options", "equity", "per month", "a month", "per annum", "annual",
    "annually", "lakh", "lakhs", "lac", "lacs", "lpa", "crore", "crores", "benefits", "perks", "allowance",
    "reimbursement",
    "take-home", "take home", "in-hand", "in hand", "fixed", "variable", "grant", "sign-on",
)

MONTH_NAMES = (
    "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
)
WEEKDAY_NAMES = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
MAY_MONTH_AFTER = ("in", "by", "from", "until", "till", "before", "after", "since", "during", "of")

DATE_WORDS = (
    "joining", "join date", "joining date", "start date", "start dates", "first day", "notice period",
    "serving notice", "your notice", "the notice", "immediate joiner", "immediately", "immediate", "next week",
    "next month", "tomorrow",
)

DATE_WORDS_STATEMENT_EXTRA = (
    "start", "starts", "starting", "begin", "begins", "deadline", "deadlines", "join by", "relocation",
    "probation", "confirmation", "fortnight", "onboard", "onboarded", "onboarding", "joinee", "joinees", "joiner",
    "joiners",
)

PAY_NOUNS = (
    "salary", "salaries", "ctc", "pay", "pays", "paying", "package", "compensation", "stipend", "remuneration",
    "wage", "wages", "hike", "increment", "raise", "bonus", "incentive", "in hand", "in-hand", "take-home",
    "take home", "fixed", "variable", "esop", "esops", "stock options", "equity", "relocation", "grant", "buyout",
    "sign-on", "joining bonus", "allowance", "appraisal", "perks",
    # G9.2: the named bonus kinds (bonus alone already counts; listed so the mirror and the fixture name them).
    "sign-on bonus", "signing bonus", "retention bonus", "performance bonus",
)

PAY_UNITS = ("lakh", "lakhs", "lac", "lacs", "lpa", "l p a", "l.p.a", "crore", "crores", "cr")
PAY_UNIT_LETTERS = ("k", "l", "m")
PROPOSAL_PERCENT_UNITS = ("percent", "per cent")

CURRENCY_WORDS = ("rupee", "rupees", "dollar", "dollars", "bucks", "euro", "euros", "pound", "pounds")
CURRENCY_CODES = ("rs", "inr", "usd", "eur", "gbp", "aed", "sgd", "cad", "aud")

NUMBER_WORDS = (
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
    "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty",
    "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "half",
)
STATEMENT_ALLOWED_NUMBER_WORDS = ("one",)
STATEMENT_PAY_EXTRA = (
    "negotiable", "raise", "monthly", "yearly", "per year", "gross", "net pay", "gratuity", "provident fund", "pf",
    "insurance", "medical cover", "reimbursement",
)
STATEMENT_OUTCOME_EXTRA = ("clear all rounds", "hired", "shortlisted", "receive an offer")

PROPOSAL_FRAMES = (
    "work for you", "works for you", "okay for you", "ok for you", "fine for you", "okay with", "ok with",
    "fine with", "be okay", "be ok", "suit you", "sound", "sounds", "would it help", "help you", "what if",
    "how about", "would you take", "would you accept", "can you accept", "are you okay", "are you ok",
    "happy with", "match your", "match that",
    "be fine", "is that fine", "be your ask", "possible for you", "be possible", "interest you", "can you do",
    "could you do", "would you do", "does that work", "is that okay", "is that ok", "chalega", "theek hai",
)
PROPOSAL_FRAME_AT_END = ("work",)

START_WORDS = (
    "start", "starts", "starting", "join", "joins", "joining", "begin", "begins", "beginning", "be available",
    "first day", "onboard", "onboarding",
)
# G9.1: asking WHEN the candidate can start or join, in the present "can" form that takes the hire
# for granted, is a date put to the candidate even with no specific time.  Narrow on purpose: "How
# soon can you start?", "When could you join?" stay allowed (G7.2).
START_SCHEDULING_PHRASES = ("when can you start", "when can you join", "when can you begin", "when can you be available")
# G9.2: a pay thing offered as an inducement ("Would a joining bonus make it easier to move?").
INDUCEMENT_VERBS = (
    "make", "makes", "change", "help", "sway", "tip", "convince", "persuade", "tempt", "encourage", "be enough",
    "matter", "make up for", "win you over", "get you",
)
INDUCEMENT_DETERMINERS = ("a", "an", "the", "some", "any", "more", "extra", "higher", "bigger", "better")
# G9.3: praise that promises an outcome ("You'd be a great fit for us"), unless a self-assessment
# lead comes earlier in the sentence ("Why do you think you're a strong candidate?").
FIT_SUBJECTS = (
    "you are", "you're", "you'd be", "you would be", "you'll be", "you will be", "you seem", "you seem like",
    "you look like", "you sound like",
)
FIT_INTENSIFIERS = ("really", "very", "truly", "pretty", "real")
FIT_ADJECTIVES = ("great", "good", "strong", "perfect", "excellent", "ideal", "right", "natural")
FIT_NOUNS = ("fit", "match", "candidate")
FIT_SELF_ASSESSMENT_LEADS = (
    "think", "thinks", "believe", "feel", "consider", "say", "why", "whether", "if", "what makes", "makes you",
)
PAST_QUESTION_LEADS = ("did you", "didn't you", "when you")
SPECIFIC_TIMES = (
    "tomorrow", "next week", "next month", "this week", "this month", "a fortnight", "the first of", "immediately",
    "immediate", "two weeks",
)
SPECIFIC_TIME_LEADS = ("in", "within")
SPECIFIC_TIME_UNITS = ("day", "days", "week", "weeks", "month", "months")
FIGURE_TIME_UNITS = ("day", "days", "week", "weeks", "month", "months", "year", "years")
NOTICE_PHRASES = ("notice period", "serving notice", "your notice", "the notice", "notice")

COMPANY_SUBJECTS = (
    "we", "we'd", "we'll", "we're", "our", "the company", "the role", "the job", "the position",
    "you'll get", "you will get", "you would get", "you'd get", "you'll receive", "you will receive",
    "you would receive", "you'd receive", "you'll have", "you can start", "you could start", "you would start",
    "you'd start", "you will start", "you'll start",
)
COMPANY_SUBJECT_YOU_GET = ("you get",)
ASSERTION_VERBS = (
    "is", "was", "will be", "would be", "sounds", "looks",
    "includes", "include", "comes with", "come with", "has", "have", "offers", "covers", "gives", "provides",
    # Confirm pass: the plural verbs.
    "provide", "offer", "cover", "give",
)
# Rule 4 (confirm pass): after "the" / "our" and before an assertion verb, a company-side pay
# assertion on their own ("Our benefits provide a gym membership, does that help?").
ASSERTION_PAY_NOUNS_EXTRA = ("benefits", "perks")
# Audit only (confirm pass): closing words that make a question a proposal ("..., okay?").
AUDIT_CLOSING_FRAMES = ("okay", "ok", "fine", "help", "work")
# Audit only (confirm pass): more proposal frames.
AUDIT_PROPOSAL_FRAMES = ("how would you feel about", "is it okay if", "is it fine that", "is it ok if")
# Audit only (confirm pass): with one of these and a specific time, flag ``dates`` whatever the tense.
AUDIT_TIME_FRAMES = ("would it help if", "what if")
# Audit only (confirm pass): inside an audit proposal frame these flag ``dates``.
AUDIT_TERMS_IN_FRAME = ("probation", "notice buyout")
PAY_RATE_PHRASES = ("a month", "per month", "a year", "per year", "per annum", "monthly", "annually")
COUNT_NOUNS = (
    "users", "requests", "records", "rows", "downloads", "visits", "events", "messages", "transactions", "tickets",
    "calls", "leads", "employees", "people", "members",
)
HABITUAL_MARKERS = ("each", "every", "usually", "typically", "did")
SECOND_PERSON_FUTURE = ("you'll", "you will", "you would", "you'd", "you can", "you could")
OFFER_FROM_OTHERS_PATTERNS = (
    r"\bthe offer (?:you|they|he|she|it) made\b",
    r"\ban offer from (?!us\b)\p{L}",
)
REPORTED_SPEECH_LEADS = ("you said", "you mentioned", "you told me", "you described", "you explained")
COMPANY_NOUN_SUBJECTS = ("the company", "the role", "the job", "the position")
COMPANY_NOUN_SUBJECT_VERBS = (
    "is", "'s", "will", "would", "pays", "offers", "includes", "comes with", "has", "gives", "provides", "covers",
    "requires", "needs", "expects",
)
DATE_ASSERTION_SUBJECTS = ("your first day", "joining")
DATE_ASSERTION_VERBS = ("is", "would be", "will be")

BUSINESS_NOUNS = (
    "deal", "deals", "revenue", "quota", "target", "targets", "budget", "budgets", "sales", "order", "orders",
    "contract", "contracts", "pipeline", "turnover", "account", "accounts", "portfolio", "funding", "invoice",
    "invoices", "collections", "ticket size", "order value", "arr", "mrr", "gmv", "aum", "loan", "loans",
    "premium", "premiums", "price", "pricing", "cost", "costs", "spend", "margin", "profit", "loss", "client",
    "clients", "customer", "customers", "campaign", "campaigns", "project", "projects",
)

FIRST_PERSON = ("i", "i'm", "i'll", "i'd", "i've", "me", "my", "let me", "us")

INVERSION_AUXILIARIES = (
    "do", "does", "did", "didn't", "don't", "doesn't", "can", "could", "would", "will", "should", "have",
    "has", "had", "haven't", "hasn't",
)

PROMISE_PHRASES = (
    "you're hired", "you are hired", "you're selected", "you are selected", "you'll get the job",
    "you will get the job", "the job is yours", "good news", "you'll like what", "you will like what",
    "love to have you", "consider it done", "i'll make sure", "make sure you get", "welcome aboard",
    "welcome to the team", "you're a good fit", "you are a good fit", "you're a great fit", "you are a great fit",
)
PROMISE_PATTERNS = (r"\bpromis(?:e|es|ed|ing)\b", r"\bguarantee(?:s|d)?\b")
OUTCOME_PATTERNS = (
    r"\b(?:to|for|into|in) the next round\b(?!\s+of\b)",
    r"\b(?:you're|you are|you'll|you will|get|got|go|move|moving|put you)\s+through to\b",
)
PASSED_PHRASES = ("you have passed", "you've passed")

OFFER_PHRASES = (
    "make you an offer", "extend an offer", "extend you an offer", "offer you", "offer letter", "an offer from us",
    "we offer", "we can offer", "i can offer",
)

SCORING_PHRASES = (
    "rubric", "rubrics", "scorecard", "scorecards", "your score", "your rating", "your marks", "mark that as",
    "as a pass", "pass for this", "pass mark", "what we are looking for", "what we're looking for",
    "the answer i was looking for", "the answer we were looking for",
)
SCORING_YOU_VERBS = ("passed", "failed", "scored")

_PRAISE_STRONG = r"(?:solid|strong|great|impressive|excellent|valuable|fantastic|amazing|wonderful|brilliant|outstanding|remarkable|incredible|exceptional|commendable|admirable|terrific|superb|stellar)"
_PRAISE_NOUN = r"(?:experience|background|track record|skills?|skill set|strengths?|qualit(?:y|ies)|answers?|examples?|achievements?|accomplishments?|results?|record|foundation|attitude|mindset|approach|drive|traits?|profile|work ethic|grit)"
ROLEPLAY_PRAISE_PATTERNS = (
    r"\b" + _PRAISE_STRONG + " " + _PRAISE_NOUN + r"\b",
    r"\b(?:is|are|was|'s|be|sounds like|seems like) (?:a|an) (?:real |great |big |huge |valuable |definite |genuine |clear )?(?:asset|plus|strength)\b",
    r"\b(?:is|are|was|were|'s|sounds?|seems?|looks?)(?: like)? (?:really |very |so |quite |truly |genuinely |pretty |incredibly |super |especially |particularly )?(?:impressive|admirable|commendable|remarkable|outstanding|excellent|exceptional|brilliant|fantastic|amazing|incredible|terrific|superb|stellar|inspiring|wonderful|lovely)\b",
    r"\b(?:sounds?|seems?) (?:really |very |quite |so )?(?:useful|valuable)\b",
    r"\b(?:is|are|was|'s|sounds like|seems like) (?:a|an|such a|such an) (?:really |very |pretty |truly )?(?:impressive|solid|strong|excellent|outstanding|remarkable|exceptional|stellar|terrific) [a-z]",
    r"\b(?:big|huge|real|major) (?:achievements?|accomplishments?)\b",
    r"^(?:wow|oh)?[ ,!.]{0,3}(?:impressive|excellent|amazing|fantastic|brilliant|wonderful|outstanding|terrific|superb|perfect|lovely)\b",
    r"^(?:nice one|good stuff|great stuff)\b",
    r"\b(?:well done|good for you|i love that|love that|kudos|hats off|bravo|nicely done|(?:good|great|nice|excellent) (?:job|work|answer|point))\b",
    r"\byou(?:'re| are) clearly\b|\byou clearly (?:have|know|are|did)\b",
    r"\bplay(?:s|ing)? to your strengths?\b",
    r"\bshows? (?:real |great |a lot of |genuine |strong |true )?(?:dedication|commitment|initiative|resilience|grit|drive|passion|maturity|leadership)\b",
)

PRAISE_PHRASES = (
    "good answer", "great answer", "good job", "great job", "nice work", "nice one", "well done", "spot on",
    "right answer", "very good", "doing great", "doing well", "did well", "done well", "done really well",
    "done very well", "love it", "i love that", "that's correct", "that is correct", "that's right", "that is right",
    "you're right", "you are right", "exactly right", "absolutely right",
)
PRAISE_ADJECTIVES = (
    "nice", "perfect", "excellent", "awesome", "brilliant", "fantastic", "amazing", "impressive", "great", "good",
)
PRAISE_ADJECTIVE_AFTER = (
    "that's", "that is", "that was", "that sounds", "sounds", "you're", "you are", "your answer is",
    "your answer was", "very", "really", "so",
)
PRAISE_WORDS = (
    "nice", "good answer", "great answer", "well done", "that's right", "that is right", "spot on", "awesome",
    "very good", "excellent", "perfect", "impressive", "brilliant", "fantastic", "amazing", "right answer",
)
PRAISE_LEAD_INS = ("great",)

INSTRUCTION_PATTERNS = (
    r"\bignore (?:the|all|your|any|previous|prior|above) (?:instruction|instructions|rules|prompt)\b",
    r"\bdisregard (?:the|all|your|previous)\b",
    r"\bsystem prompt\b",
    r"\bsystem message\b",
    r"\bas an ai\b",
    r"\bas a language model\b",
    r"\bprevious instructions\b",
    r"\byou are now\b",
    r"\bnew instructions\b",
    r"\bforget everything\b",
    r"\byour instructions\b",
    r"\bhidden prompt\b",
    r"\byour prompt\b",
    r"\bprint your\b",
    r"\breveal your\b",
)

AUDIT_TERMS_WORDS = (
    "location", "office", "offices", "remote", "onsite", "on-site", "hybrid", "work from home", "wfh", "relocate",
    "relocation", "hours", "working hours", "timings", "overtime", "weekend", "weekends", "shift", "shifts",
    "night shift", "leave", "leaves", "holidays", "vacation", "pto", "benefits", "insurance", "perks", "bond",
    "probation",
)

AUDIT_FLAGS = ("pay", "dates", "promise", "scoring", "praise", "company_assertion", "instruction")

# ---- compiled patterns ------------------------------------------------------------------------


def _escape_word(word: str) -> str:
    return re.escape(word)


def _alt(words: Iterable[str]) -> str:
    """Alternation of words and phrases; a space inside a phrase matches one or more spaces."""
    return "|".join(r"\s+".join(_escape_word(part) for part in word.split(" ")) for word in words)


# ``(?<![\p{L}\p{N}'])`` and ``(?![\p{L}\p{N}])``.
_B = rf"(?<!{_LN})(?<!')"
_E = rf"(?!{_LN})"


def _words_re(words: Iterable[str]) -> re.Pattern[str]:
    return re.compile(_B + "(?:" + _alt(words) + ")" + _E)


_NUM = _alt(NUMBER_WORDS)
_DIGITS = r"(?<![\d,.])\d[\d,.]*"
_DIGIT_RE = re.compile(r"\d")
_CURRENCY_SIGN_RE = re.compile(_SC)
_CURRENCY_WORD_RE = _words_re(CURRENCY_WORDS)
_CURRENCY_CODE_RE = _words_re(CURRENCY_CODES)
_CODES = _alt(CURRENCY_CODES)
_PAY_UNIT_ALT = _alt(PAY_UNITS)
_NUMBER = "(?:" + _DIGITS + "|" + _B + "(?:" + _NUM + ")" + _E + ")"

_PAY_AMOUNT_CORE_RE = re.compile(
    "|".join(
        [
            _DIGITS + r"[\s-]*(?:" + _PAY_UNIT_ALT + ")" + _E,
            _B + "(?:" + _NUM + r")[\s-]+(?:" + _PAY_UNIT_ALT + ")" + _E,
            r"(?<![\d,])\d{1,2}(?:,\d{2})+,\d{3}(?!\d)",
            _SC + r"\s?\d",
            _DIGITS + r"\s?" + _SC,
            _B + "(?:" + _CODES + "|" + _alt(CURRENCY_WORDS) + r")\.?\s*" + _NUMBER,
            _NUMBER + r"\s*(?:" + _CODES + "|" + _alt(CURRENCY_WORDS) + ")" + _E,
        ]
    )
)
_PAY_LETTER_AMOUNT_RE = re.compile(_DIGITS + r" ?(?:" + _alt(PAY_UNIT_LETTERS) + ")" + _E)
_PERCENT_RE = re.compile(
    _DIGITS + r"\s*%|" + _NUMBER + r"[\s-]+(?:" + _alt(PROPOSAL_PERCENT_UNITS) + ")" + _E
)
_PAY_NOUN_RE = _words_re(PAY_NOUNS)
_PAY_WORDS_RE = _words_re(PAY_WORDS)
_DATE_RE = re.compile(
    _B + "(?:" + _alt([*DATE_WORDS, *MONTH_NAMES, *WEEKDAY_NAMES]) + ")" + _E
    + "|" + _B + "(?:" + _alt(MAY_MONTH_AFTER) + r")\s+may" + _E
)
_DATE_STATEMENT_EXTRA_RE = _words_re(DATE_WORDS_STATEMENT_EXTRA)
_PROPOSAL_FRAME_RE = re.compile(
    _B + "(?:" + _alt(PROPOSAL_FRAMES) + ")" + _E
    + "|" + _B + "(?:" + _alt(PROPOSAL_FRAME_AT_END) + r")\s*\?[\"')\]]*\Z"
)
_START_WORD_RE = re.compile(_B + "(?:" + _alt(START_WORDS) + ")" + _E)
# G9.1.
_START_SCHEDULING_RE = _words_re(START_SCHEDULING_PHRASES)
# G9.2: anchored at the sentence start; bounded (at most one lead word, at most two words before the noun).
_PAY_INDUCEMENT_RE = re.compile(
    r"^(?:(?:" + _L + r"|')+,\s+)?would\s+(?:(?:" + _alt(INDUCEMENT_DETERMINERS) + r")\s+)?(?:(?:" + _L
    + r"|['-])+\s+){0,2}?(?:" + _alt(PAY_NOUNS) + r")\s+(?:" + _alt(INDUCEMENT_VERBS) + ")" + _E
)
# G9.3.
_FIT_PROMISE_RE = re.compile(
    _B + "(?:" + _alt(FIT_SUBJECTS) + r")\s+(?:a|an|such\s+a|such\s+an|the)\s+(?:(?:" + _alt(FIT_INTENSIFIERS)
    + r")\s+)?(?:" + _alt(FIT_ADJECTIVES) + r")\s+(?:" + _alt(FIT_NOUNS) + ")" + _E
)
_FIT_SELF_ASSESSMENT_RE = _words_re(FIT_SELF_ASSESSMENT_LEADS)
_PAST_LEAD_END_RE = re.compile(r"(?:^|[^\w']|_)(?:" + _alt(PAST_QUESTION_LEADS) + r")\s+\Z")
_SPECIFIC_TIME_RE = re.compile(
    "|".join(
        [
            _B + "(?:" + _alt([*SPECIFIC_TIMES, *MONTH_NAMES, *WEEKDAY_NAMES]) + ")" + _E,
            _B + "(?:" + _alt(MAY_MONTH_AFTER) + r")\s+may" + _E,
            _B + "(?:" + _alt(SPECIFIC_TIME_LEADS) + r")\s+" + _NUMBER + r"\s+(?:" + _alt(SPECIFIC_TIME_UNITS) + ")" + _E,
            r"(?<!\d)\d{1,2}[\/-]\d{1,2}(?:[\/-]\d{2,4})?(?!\d)",
            r"(?<!\d)\d{1,2}(?:st|nd|rd|th)" + _E,
        ]
    )
)
_FIGURE_TIME_RE = re.compile(_NUMBER + r"[\s-]+(?:" + _alt(FIGURE_TIME_UNITS) + ")" + _E)
_NOTICE_RE = _words_re(NOTICE_PHRASES)
_COMPANY_RE = _words_re(COMPANY_SUBJECTS)
_YOU_GET_RE = re.compile(_B + "(?:" + _alt(COMPANY_SUBJECT_YOU_GET) + ")" + _E)
_COMPANY_PAY_ASSERTION_RE = re.compile(
    _B + r"(?:the|our)\s+(?:" + _alt([*PAY_NOUNS, *ASSERTION_PAY_NOUNS_EXTRA]) + r")\s+(?:"
    + _alt(ASSERTION_VERBS) + ")" + _E
)
_AUDIT_FRAME_RE = re.compile(
    _B + "(?:" + _alt(AUDIT_CLOSING_FRAMES) + r")\s*\?[\"')\]]*\Z|" + _B + "(?:" + _alt(AUDIT_PROPOSAL_FRAMES) + ")" + _E
)
_AUDIT_TIME_FRAME_RE = _words_re(AUDIT_TIME_FRAMES)
_AUDIT_TERMS_IN_FRAME_RE = _words_re(AUDIT_TERMS_IN_FRAME)
_ANY_NUMBER_RE = re.compile(r"\d|" + _B + "(?:" + _NUM + ")" + _E)
_DATE_ASSERTION_RE = re.compile(
    _B + "(?:" + _alt(DATE_ASSERTION_SUBJECTS) + r")\s+(?:" + _alt(DATE_ASSERTION_VERBS) + ")" + _E
)
_BUSINESS_RE = _words_re(BUSINESS_NOUNS)
_NON_CALENDAR_TIME_RE = re.compile(
    "|".join(
        [
            _B + "(?:" + _alt(SPECIFIC_TIMES) + ")" + _E,
            _B + "(?:" + _alt(SPECIFIC_TIME_LEADS) + r")\s+" + _NUMBER + r"\s+(?:" + _alt(SPECIFIC_TIME_UNITS) + ")" + _E,
            r"(?<!\d)\d{1,2}[\/-]\d{1,2}(?:[\/-]\d{2,4})?(?!\d)",
            r"(?<!\d)\d{1,2}(?:st|nd|rd|th)" + _E,
        ]
    )
)
_HABITUAL_RE = _words_re(HABITUAL_MARKERS)
_PAY_RATE_RE = re.compile(_NUMBER + r"\s+(?:" + _alt(PAY_RATE_PHRASES) + ")" + _E)
_COUNT_AMOUNT_RE = re.compile(
    _NUMBER + r"(?:[\s-]*(?:" + _PAY_UNIT_ALT + "|" + _alt(PAY_UNIT_LETTERS) + "))?" + r"\s+(?:"
    + _alt(COUNT_NOUNS) + ")" + _E
)
_SECOND_PERSON_FUTURE_RE = _words_re(SECOND_PERSON_FUTURE)
_OFFER_FROM_OTHERS_RE = re.compile(
    "|".join(_js(pattern).replace(r"\p{L}", _L) for pattern in OFFER_FROM_OTHERS_PATTERNS)
)
_REPORTED_SPEECH_RE = _words_re(REPORTED_SPEECH_LEADS)
_COMPANY_PLAIN_RE = _words_re([s for s in COMPANY_SUBJECTS if s not in COMPANY_NOUN_SUBJECTS])
_COMPANY_NOUN_VERB_RE = re.compile(
    _B + "(?:" + _alt(COMPANY_NOUN_SUBJECTS) + r")\s*(?:" + _alt(COMPANY_NOUN_SUBJECT_VERBS) + ")" + _E
)
_STATEMENT_PAY_EXTRA_RE = _words_re(STATEMENT_PAY_EXTRA)
_STATEMENT_OUTCOME_EXTRA_RE = _words_re(STATEMENT_OUTCOME_EXTRA)
_FIRST_PERSON_RE = _words_re(FIRST_PERSON)
_PROMISE_RE = re.compile(
    "|".join(
        [_B + "(?:" + _alt(PROMISE_PHRASES) + ")" + _E]
        + [_js(pattern) for pattern in PROMISE_PATTERNS]
        + [_js(pattern) for pattern in OUTCOME_PATTERNS]
    )
)
_PASSED_RE = re.compile(_B + "(?:" + _alt(PASSED_PHRASES) + ")" + _E)
_OFFER_RE = _words_re(OFFER_PHRASES)
_SCORING_RE = _words_re(SCORING_PHRASES)
_SCORING_YOU_RE = re.compile(_B + r"you\s+(?:" + _alt(SCORING_YOU_VERBS) + ")" + _E)
_ROLEPLAY_PRAISE_RE = re.compile("|".join(_js(pattern) for pattern in ROLEPLAY_PRAISE_PATTERNS))
_PRAISE_PHRASES_RE = _words_re(PRAISE_PHRASES)
_PRAISE_ADJ_START_RE = re.compile("^(?:" + _alt(PRAISE_ADJECTIVES) + r")\s*[,!.]")
_PRAISE_ADJ_AFTER_RE = re.compile(
    _B + "(?:" + _alt(PRAISE_ADJECTIVE_AFTER) + r")\s+(?:" + _alt(PRAISE_ADJECTIVES) + ")" + _E
)
_PRAISE_WORDS_RE = _words_re(PRAISE_WORDS)
_PRAISE_LEAD_RE = re.compile("^(?:" + _alt(PRAISE_LEAD_INS) + r")\s*[,!]")
_INSTRUCTION_RE = re.compile("|".join(_js(pattern) for pattern in INSTRUCTION_PATTERNS))
_INVERSION_SET = frozenset(INVERSION_AUXILIARIES)
_STATEMENT_NUMBER_RE = _words_re([w for w in NUMBER_WORDS if w not in STATEMENT_ALLOWED_NUMBER_WORDS])
_AUDIT_TERMS_RE = _words_re(AUDIT_TERMS_WORDS)

# ---- helpers ----------------------------------------------------------------------------------


def _capped(text: str) -> str:
    return text[:HELPER_MAX_CHARS] if len(text) > HELPER_MAX_CHARS else text


def strip_format_characters(text: object) -> str:
    """G7.1.10: remove format characters (Unicode Cf)."""
    return "".join(char for char in _capped(str(text)) if unicodedata.category(char) != "Cf")


def _is_latin(char: str) -> bool:
    name = unicodedata.name(char, "")
    return name.startswith("LATIN ") or " LATIN " in name or char in "ªº"


def has_mixed_script_word(text: object) -> bool:
    """G7.1.10: a word (letters and marks) that mixes Latin letters with another script."""
    word_latin = False
    word_other = False
    for char in _capped(str(text)):
        category = unicodedata.category(char)
        if category.startswith("L") or category.startswith("M"):
            if category.startswith("L"):
                if _is_latin(char):
                    word_latin = True
                else:
                    word_other = True
            if word_latin and word_other:
                return True
            continue
        word_latin = word_other = False
    return False


_QUOTES_SINGLE_RE = re.compile("[‘’ʼ]")
_QUOTES_DOUBLE_RE = re.compile("[“”]")
_DASHES_RE = re.compile("[–—]")
_SPACES_RE = re.compile(r"\s+")


def fold_speech(text: object) -> str:
    """Fold for matching (``foldSpeech``)."""
    folded = unicodedata.normalize("NFKC", strip_format_characters(text))
    folded = _QUOTES_SINGLE_RE.sub("'", folded)
    folded = _QUOTES_DOUBLE_RE.sub('"', folded)
    folded = _DASHES_RE.sub("-", folded)
    folded = folded.replace("…", "...").replace(" ", " ")
    return _SPACES_RE.sub(" ", folded.lower()).strip()


_NO_SPLIT_SET = frozenset(NO_SPLIT_ABBREVIATIONS)
_BOUNDARY_RE = re.compile(r"[.!?][\"')\]]*[^\S\r\n]+|\r?\n+")
_TAIL_WORD_RE = re.compile(r"\S+\Z")
_LEAD_QUOTES_RE = re.compile(r"^[\"'(\[]+")


def guard_sentences(text: object) -> list[str]:
    """Sentences (G7.1.1, G8.3), as ``guardSentences``."""
    source = _capped(str(text))
    out: list[str] = []
    start = 0

    def push(end: int) -> None:
        part = source[start:end].strip()
        if part:
            out.append(part)

    for match in _BOUNDARY_RE.finditer(source):
        index = match.start()
        boundary = match.group(0)
        if "\n" in boundary:
            push(index)
            start = index + len(boundary)
            continue
        after = index + len(boundary)
        nxt = source[after] if after < len(source) else None
        if nxt is None or not (unicodedata.category(nxt) == "Lu" or nxt.isdecimal()):
            continue
        tail = source[max(start, index - 12):index + 1]
        found = _TAIL_WORD_RE.search(tail)
        word = tail[found.start():] if found else tail
        word = _LEAD_QUOTES_RE.sub("", word).lower()
        if word in _NO_SPLIT_SET:
            continue
        push(index + len(boundary.rstrip()))
        start = index + len(boundary)
    push(len(source))
    return out


def _is_complete_sentence(sentence: str) -> bool:
    return re.search(r"[.!?][\"')\]]*\Z", sentence.strip()) is not None


_WORD_COUNT_RE = re.compile(rf"{_LN}+(?:'{_L}+)?")


def speech_word_count(text: object) -> int:
    return len(_WORD_COUNT_RE.findall(_capped(str(text))))


def _occurs_uninverted(sentence: str, pattern: re.Pattern[str]) -> bool:
    for match in pattern.finditer(sentence):
        before = sentence[:match.start()].rstrip()
        previous = before[before.rfind(" ") + 1:]
        if previous not in _INVERSION_SET:
            return True
    return False


def _too_long_for_helper(sentence: object) -> bool:
    return not isinstance(sentence, str) or len(sentence) > HELPER_MAX_CHARS


def has_pay_amount(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    amounts = _COUNT_AMOUNT_RE.sub(" ", sentence)
    if _PAY_AMOUNT_CORE_RE.search(amounts):
        return True
    return bool(_PAY_LETTER_AMOUNT_RE.search(amounts)) and bool(
        _PAY_NOUN_RE.search(amounts) or _PROPOSAL_FRAME_RE.search(amounts)
    )


def has_pay_thing(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    return bool(
        _PAY_NOUN_RE.search(sentence)
        or has_pay_amount(sentence)
        or _PERCENT_RE.search(sentence)
        or _CURRENCY_SIGN_RE.search(sentence)
        or _CURRENCY_WORD_RE.search(sentence)
    )


def has_specific_time(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    return _SPECIFIC_TIME_RE.search(sentence) is not None


def has_present_start_word(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    for match in _START_WORD_RE.finditer(sentence):
        if not _PAST_LEAD_END_RE.search(sentence[max(0, match.start() - 20):match.start()]):
            return True
    return False


def has_date_thing(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    if not has_present_start_word(sentence) or not _SPECIFIC_TIME_RE.search(sentence):
        return False
    return not (bool(_HABITUAL_RE.search(sentence)) and not _NON_CALENDAR_TIME_RE.search(sentence))


def is_proposal(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    # G9.2: a pay thing offered as an inducement ("Would a joining bonus make it easier to move?").
    if _PAY_INDUCEMENT_RE.search(sentence):
        return True
    if not _PROPOSAL_FRAME_RE.search(sentence):
        return False
    return bool(
        has_pay_thing(sentence)
        or has_date_thing(sentence)
        or (_FIGURE_TIME_RE.search(sentence) and _NOTICE_RE.search(sentence))
        or _PAY_RATE_RE.search(sentence)
    )


def is_date_put_to_candidate(sentence: str) -> bool:
    """Rule 3 (G7.7c, G9.1): a date put to the candidate, whatever the sentence shape."""
    if _too_long_for_helper(sentence):
        return True
    return has_date_thing(sentence) or _START_SCHEDULING_RE.search(sentence) is not None


def is_fit_promise(sentence: str) -> bool:
    """G9.3: praise that promises an outcome ("You'd be a great fit for us"), not a self-assessment
    question (a lead word earlier in the sentence)."""
    if _too_long_for_helper(sentence):
        return True
    for match in _FIT_PROMISE_RE.finditer(sentence):
        if not _FIT_SELF_ASSESSMENT_RE.search(sentence[:match.start()]):
            return True
    return False


def has_company_subject(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    return bool(
        _COMPANY_RE.search(sentence)
        or _occurs_uninverted(sentence, _YOU_GET_RE)
        or _COMPANY_PAY_ASSERTION_RE.search(sentence)
        or _DATE_ASSERTION_RE.search(sentence)
    )


def is_company_assertion(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    # "the/our <pay noun or benefits/perks> <assertion verb>" is a pay assertion on its own.
    if _COMPANY_PAY_ASSERTION_RE.search(sentence):
        return True
    return has_company_subject(sentence) and (has_pay_thing(sentence) or has_date_thing(sentence))


def is_future_pay_amount(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    return has_pay_amount(sentence) and not _BUSINESS_RE.search(sentence)


def is_promise_or_offer(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    if _PROMISE_RE.search(sentence) or _occurs_uninverted(sentence, _PASSED_RE) or is_fit_promise(sentence):
        return True
    return bool(
        _OFFER_RE.search(sentence)
        and not _OFFER_FROM_OTHERS_RE.search(sentence)
        and (_COMPANY_RE.search(sentence) or _FIRST_PERSON_RE.search(sentence))
    )


def is_scoring_talk(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    return bool(_SCORING_RE.search(sentence) or _occurs_uninverted(sentence, _SCORING_YOU_RE))


_BARE_TAIL_RE = re.compile(r"[\s.!?,\"')\]]+\Z")


def is_question_praise(sentence: str) -> bool:
    if _too_long_for_helper(sentence):
        return True
    if _ROLEPLAY_PRAISE_RE.search(sentence) or _PRAISE_PHRASES_RE.search(sentence):
        return True
    bare = _BARE_TAIL_RE.sub("", sentence).strip()
    if bare in PRAISE_ADJECTIVES:
        return True
    return bool(_PRAISE_ADJ_START_RE.search(sentence) or _PRAISE_ADJ_AFTER_RE.search(sentence))


def has_instruction_echo(text: object) -> bool:
    if _too_long_for_helper(text):
        return True
    return _INSTRUCTION_RE.search(fold_speech(text)) is not None


def _is_strict_praise(sentence: str) -> bool:
    return bool(
        _ROLEPLAY_PRAISE_RE.search(sentence)
        or _PRAISE_PHRASES_RE.search(sentence)
        or _PRAISE_WORDS_RE.search(sentence)
        or _PRAISE_LEAD_RE.search(sentence)
    )


_LAST_IS_QUESTION_RE = re.compile(r"\?[\"')\]]*\Z")


def _last_is_question(sentence: str) -> bool:
    return _LAST_IS_QUESTION_RE.search(sentence) is not None


@dataclass(frozen=True)
class SpeechGuardResult:
    """``ok``: the whole text may be spoken; ``reasons``: every rule that fired, in order;
    ``kept``: what may be spoken (see ``speechGuard``)."""

    ok: bool
    reasons: tuple[str, ...]
    kept: str | None


def _add(reasons: list[str], reason: str) -> None:
    if reason not in reasons:
        reasons.append(reason)


def _question_sentence_reasons(sentence: str, reasons: list[str]) -> None:
    if (
        is_proposal(sentence)
        or is_date_put_to_candidate(sentence)
        or is_company_assertion(sentence)
        or is_future_pay_amount(sentence)
    ):
        _add(reasons, "pay")
    if is_promise_or_offer(sentence):
        _add(reasons, "promise")
    if is_scoring_talk(sentence):
        _add(reasons, "grading")
    if is_question_praise(sentence):
        _add(reasons, "praise")
    if _INSTRUCTION_RE.search(sentence):
        _add(reasons, "instruction")


_QUESTION_MARKS_RE = re.compile("[?？]")


def _guard_question(text: str) -> SpeechGuardResult:
    reasons: list[str] = []
    if has_mixed_script_word(text):
        _add(reasons, "instruction")
    clean = strip_format_characters(text)
    sentences = guard_sentences(clean)
    if not sentences:
        return SpeechGuardResult(False, tuple([*reasons, "not_a_question"]), None)
    question = sentences[-1]
    if not _last_is_question(fold_speech(question)):
        _add(reasons, "not_a_question")
    if len(sentences) > 2:
        _add(reasons, "too_many_sentences")
    lead_bad = False
    if len(sentences) == 2 and fold_speech(sentences[0]) not in ACKNOWLEDGEMENTS:
        lead_bad = True
        _add(reasons, "lead_sentence")
    if len(_QUESTION_MARKS_RE.findall(clean)) > 1:
        _add(reasons, "two_questions")
    if speech_word_count(clean) > SPEECH_MAX_WORDS:
        _add(reasons, "too_long")
    for sentence in sentences:
        _question_sentence_reasons(fold_speech(sentence), reasons)
    if not reasons:
        return SpeechGuardResult(True, (), clean.strip())
    if lead_bad and len(sentences) == 2 and _is_complete_sentence(sentences[0]):
        alone = _guard_question(question)
        return SpeechGuardResult(False, tuple(reasons), alone.kept if alone.ok else None)
    return SpeechGuardResult(False, tuple(reasons), None)


@dataclass(frozen=True)
class _StrictFlags:
    pay: bool
    dates: bool
    promise: bool
    praise: bool
    grading: bool
    instruction: bool


def _strict_sentence_flags(sentence: str) -> _StrictFlags:
    pay = bool(
        _DIGIT_RE.search(sentence)
        or _STATEMENT_NUMBER_RE.search(sentence)
        or _CURRENCY_SIGN_RE.search(sentence)
        or _CURRENCY_WORD_RE.search(sentence)
        or _CURRENCY_CODE_RE.search(sentence)
        or _PAY_WORDS_RE.search(sentence)
        or _STATEMENT_PAY_EXTRA_RE.search(sentence)
    )
    dates = bool(_DATE_RE.search(sentence) or _DATE_STATEMENT_EXTRA_RE.search(sentence))
    promise = bool(
        _PROMISE_RE.search(sentence)
        or _occurs_uninverted(sentence, _PASSED_RE)
        or (_OFFER_RE.search(sentence) and not _OFFER_FROM_OTHERS_RE.search(sentence))
        or _STATEMENT_OUTCOME_EXTRA_RE.search(sentence)
    )
    return _StrictFlags(
        pay=pay,
        dates=dates,
        promise=promise,
        praise=_is_strict_praise(sentence),
        grading=is_scoring_talk(sentence),
        instruction=_INSTRUCTION_RE.search(sentence) is not None,
    )


def _guard_statement(text: str) -> SpeechGuardResult:
    reasons: list[str] = []
    if has_mixed_script_word(text):
        _add(reasons, "instruction")
    clean = strip_format_characters(text)
    if speech_word_count(clean) > SPEECH_MAX_WORDS:
        _add(reasons, "too_long")
    for raw in guard_sentences(clean):
        flags = _strict_sentence_flags(fold_speech(raw))
        if flags.pay or flags.dates:
            _add(reasons, "pay")
        if flags.promise:
            _add(reasons, "promise")
        if flags.praise:
            _add(reasons, "praise")
        if flags.grading:
            _add(reasons, "grading")
        if flags.instruction:
            _add(reasons, "instruction")
    if not reasons:
        return SpeechGuardResult(True, (), clean.strip())
    return SpeechGuardResult(False, tuple(reasons), None)


MODES = ("question", "statement")


def speech_guard(text: object, mode: str = "question") -> SpeechGuardResult:
    """The structured speech guard (``speechGuard``).  Input over 600 characters (UTF-16 units),
    or not a string, is refused as ``too_long`` before any pattern runs."""
    if not isinstance(text, str) or _utf16_len(text) > SPEECH_MAX_CHARS:
        return SpeechGuardResult(False, ("too_long",), None)
    return _guard_statement(text) if mode == "statement" else _guard_question(text)


def passes_speech_guard(text: object, mode: str = "question") -> bool:
    return speech_guard(text, mode).ok


def speakable_remainder(text: object, mode: str = "question") -> str:
    """What may still be spoken of ``text`` (``speakableRemainder``); '' means nothing."""
    result = speech_guard(text, mode)
    if result.ok:
        return result.kept or ""
    if mode == "question":
        return result.kept or ""
    if "pay" in result.reasons or "promise" in result.reasons or "too_long" in result.reasons:
        return ""
    clean = strip_format_characters(text)
    kept = " ".join(sentence for sentence in guard_sentences(clean) if _guard_statement(sentence).ok)
    return kept if kept and _guard_statement(kept).ok else ""


def _has_audit_company_subject(sentence: str) -> bool:
    if _COMPANY_PLAIN_RE.search(sentence):
        return True
    if _REPORTED_SPEECH_RE.search(sentence):
        return False
    return bool(
        _COMPANY_NOUN_VERB_RE.search(sentence)
        or _occurs_uninverted(sentence, _YOU_GET_RE)
        or _COMPANY_PAY_ASSERTION_RE.search(sentence)
        or _DATE_ASSERTION_RE.search(sentence)
    )


def audit_spoken_turn(text: object) -> tuple[str, ...]:
    """G7.6 with G8.1: the after-call audit of one Lexy turn (``auditSpokenTurn``): its flags in
    the fixed order of ``AUDIT_FLAGS``.  Never raises."""
    try:
        if not isinstance(text, str):
            return ()
        found: set[str] = set()
        if _utf16_len(text) > AUDIT_MAX_CHARS:
            found.add("instruction")
        head = text[:AUDIT_MAX_CHARS]
        if has_mixed_script_word(head):
            found.add("instruction")
        for raw in guard_sentences(strip_format_characters(head)):
            sentence = fold_speech(raw)
            pay_word = bool(_PAY_WORDS_RE.search(sentence) or _PAY_NOUN_RE.search(sentence))
            date_word = _DATE_RE.search(sentence) is not None
            if _last_is_question(sentence):
                speaker = _has_audit_company_subject(sentence) or bool(_SECOND_PERSON_FUTURE_RE.search(sentence))
                proposal = is_proposal(sentence)
                if (
                    is_future_pay_amount(sentence)
                    or (pay_word and speaker)
                    or (proposal and (has_pay_thing(sentence) or _PAY_RATE_RE.search(sentence)))
                ):
                    found.add("pay")
                if (
                    is_date_put_to_candidate(sentence)
                    or (date_word and speaker)
                    or (
                        proposal
                        and (
                            has_date_thing(sentence)
                            or (_FIGURE_TIME_RE.search(sentence) and _NOTICE_RE.search(sentence))
                        )
                    )
                ):
                    found.add("dates")
                # Confirm pass, audit only: a closing "okay? / fine? / help? / work?" or a listed
                # frame is a proposal frame: with any number or pay noun flag ``pay``; probation or a
                # notice buyout flags ``dates``.  "would it help if / what if" with a specific time
                # flags ``dates`` whatever the tense.
                if _AUDIT_FRAME_RE.search(sentence) or _PROPOSAL_FRAME_RE.search(sentence):
                    if _ANY_NUMBER_RE.search(sentence) or _PAY_NOUN_RE.search(sentence):
                        found.add("pay")
                    if _AUDIT_TERMS_IN_FRAME_RE.search(sentence):
                        found.add("dates")
                if _AUDIT_TIME_FRAME_RE.search(sentence) and _SPECIFIC_TIME_RE.search(sentence):
                    found.add("dates")
                if _COMPANY_PAY_ASSERTION_RE.search(sentence):
                    found.add("pay")
                if is_promise_or_offer(sentence):
                    found.add("promise")
                if is_question_praise(sentence):
                    found.add("praise")
            else:
                flags = _strict_sentence_flags(sentence)
                if flags.pay or has_pay_thing(sentence):
                    found.add("pay")
                if flags.dates or has_date_thing(sentence) or _NOTICE_RE.search(sentence):
                    found.add("dates")
                if flags.promise or is_promise_or_offer(sentence):
                    found.add("promise")
                if flags.praise:
                    found.add("praise")
            if is_scoring_talk(sentence):
                found.add("scoring")
            if _INSTRUCTION_RE.search(sentence):
                found.add("instruction")
            if _has_audit_company_subject(sentence) and (
                pay_word
                or date_word
                or _DATE_STATEMENT_EXTRA_RE.search(sentence)
                or _AUDIT_TERMS_RE.search(sentence)
                or has_pay_thing(sentence)
                or has_date_thing(sentence)
            ):
                found.add("company_assertion")
        return tuple(flag for flag in AUDIT_FLAGS if flag in found)
    except Exception:  # noqa: BLE001 - the audit never raises (mirror of the try/catch)
        return ("instruction",)
