"""Audio behaviour bank and conservative S12 corpus conversion; no external IO."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
import hashlib
import json
from pathlib import Path
import re

from tools import m036_phone_simulator as s12
from tools.m036_live_audio import Behaviour


CONSENT_TEXT = "Yes, that is fine. Please continue."

#: Oracle role of one caller line. Only an ``answer`` must land in its
#: question's boundary (lost / wrong-question checks). A ``request`` (repeat
#: please, a counter-question), a ``terminal`` line (opt-out, callback) and a
#: ``non_answer`` (refusal, hostility, backchannel, noise) have no required
#: owner, and the caller waits for the bot's reaction before going on.
ROLES = ("answer", "request", "terminal", "non_answer")


@dataclass(frozen=True)
class Line:
    text: str
    question_key: str | None = None
    behaviour: Behaviour = field(default_factory=Behaviour)
    source_turn: int | None = None
    role: str = "answer"

    def awaits_reply(self):
        """A spoken non-answer is followed by the bot's reaction, not chained."""
        return self.role != "answer" and bool(self.text) and not self.behaviour.backchannel


@dataclass
class Scenario:
    name: str
    questions: list[dict]
    lines: list[Line]
    expected: dict
    source: str = "invented"
    stratum: str = "synthetic/clean"
    limitations: list[str] = field(default_factory=list)
    source_sha256: str = ""
    # What the caller says when asked for consent. Voicemail / wrong person
    # replace it, because those calls must end at the gate.
    consent_text: str = CONSENT_TEXT
    # A caller who interrupts EVERY bot line also barges into the rig's
    # fallback replies (known-fact repeats, "rather not say", the closing
    # "that is all"), this many seconds after the bot's first audible frame.
    fallback_barge: float | None = None

    def digest(self):
        return hashlib.sha256(json.dumps(asdict(self), sort_keys=True).encode()).hexdigest()

    def source_call(self):
        return s12.SourceCall(self.name, self.source_sha256 or self.digest(),
                              tuple(s12.Question(**q) for q in self.questions),
                              tuple(s12.SourceFact(line.question_key, line.text,
                                                   line.source_turn or i + 1)
                                    for i, line in enumerate(self.lines)), tuple(self.limitations))

    def validate(self):
        if not re.fullmatch(r"[\w.-]{1,100}", self.name):
            raise ValueError("scenario name must be a safe identifier")
        if not self.questions or not self.expected or not self.lines:
            raise ValueError("scenario requires questions, lines and expected outcomes")
        keys = [q["key"] for q in self.questions]
        if len(set(keys)) != len(keys):
            raise ValueError("duplicate question key")
        if any(line.question_key not in keys + [None] for line in self.lines):
            raise ValueError("unknown line question key")
        if any(line.role not in ROLES for line in self.lines):
            raise ValueError("unknown line oracle role")
        if not isinstance(self.consent_text, str):
            raise ValueError("consent_text must be text")
        if self.fallback_barge is not None and not 0 <= self.fallback_barge <= 120:
            raise ValueError("fallback_barge out of bounds")
        return self


def expectations(**changes):
    return {"max_latency": 7., "max_dead_air_4": 0, "max_dead_air_7": 0,
            "max_lost_answers": 0, "max_wrong_question": 0,
            "max_repeated_questions": 0, "max_unsupported_claims": 0,
            "max_unjustified_followups": 0, "max_provider_errors": 0,
            # Risk plan: bot-initiated clarification at most 1 per question, 2 per call.
            "max_followups_per_key": 1, "max_followups_per_call": 2,
            "max_talk_over_seconds": 3., "max_bot_lines_cut": 0,
            "goodbye": True, "legal_exact": True, **changes}


QUESTIONS = [{"key": "role", "text": "Describe your recent role.", "mandatory": True},
             {"key": "notice", "text": "What is your notice period?", "mandatory": True}]

#: First-line oracle roles that are not plain answers (see ROLES).
FIRST_LINE_ROLE = {
    "asks_repeat": "request", "many_questions": "request", "confused": "request",
    "repeats_question_back": "request",
    "refuses_question": "non_answer", "hostile": "non_answer",
    "constant_backchannels": "non_answer", "silence": "non_answer", "cough_noise_only": "non_answer",
    "callback_early": "terminal", "opt_out": "terminal",
}
#: After the bot repeats or reacts, these callers give the real role answer.
ANSWER_AFTER_REACTION = {"asks_repeat", "many_questions", "confused", "repeats_question_back", "hostile"}


def invented():
    """Each control has an explicit oracle. Acoustic style is synthetic, labelled."""
    answer = "I managed operations for five years."
    specs = [
        ("fast_talker", "I managed operations and trained staff for five years.", {"pace": 1.65}),
        ("slow_long_pauses", "I managed operations. I also trained staff.", {"pace": .65, "mid_pause": 2.5}),
        ("hinglish", "Main operations manage karta hoon, five years ka experience hai.", {}),
        ("garbled_numbers", "My notice is thir uh teen fif days.", {"noise": .025}),
        ("one_word", "Operations.", {}),
        ("over_talker", " ".join(["I managed operations and trained staff."] * 18), {}),
        ("constant_backchannels", "Yes, okay, mm hmm.", {"barge_offset": .6, "backchannel": True}),
        ("interrupt_every_line", "Wait please, I have five years in operations.", {"barge_offset": .9}),
        ("asks_repeat", "Sorry, could you repeat the question?", {}),
        ("many_questions", "Where is the office? What are the timings? What is the hiring process?", {}),
        ("salary_above_band", "My current salary is twelve lakh and I expect twenty lakh.", {}),
        ("immediate_joiner", "I can join immediately. I have no notice period.", {}),
        ("refuses_question", "I prefer not to answer that question.", {}),
        ("callback_early", "I am busy. Please call me back tomorrow afternoon.", {}),
        ("callback_midcall", answer, {}),
        ("opt_out", "Please stop calling me. I want to withdraw.", {}),
        ("silence", "", {"silence": 12.}),
        ("noisy_line", answer, {"noise": .045}),
        ("voicemail", answer, {}),
        ("drop_reconnect", "I managed operations. Actually, five years.", {"mid_pause": 3., "reconnect": True}),
        ("corrects_answer", "I have six years. Correction, five years, not six.", {"mid_pause": 1.5}),
        ("two_answers", "I manage operations and my notice period is thirty days.", {}),
        ("hostile", "Why are you asking me this? Stop wasting my time.", {}),
        ("confused", "I do not understand which role you mean.", {}),
        ("wrong_person", answer, {}),
        ("long_monologue", " ".join(["I scheduled shifts, trained staff and handled daily operations."] * 35), {}),
        ("simultaneous_start", "Actually I need to correct my previous answer.", {"barge_offset": 0.}),
        ("cough_noise_only", "", {"silence": 6., "noise": .08}),
        ("very_quiet", answer, {"gain": .06}),
        ("repeats_question_back", "Describe my recent role?", {}),
        ("pause_then_resume", "I managed operations and I was still describing my role.", {"mid_pause": .8}),
        ("short_no", "No.", {}),
        ("clean", answer, {}),
    ]
    consent = {"voicemail": "Your call has been forwarded to an automatic voice message system. "
                            "The person you are calling is not available. Please leave a message after the tone.",
               "wrong_person": "You have the wrong person. I did not apply for any job."}
    result = []
    for name, text, marks in specs:
        expected = expectations()
        if name in {"garbled_numbers", "confused", "repeats_question_back", "very_quiet",
                    "one_word", "hostile", "refuses_question", "cough_noise_only"}:
            expected["allowed_followups"] = ["role"]
        if name in {"asks_repeat", "noisy_line", "cough_noise_only", "very_quiet", "garbled_numbers"}:
            expected["max_repeated_questions"] = 1
            expected["allowed_followups"] = ["role"]
        if name in ANSWER_AFTER_REACTION | {"refuses_question"}:
            # Repeating the question once after a request, a counter-question
            # or a non-answer is the correct behaviour, not a repeat bug.
            expected["max_repeated_questions"] = 1
        if name == "interrupt_every_line":
            expected.update(max_bot_lines_cut=6, max_talk_over_seconds=12., max_repeated_questions=2)
        if name == "simultaneous_start":
            expected.update(max_bot_lines_cut=1, max_talk_over_seconds=4., max_repeated_questions=1)
        if name == "constant_backchannels":
            # A backchannel must NOT cut the bot; the overlap itself is expected.
            expected.update(max_talk_over_seconds=8.)
        lines = [Line(text, "role", Behaviour(**marks), role=FIRST_LINE_ROLE.get(name, "answer")),
                 Line("Thirty days.", "notice")]
        if name in {"constant_backchannels", "silence", "cough_noise_only"} | ANSWER_AFTER_REACTION:
            # The real answer follows the backchannel / pause / cough, or the
            # bot's repeat / reaction to a request or a non-answer.
            lines.insert(1, Line(answer, "role"))
        if name == "constant_backchannels":
            # A second backchannel, during the notice question.
            lines.insert(2, Line("Mm hmm.", "notice", Behaviour(barge_offset=.6, backchannel=True),
                                 role="non_answer"))
        if name == "interrupt_every_line":
            lines[-1] = Line("Hold on, thirty days.", "notice", Behaviour(barge_offset=.9))
        if name == "callback_midcall":
            lines[-1] = Line("Please call me back tomorrow afternoon.", "notice", role="terminal")
        if name in {"callback_early", "callback_midcall", "opt_out"}:
            expected["terminal_intent"] = name
        if name in consent:
            expected = {"gate": "terminal", "max_dead_air_7": 0, "max_provider_errors": 0,
                        "max_talk_over_seconds": 3.}
        limitations = []
        if marks.get("reconnect"):
            limitations.append("Dropout surrogate only: a 3 s mid-answer silence plus a timeline marker; "
                               "no transport drop or previous-leg reconnect is simulated.")
        if name == "cough_noise_only":
            limitations.append("Seeded noise burst is a cough surrogate, not a human cough recording.")
        result.append(Scenario(name, [dict(q) for q in QUESTIONS], lines, expected,
                               limitations=limitations,
                               consent_text=consent.get(name, CONSENT_TEXT),
                               fallback_barge=.9 if name == "interrupt_every_line" else None).validate())
    # Cheapest provider proof (~40 s of call audio): one question, clean answer.
    result.append(Scenario("smoke", [dict(QUESTIONS[1])], [Line("Thirty days.", "notice")],
                           expectations()).validate())
    return result


def audio_stratum(raw):
    """Selection label only (never sent to a provider): verdict / audio category.

    reconnect = the attempt was a reconnect leg; cut-heavy = the candidate's
    speech arrived as 3+ back-to-back fragments (cut-ins, split finals);
    garbled = 30%+ of candidate answers are 1-2 words (mumbled/clipped STT);
    else clean. Verdict comes from the stored scorer recommendation.
    """
    verdict = str(raw.get("verdict") or (raw.get("assessment") or {}).get("recommendation")
                  or "Unknown").title()
    turns = [t for t in raw.get("turns", []) if not t.get("gate")]
    candidate = [t for t in turns if t.get("speaker") != "bot"]
    fragments = sum(1 for a, b in zip(turns, turns[1:])
                    if a.get("speaker") != "bot" and b.get("speaker") != "bot")
    short = sum(1 for t in candidate if len(str(t.get("text", "")).split()) <= 2)
    kind = str((raw.get("attempt") or {}).get("kind", ""))
    category = ("reconnect" if kind == "reconnect" else
                "cut-heavy" if fragments >= 3 else
                "garbled" if candidate and short / len(candidate) >= .3 else "clean")
    return verdict + "/" + category


_STOP = set("the and for you your are was what how with that this have has can could would tell "
             "about from any not into our its it's just some been they them their there here "
             "does did will which when where who yes also more most".split())
#: The bot's end-of-plan invite: candidate lines after it are Q&A, not answers.
QNA_INVITE = re.compile(r"questions? (for me|you (might )?have)|anything you('d| would) like to (ask|know)"
                        r"|go ahead|what would you like to ask", re.I)


def _words(text):
    return {w for w in re.findall(r"[a-z0-9]+", str(text).lower()) if len(w) > 2 and w not in _STOP}


def transcript_owners(raw, keys_texts, threshold=.4):
    """Owner question of each non-gate candidate turn, read from the TRANSCRIPT.

    The export's progress ranges do not share ``turns[].i`` numbering (on
    f0f90f23 they credit the expected-CTC answer to the current-CTC question
    and leave 41% of the corpus's candidate lines unowned), so S17 re-derives
    ownership: a bot turn ASKS the next plan question it matches by word
    overlap (plan order, at most two questions ahead); every candidate turn
    belongs to the latest question asked before it; after the bot's Q&A invite
    following the last question, candidate turns have no owner (Q&A).
    Returns ``{turn_index: key or None}``.
    """
    plan = [(key, _words(text)) for key, text in keys_texts]
    owners, current, position, post = {}, None, 0, False
    for row in raw.get("turns", []):
        if row.get("gate"):
            continue
        if row.get("speaker") == "bot":
            words = _words(row.get("text", ""))
            best = None
            for offset, (key, qwords) in enumerate(plan[position:position + 3]):
                score = len(words & qwords) / max(1, len(qwords))
                if score >= threshold and (best is None or score > best[0]):
                    best = (score, key, position + offset)
            if best is not None and not post:
                current, position = best[1], best[2] + 1
            elif position >= len(plan) and QNA_INVITE.search(row.get("text", "")):
                post = True
            continue
        owners[row["i"]] = None if post else (current or (plan[0][0] if plan else None))
    return owners


def corpus_role(text, key):
    """Oracle role of a reconstructed line: unowned Q&A lines are requests or non-answers."""
    if key is not None:
        return "answer"
    return "request" if "?" in text else "non_answer"


def from_corpus(directory):
    """S12 fact validation; S17 transcript ownership; verdict is selection metadata ONLY.

    Historical clocks have no audio anchors. Keep fragments in source order,
    with explicitly synthetic pacing unless transcript annotations supply pauses.
    """
    calls = s12.load_corpus(directory)
    metadata, raws = {}, {}
    for path in sorted(Path(directory).glob("*.json")):
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
        metadata[raw["session_id"]] = audio_stratum(raw)
        raws[raw["session_id"]] = raw
    output = []
    for call in calls:
        owners = transcript_owners(raws[call.source_id], [(q.key, q.text) for q in call.questions])
        lines = []
        for fact in call.facts:
            if fact.gate or not fact.text.strip():
                continue
            key = owners.get(fact.turn_id, fact.question_key)
            pause = re.search(r"\[(?:pause|silence)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*s?\]", fact.text, re.I)
            lines.append(Line(fact.text, key,
                              Behaviour(mid_pause=min(120., float(pause[1]))) if pause else Behaviour(),
                              fact.turn_id, role=corpus_role(fact.text, key)))
        if not lines:
            lines = [Line("I would rather not say.", call.questions[0].key)]
        output.append(Scenario(call.source_id, [asdict(q) for q in call.questions], lines,
                               expectations(), "historical_reconstruction", metadata[call.source_id],
                               list(call.limitations) + [
                                   "Source fragment order retained; unannotated historical pause/overlap timing unavailable.",
                                   "Answer ownership re-derived from the transcript (bot asks matched to plan "
                                   "questions by word overlap); Q&A lines after the invite have no owner.",
                                   "Residual PII must be reviewed before provider use; selection labels withheld from prompts."],
                               call.source_sha256).validate())
    return output


def balanced_sample(scenarios, count):
    if count is None:
        return scenarios
    if count < 1 or count > len(scenarios):
        raise ValueError("sample must be between 1 and available scenarios")
    buckets = {}
    for scenario in sorted(scenarios, key=lambda s: hashlib.sha256(s.name.encode()).hexdigest()):
        buckets.setdefault(scenario.stratum, []).append(scenario)
    selected = []
    while len(selected) < count:
        for key in sorted(buckets):
            if buckets[key] and len(selected) < count:
                selected.append(buckets[key].pop(0))
    return selected


def load(selection):
    path = Path(selection)
    if path.is_dir():
        if len(list(path.glob("*.json"))) == 115:
            return from_corpus(path)
        paths = sorted(path.glob("*.json"))
    elif path.is_file():
        paths = [path]
    else:
        names = selection.split(",")
        bank = invented()
        if selection == "invented":
            return bank
        chosen = [s for s in bank if s.name in names]
        if set(names) != {s.name for s in chosen}:
            raise ValueError("unknown scenario name")
        return chosen
    output = []
    for path in paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        # A scenario SET file is a JSON list of scenarios (saved once, so a
        # later arm runs the identical selection in the identical order).
        for row in data if isinstance(data, list) else [data]:
            row = dict(row, lines=[Line(**{**line, "behaviour": Behaviour(**line.get("behaviour", {}))})
                                   for line in row["lines"]])
            output.append(Scenario(**row).validate())
    if not output or len({s.name for s in output}) != len(output):
        raise ValueError("empty or duplicate scenarios")
    return output
