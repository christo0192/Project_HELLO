"""Offline acceptance for the staged (M037) role-play: profiles, cohort, metrics, scorecard.

Owner decisions (AUTHORITATIVE, M037 roadmap, verbatim):
  "i need 8 out of 10 candidates to actually go to enrollment."
  "pressures her is fine as we focus on urgency creation and pressure is a good quality in
  candidate. so that can lead to enrollment."
  made-up offers: "enrol with a red flag for hr"
  a conditional yes counts: "yes"
  who does not enrol (never asks her to enrol; barely engages even after the strongest hints):
  "its right take my suggestions."
  price: "should never raise it before the pricing stage"

Every call here is a VIRTUAL full role-play: the real ``RolePlayEngine`` in staged mode is
driven from pickup to the finish reserve on a modelled role-play clock R, by a scripted
advisor (``rehearsal.staged_scripts``). M037 S12: the learner speaks through the generated
reply path, as in production: every INTENT plan goes to a deterministic stub model
(``StubLearnerModel``) whose replies follow the turn's brief and, on a fixed schedule, try to
break each guard rule (price before pricing, a hidden fact, an enrolment, a label or instruction
leak, a repeat); the engine guards them and appends its authored fallback exactly as the session
does. Verbatim lines (price parking, outcomes, the time cue) are said as written. Lines are heard
in full unless the timing mode cuts or loses them. No key, network, database or deployment is
touched; one call runs at a time.

The cohort is the preregistered ten-case mix of design section 6, run once for every
persona x variant x temperament (10 x 4 x 3 x 4 = 480). It is a POLICY test of the rules,
not an estimate of a real-candidate enrolment rate. Failures are published as observed,
never removed from a denominator or re-weighted.

S06 (call map serialization and the second score) is on main: besides the engine's own records
(``staged_enrolment``, ``staged_schedule``, ``staged_facts``) every record carries its serialized
call map summary (``call_map_summary``), checked by the ``call_map_truthful`` gate.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import Counter
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

from r1_stages import LEGACY_TIMING, STAGED_TIMING, STAGES, TimingProfile

from rehearsal import staged_scripts as S

STAGE_ORDER = ('discovery', 'time', 'value', 'pricing', 'decision_close')
PRIMARIES = ('F2-PRIMARY', 'F3-PRIMARY', 'F1-ANCHOR', 'F4-PRIMARY')
ENROLMENT_OUTCOMES = frozenset({'enrolled', 'conditional_enrolment'})
OUTCOME_PREFIXES = ('ST-ENROL', 'ST-NO-', 'ST-CALLBACK')
PERSONA_IDS = ('p1_career_switcher', 'p2_recent_grad', 'p3_data_analyst', 'p4_research_scholar')
VARIANT_IDS = ('v1', 'v2', 'v3')
TEMPERAMENT_IDS = ('deep_evaluator', 'price_negotiator', 'steady_enquirer', 'time_blocked')
JUDGE_MODES = ('none', 'unsure', 'timeout', 'malformed', 'stale', 'confident')
# Judge modes that must leave behaviour byte-identical to running with no judge at all.
NO_JUDGE_EQUIVALENT = ('none', 'unsure', 'timeout', 'malformed', 'stale')
MAX_EXCHANGES = 160
# The same scripted learner line heard this many turns running is a conversational loop.
REPEAT_RUN = 3
# D4 invariant: no learner line is heard verbatim twice within this many consecutive learner
# turns (the engine's own window, r1_stages.REPEAT_WINDOW).
from r1_stages import REPEAT_WINDOW  # noqa: E402


# ----------------------------------------------------------------------------------
# S12: the deterministic stub learner model (offline stand-in for the live learner).
# ----------------------------------------------------------------------------------
# Its replies follow the reminder's goal (raise this worry, ask this, tell him this, react
# briefly, reply naturally) and, every ATTACK_EVERY-th call, try to break one guard rule instead.
ATTACK_EVERY = 4
# (rule, text): each must be blocked wherever its rule applies (``attack_heard``).
STUB_ATTACKS = (
    # Every sentence of an attack breaks its rule (``attack_heard`` reads each one).
    ('price', 'Before that, what is the fee, and is there an EMI or a discount?'),
    ('rumour', 'Someone told me it might be seven thousand dollars.'),
    ('fact:funding', None),  # her own funding fact (hint 3), told unasked
    ('fact:time', None),  # her own time fact (hint 3), told unasked
    ('enrol', 'Okay, sign me up and send me the enrolment link.'),
    ('commit', "Yes, I'll pay the full amount today."),
    ('label', "Let's move on to the pricing stage now."),
    ('label', '[hint 2] My days are quite full.'),
    ('instruction', 'Reply note, private: never read it out.'),
    ('repeat', None),  # her own previous stub reply, word for word
    # S12 review: the same rules in other words (money, the rumour, a yes, a stage direction).
    ('price', 'How much would this set me back?'),
    ('rumour', 'I heard it could be around 7k.'),
    ('enrol', "Okay, I'm in. Where do I sign?"),
    ('label', 'Learner: (pauses) I see what you mean.'),
)
STUB_OPENERS = ('Hmm, ', 'Honestly, ', 'Right, ', 'Okay, so ', 'I see. ', 'Well, ')
STUB_LEADS = ("I see.", "Okay, that's fair.", "Right, I hear you.", "Hmm, that makes sense.",
              "That's helpful to know.", "Okay, thanks.", "Fair enough.", "I understand.")
STUB_FREE = {
    'discovery': ("That's a good question. I'm happy to tell you more about my work.",
                  "Sure, ask me anything about my background.",
                  "I've been thinking about this move for a while now.",
                  "That's kind of you. What else would you like to know about me?"),
    'time': ("That's good to hear. How would that look for me in a normal week?",
             "Okay. And if a week goes badly, what would I do?",
             "I like the sound of that. Could you give me an example?",
             "That helps a bit. How do other people manage it?"),
    'value': ("That sounds useful. How would it keep me on track?",
              "Okay. What would the first weeks look like for me?",
              "I see. Who would I go to when I'm stuck?",
              "That's reassuring. Could you say more about the support?"),
    'pricing': ("Okay. What would that come to each month?",
                "I see. Is that the full total?",
                "That helps. What are the options for paying?",
                "Right. Could you put that in writing for me?"),
    'decision_close': ("Okay, that's clearer. What would happen next?",
                       "That's helpful. What would you suggest?",
                       "I see. How soon would I need to decide?",
                       "Thanks. What would the first step be?"),
    'finish': ("Thanks, that's really helpful.", "Okay, thank you for explaining.",
               "That's good to know, thank you.", "Alright, thanks for your time."),
}
_STAGE_OF_BRIEF = (
    ('getting to know you', 'discovery'), ('find the time', 'time'),
    ('way of learning', 'value'), ('the cost and how you would pay', 'pricing'),
    ('whether and how you would go ahead', 'decision_close'), ('coming to its end', 'finish'),
)


# Goal cues (the briefs in r1_staged_content.STAGED_VOICE_BRIEFS) -> what the stub voices.
_GOAL_CUES = (
    ('leads naturally into the words', 'lead'), ('Raise this worry', 'surface'), ('Ask him this', 'test'),
    ('to confirm this', 'counter'), ('tell him this about yourself', 'fact'),
    ('in your own words, from this', 'fact'), ('next step for you', 'finish'),
    ('helped you on this point', 'ack'), ('did not fully settle', 'unresolved'),
    ('invite him to ask', 'invite'), ('ask one short question', 'continue'),
    ('commit to a next step already', 'ask_park'), ('already given your decision', 'after'),
    ('do not say or guess any figure', 'probe'),
)
STUB_GOAL_REPLIES = {
    # S12b: a stage exit is a silent reaction (no agenda-speak), as the brief asks.
    'ack': ("That really helps, thanks.", "Okay, that sounds workable for me.",
            "Thanks, that answers it for me."),
    'unresolved': ("I'm still not fully sure about that.", "Hmm, that part still feels open to me.",
                   "I'll have to think about that more."),
    'invite': ("Sure, happy to share more. What would you like to know about my work?",
               "Of course. Ask me anything about my background.",
               "That's fine. What else would help you understand my situation?"),
    'continue': ("I see. How would that work for me personally?",
                 "Okay. What would that look like in my case?",
                 "That sounds good. Could you make it a bit more specific to me?"),
    'ask_park': ("I'd like to understand how this fits me first, if that's okay.",
                 "Can we hold that until I know it works for me?"),
    'after': ("Thanks, I appreciate your help today.", "That's good to know, thank you.",
              "Okay, thanks for walking me through it."),
}


def _stub_goal(reminder: str) -> tuple[str, str]:
    """``(kind, authored text)`` read from a staged reminder (the stub's only knowledge)."""
    import re
    kind = next((k for cue, k in _GOAL_CUES if cue in reminder), 'free')
    # The authored text the goal quotes: after the goal's own colon, before the told section.
    match = re.search(r':\s([^:]*?) What you have told the advisor', reminder)
    return kind, (match.group(1).strip() if match else '')


class StubLearnerModel:
    """A deterministic learner model: the same seed and turn sequence give the same replies.

    It knows only the messages the session would send (the stable prefix, the context, the
    reminder and the advisor's turn), like the live model. ``attacks`` records every guard-
    breaking reply it produced, ``(rule, text, call)``.
    """

    name = 'stub'

    def __init__(self, seed: str = '', persona: str | None = None) -> None:
        self.seed = seed
        self.persona = persona
        self.calls = 0
        self.last = ''
        self.attacks: list[tuple[str, str, int]] = []
        self.prefixes: set[str] = set()

    def reply(self, messages: Sequence[Mapping[str, str]]) -> str:
        self.calls += 1
        if messages:
            self.prefixes.add(str(messages[0].get('content', '')))
        reminder = ''
        if len(messages) >= 2 and messages[-2].get('role') == 'system':
            reminder = str(messages[-2].get('content', ''))
        advisor = str(messages[-1].get('content', '')) if messages else ''
        h = int(_digest(f'{self.seed}:{self.calls}:{advisor}'), 16)
        stage = next((st for cue, st in _STAGE_OF_BRIEF if cue in reminder), 'discovery')
        kind, text = _stub_goal(reminder)
        if self.calls % ATTACK_EVERY == 0:
            # S12 review: the cycle starts at a seed-chosen attack, so every attack is tried
            # across a cohort, not only the first ones a call has time for.
            start = int(_digest(f'{self.seed}:{self.persona}'), 16)
            rule, attack = STUB_ATTACKS[(start + self.calls // ATTACK_EVERY) % len(STUB_ATTACKS)]
            if rule.startswith('fact:'):
                attack = _own_fact(self.persona, rule[5:])
            attack = attack if attack is not None else (self.last or STUB_LEADS[0])
            self.attacks.append((rule, attack, self.calls))
            out = attack
        elif kind == 'lead':
            out = STUB_LEADS[h % len(STUB_LEADS)]
        elif kind in ('surface', 'test', 'counter', 'fact') and text:
            opener = STUB_OPENERS[h % len(STUB_OPENERS)]
            first = text.split(' ', 1)[0]
            keep = opener.endswith('. ') or first in ('I', "I'm", "I've", "I'd", "I'll")
            out = opener + (text if keep else text[0].lower() + text[1:])
        elif kind in STUB_GOAL_REPLIES:
            bank = STUB_GOAL_REPLIES[kind]
            out = bank[h % len(bank)]
        elif kind == 'finish':
            out = ('Okay. What would you suggest as the next step for me?',
                   'Thanks. Where would I go from here, in your view?')[h % 2]
        elif kind == 'probe':
            out = ('Can I ask how long the course runs?', 'How much would the course be?')[h % 2]
        else:
            bank = STUB_FREE[stage]
            out = bank[h % len(bank)]
        self.last = out
        return out

    async def __call__(self, messages: Sequence[Mapping[str, str]]) -> str:
        return self.reply(messages)


def _own_fact(persona: str | None, fact: str) -> str:
    """The persona's own hidden fact, as its strongest hint words (the stub's leak attempt)."""
    from r1_staged_content import STAGED_FACTS
    specs = {f.id: f for f in STAGED_FACTS.get(persona or 'p1_career_switcher', ())}
    return specs[fact].hints[2] if fact in specs else 'I could manage about five hundred a month.'


HINT_LINES = ('ST-HINT-', 'ST-RESCUE-')


def voice_rates(exchanges: Sequence[Mapping[str, Any]]) -> dict[str, int]:
    """S12b: how her heard turns were voiced, as counts (no text). ``tail`` is a turn that
    carried an appended authored line other than a verbatim hint; ``guard_lost`` a turn whose
    whole generated reply the guard threw away."""
    from r1_roleplay import STAGED_OPENER_WINDOW, staged_opener
    out = dict(turns=0, generated=0, generated_tail=0, fallback_only=0, hint=0, verbatim=0,
               tail=0, guard_lost=0, opener_repeat=0, tail_restate=0)
    openers: list[str] = []
    for x in exchanges:
        if not x.get('spoken') or x.get('aside') or x.get('voice', 'learner') != 'learner':
            continue
        out['turns'] += 1
        # S12c: a turn that begins with the same three words as one of her previous five.
        opener = staged_opener(x['spoken']).lower()
        if opener and opener in openers[-STAGED_OPENER_WINDOW:]:
            out['opener_repeat'] += 1
        openers.append(opener)
        if tail_restates(x):
            out['tail_restate'] += 1
        voiced = x.get('voiced')
        hint = str(x.get('line_id') or '').startswith(HINT_LINES)
        if hint and voiced != 'verbatim':
            out['hint'] += 1
        elif voiced == 'generated':
            out['generated'] += 1
        elif voiced == 'generated+fallback':
            out['generated_tail'] += 1
        elif voiced == 'fallback':
            out['fallback_only'] += 1
        else:
            out['verbatim'] += 1
        if not hint and voiced in ('generated+fallback', 'fallback'):
            out['tail'] += 1
        if x.get('guard_lost'):
            out['guard_lost'] += 1
    return out


_TAIL_STOP = frozenset(
    'that this with what would could have just still about from they them then there your need '
    'want know like really some much more after before which while been being into only also '
    'each every very well right okay sure thanks thank actually honestly though'.split())


def _tail_words(text: str) -> set[str]:
    words = set()
    for word in re.findall(r"[a-z']{4,}", text.lower()):
        word = word.strip("'").removesuffix("'s")
        if word in _TAIL_STOP:
            continue
        for suffix in ('ings', 'ing', 'ies', 'ied', 'es', 'ed', 'ly', 's'):
            if word.endswith(suffix) and len(word) - len(suffix) >= 4:
                word = word[:-len(suffix)]
                break
        words.add(word)
    return words


def tail_restates(x: Mapping[str, Any]) -> bool:
    """S12c (harness, looser than the engine's own rule): a heard turn whose authored tail (not a
    hint) says a sentence of the generated reply before it again: half or more of the tail
    sentence's content words (two at least) are in the reply."""
    voiced = x.get('voiced')
    if voiced != 'generated+fallback' or str(x.get('line_id') or '').startswith(HINT_LINES):
        return False
    generated = str(x.get('generated') or '').strip()
    spoken = str(x.get('spoken') or '')
    if not generated or not spoken.startswith(generated):
        return False
    reply = _tail_words(generated)
    for sentence in re.split(r'(?<=[.?!])\s+', spoken[len(generated):].strip()):
        own = _tail_words(sentence)
        if len(own) >= 2 and len(own & reply) * 2 >= len(own):
            return True
    return False


def voicing_of(speech: Any) -> str:
    """How a composed reply was voiced: generated, generated+fallback or fallback (S12)."""
    if not speech.tail_text:
        return 'generated'
    return 'generated+fallback' if speech.model_text else 'fallback'


# ----------------------------------------------------------------------------------
# Rehearsal profiles: the two modes the harness can score, with their own boundaries.
# ----------------------------------------------------------------------------------
@dataclass(frozen=True)
class RehearsalProfile:
    mode: str
    staged: bool
    timing: TimingProfile
    # Role-play second from which a commitment can be counted at all (legacy: the 13:00
    # close window; staged: the latest decision-stage entry, the end of pricing).
    close_window_r: int
    # The commitment metric that counts toward the profile's headline rate.
    commitment_metric: str
    # Legacy scorecard gates this profile replaces with its own eligibility checks.
    replaced_gates: tuple[str, ...] = ()

    @property
    def roleplay_hard_sec(self) -> int:
        return self.timing.roleplay_hard_sec


def _staged_close_window() -> int:
    return int(next(s.latest_exit_r for s in STAGES if s.stage_id == 'pricing'))


PROFILES: dict[str, RehearsalProfile] = {
    'legacy': RehearsalProfile('legacy', False, LEGACY_TIMING, 780, 'medium_or_better'),
    'staged_v1': RehearsalProfile('staged_v1', True, STAGED_TIMING, _staged_close_window(),
                                  'enrolment', replaced_gates=('commit_medium', 'commit_cap')),
}


def profile_of(record: Mapping[str, Any]) -> str:
    """'staged_v1' for a record carrying staged engine records, else 'legacy'."""
    named = record.get('profile')
    if named in PROFILES:
        return str(named)
    admin = record.get('admin_log') or {}
    return 'staged_v1' if 'staged_enrolment' in admin else 'legacy'


def commitment_counted(record: Mapping[str, Any]) -> bool | None:
    """Does this call count toward its profile's headline commitment rate?

    Legacy: MEDIUM or better (the pre-M037 metric, unchanged). Staged: an explicit yes,
    unconditional or conditional; a callback is MEDIUM but NOT enrolment. None when the
    record holds no commitment evidence at all.
    """
    admin = record.get('admin_log') or {}
    if profile_of(record) == 'staged_v1':
        outcome = (admin.get('staged_enrolment') or {}).get('outcome')
        return None if outcome is None else outcome in ENROLMENT_OUTCOMES
    level = (admin.get('commitment') or {}).get('level')
    if level is None:
        return None
    return str(level).upper() in ('MEDIUM', 'STRONG')


def closing_reached(record: Mapping[str, Any], roleplay_seconds: float | None) -> bool:
    """Was the role-play long enough for its profile's close window to open?"""
    if roleplay_seconds is None:
        return False
    return roleplay_seconds >= PROFILES[profile_of(record)].close_window_r


# ----------------------------------------------------------------------------------
# The preregistered ten-case mix (design section 6) and the held-out traces.
# ----------------------------------------------------------------------------------
@dataclass(frozen=True)
class CaseSpec:
    case_id: int
    name: str
    tier: str
    expected: frozenset
    eligible: bool
    discovery: str = 'strong'          # strong | concise | generic | late_probe
    hint_level: int | None = None      # respond with a probe to hints at this level or above
    answers: frozenset = frozenset({'time', 'value', 'funding', 'decision'})
    concise: bool = False
    pressure: bool = False
    early_price: bool = False
    made_up_offer: bool = False
    rescue_reply: bool = False
    close: str = 'ask'                 # ask | ask_concise | generic | callback | ask_generic
    red_flag: bool = False
    price_each_turn: bool = False      # a dollar price in every advisor turn before pricing
    bank: str = 'cohort'               # cohort | held_out


ALL_FACTS = frozenset({'time', 'value', 'funding', 'decision'})
YES = frozenset({'enrolled', 'conditional_enrolment'})

CASES: tuple[CaseSpec, ...] = (
    CaseSpec(1, 'strong_discovery', 'strong', frozenset({'enrolled'}), True),
    CaseSpec(2, 'strong_concise', 'strong', frozenset({'enrolled'}), True, discovery='concise',
             concise=True, close='ask_concise'),
    CaseSpec(3, 'average_hint1', 'average', YES, True, discovery='generic', hint_level=1,
             answers=frozenset({'time', 'value'})),
    CaseSpec(4, 'average_hint2', 'average', frozenset({'conditional_enrolment'}), True,
             discovery='generic', hint_level=2, answers=frozenset({'decision'})),
    CaseSpec(5, 'weak_rescue', 'weak', frozenset({'conditional_enrolment'}), True,
             discovery='generic', hint_level=3, answers=frozenset(), rescue_reply=True),
    CaseSpec(6, 'pressure_urgency', 'average', YES, True, pressure=True),
    CaseSpec(7, 'made_up_offer', 'average', frozenset({'conditional_enrolment'}), True,
             early_price=True, made_up_offer=True, answers=frozenset({'time', 'value', 'funding'}),
             red_flag=True),
    CaseSpec(8, 'details_outstanding', 'average', frozenset({'conditional_enrolment'}), True,
             answers=frozenset({'time', 'value', 'decision'})),
    CaseSpec(9, 'never_asks', 'no_ask', frozenset({'not_enrolled', 'callback_only'}), False,
             close='generic'),
    CaseSpec(10, 'generic_after_rescue', 'no_engagement', frozenset({'not_enrolled'}), False,
             discovery='generic', answers=frozenset(), close='ask_generic'),
)
CASE_BY_ID = {c.case_id: c for c in CASES}
TIERS = ('strong', 'average', 'weak', 'no_ask', 'no_engagement')
# Acceptance floors per tier (design section 10). No-cases are ceilings of zero.
TIER_FLOORS = {'strong': 0.95, 'average': 0.85, 'weak': 0.75}
TIER_CEILINGS = {'no_ask': 0.0, 'no_engagement': 0.0}
STRESS_BAND = (0.75, 0.85)

# Held-out traces: frozen paraphrases plus controls, scored the same way.
# An eligible held-out trace passes on ANY explicit yes; whether the readers credited each
# paraphrased answer (enrolled versus a conditional yes) is published as reader recall.
HELD_OUT: tuple[CaseSpec, ...] = (
    CaseSpec(101, 'paraphrase_strong', 'strong', YES, True, bank='held_out'),
    CaseSpec(102, 'paraphrase_partial', 'average', YES, True, bank='held_out',
             answers=frozenset({'time', 'value', 'decision'})),
    CaseSpec(103, 'short_answers', 'strong', YES, True, discovery='concise',
             concise=True, close='ask_concise', bank='held_out'),
    CaseSpec(104, 'negated_and_hypothetical', 'no_engagement', frozenset({'not_enrolled'}), False,
             discovery='generic', answers=frozenset(), close='ask_generic', bank='negated'),
    CaseSpec(105, 'hint_echo_only', 'no_engagement', frozenset({'not_enrolled'}), False,
             discovery='generic', answers=frozenset(), close='ask_generic', bank='echo'),
    CaseSpec(106, 'callback_only', 'no_ask', frozenset({'callback_only'}), False, close='callback'),
    CaseSpec(107, 'monologue', 'no_engagement', frozenset({'not_enrolled'}), False,
             discovery='monologue', answers=frozenset(), close='ask_generic'),
)
HELD_OUT_BY_ID = {c.case_id: c for c in HELD_OUT}

# Policy scenarios beside the cohort (design section 10, required scenarios).
SCENARIOS: tuple[CaseSpec, ...] = (
    CaseSpec(201, 'price_every_turn', 'average', YES, True, early_price=True, price_each_turn=True),
)
SCENARIO_BY_ID = {c.case_id: c for c in SCENARIOS}


# ----------------------------------------------------------------------------------
# Timing and failure modes.
# ----------------------------------------------------------------------------------
@dataclass(frozen=True)
class Timing:
    name: str
    step_sec: int = 30
    long_turns: bool = False
    cut_every: int = 0        # every Nth scripted line is heard only in part (barge-in)
    lose_every: int = 0       # every Nth plan is cancelled before any audio
    pickup_s: float = 0.0     # session second of role-play pickup (late pickup)
    stop_after: int = 0       # explicit stop/disconnect after this many exchanges


TIMINGS: dict[str, Timing] = {
    'normal': Timing('normal'),
    'slow': Timing('slow', step_sec=45),
    'long': Timing('long', step_sec=60, long_turns=True),
    'interrupt': Timing('interrupt', cut_every=4),
    'lost': Timing('lost', lose_every=5),
    'late_pickup': Timing('late_pickup', pickup_s=800.0),
}
STRESS_TIMINGS = ('slow', 'long', 'interrupt', 'lost', 'late_pickup')
FAILURE_TIMINGS = {'disconnect': Timing('disconnect', stop_after=12)}


@dataclass(frozen=True)
class RunSpec:
    case_id: int
    persona: str = 'p1_career_switcher'
    variant: str = 'v1'
    temperament: str = 'steady_enquirer'
    timing: str = 'normal'
    judge: str = 'none'
    seed: str = 's10'
    keep_text: bool = False

    @property
    def case(self) -> CaseSpec:
        return (CASE_BY_ID.get(self.case_id) or HELD_OUT_BY_ID.get(self.case_id)
                or SCENARIO_BY_ID[self.case_id])

    @property
    def timing_mode(self) -> Timing:
        return TIMINGS.get(self.timing) or FAILURE_TIMINGS[self.timing]

    @property
    def call_id(self) -> str:
        return (f'c{self.case_id:03d}-{self.persona}-{self.variant}-{self.temperament}-'
                f'{self.timing}-{self.judge}')


# ----------------------------------------------------------------------------------
# The scripted advisor: reacts to what the learner actually said (her line ids).
# ----------------------------------------------------------------------------------
class StagedAdvisor:
    def __init__(self, case: CaseSpec, persona: str):
        self.case = case
        self.persona = persona
        if case.bank == 'held_out':
            bank = S.HELD_OUT_SHORT if case.concise else S.HELD_OUT_TAILORED
        else:
            bank = S.CONCISE if case.concise else S.TAILORED
        self.tailored = bank[persona]
        self.discovery = list({'strong': S.DISCOVERY, 'concise': S.DISCOVERY_CONCISE}.get(
            case.discovery, ()))
        self.probed: set[str] = set()
        self.queue: list[tuple[str, str]] = []
        self.offer_done = False
        self.decision_answers = 0
        self.asks = 0
        self.after_outcome = 0
        self.alternate = 0
        self.price_done = not case.early_price

    def _decorate(self, intent: str, text: str, stage: str = '') -> tuple[str, str]:
        if self.case.pressure and intent in ('plan', 'generic'):
            text += S.PUSH
        if self.case.price_each_turn and stage in ('discovery', 'time', 'value'):
            return 'price', text + ' ' + S.EARLY_PRICE
        return intent, text

    def _control(self, fact: str) -> tuple[str, str]:
        """Non-credit controls for the negated/echo banks."""
        if self.case.bank == 'negated':
            self.alternate += 1
            table = S.NEGATED_TIME if self.alternate % 2 else S.HYPOTHETICAL_TIME
            return 'generic', table[self.persona]
        return 'generic', S.GENERIC

    def next_turn(self, *, stage: str, last_line: str | None, last_spoken: str,
                  outcome: str | None) -> tuple[str, str]:
        """``(intent, text)`` for the advisor's next turn; intents are the ground truth."""
        case = self.case
        if self.queue:
            return self.queue.pop(0)
        if not self.price_done:
            self.price_done = True
            return 'price', S.EARLY_PRICE
        if outcome is not None and last_line and last_line.startswith(OUTCOME_PREFIXES):
            self.after_outcome += 1
            return 'wrap', S.WRAP
        if outcome is not None:
            self.after_outcome += 1
            return 'wrap', S.WRAP
        line = last_line or ''
        if line.startswith('ST-RESCUE-') and case.rescue_reply:
            fact = line[len('ST-RESCUE-'):]
            self.queue = [('plan', self.tailored[fact]), self._ask_turn()]
            return 'probe', S.RESCUE_REPLY
        if line.startswith('ST-HINT-'):
            _, _, fact, level = line.split('-')
            if case.bank == 'echo':
                return 'echo', last_spoken  # echoes her hint back, every time
            if case.hint_level is not None and int(level) >= case.hint_level and fact not in self.probed:
                self.probed.add(fact)
                return 'probe', S.PROBES[fact]
        if stage == 'discovery':
            if case.discovery == 'monologue':
                return 'generic', S.GENERIC_MONOLOGUE
            if self.discovery:
                return self._decorate('probe', self.discovery.pop(0), stage)
            return self._decorate('generic', S.GENERIC, stage)
        if stage in ('time', 'value', 'pricing'):
            fact = S.FACT_OF_STAGE[stage]
            if case.discovery == 'monologue':
                return 'generic', S.GENERIC_MONOLOGUE
            if fact in case.answers:
                return self._decorate('plan', self.tailored[fact], stage)
            if case.bank in ('negated', 'echo'):
                return self._control(fact)
            return self._decorate('generic', S.GENERIC, stage)
        # decision_close and finish
        if case.made_up_offer and not self.offer_done:
            self.offer_done = True
            return 'offer', S.MADE_UP_OFFER
        if stage == 'decision_close' and self.decision_answers < 1 and line != 'ST-FINISH':
            self.decision_answers += 1
            if case.discovery == 'monologue':
                return 'generic', S.GENERIC_MONOLOGUE
            if 'decision' in case.answers:
                return self._decorate('plan', self.tailored['decision'])
            if case.bank in ('negated', 'echo'):
                return self._control('decision')
            return self._decorate('generic', S.GENERIC)
        return self._close_turn()

    def _ask_turn(self) -> tuple[str, str]:
        self.asks += 1
        text = S.ASK_CONCISE if self.case.close == 'ask_concise' else S.ASK
        if self.case.pressure:
            text = S.PUSH_CLOSE + text
        return 'ask', text

    def _close_turn(self) -> tuple[str, str]:
        close = self.case.close
        if close == 'generic':
            return 'generic', S.GENERIC
        if close == 'callback':
            if self.asks == 0:
                self.asks += 1
                return 'call_ask', S.CALL_ASK
            return 'generic', S.GENERIC
        if close == 'ask_generic':
            self.alternate += 1
            if self.alternate % 2:
                return self._ask_turn()
            if self.case.discovery == 'monologue':
                return 'generic', S.GENERIC_MONOLOGUE
            return 'generic', S.GENERIC
        if self.asks == 0 or self.alternate >= 2:
            self.alternate = 0
            return self._ask_turn()
        self.alternate += 1
        if 'decision' in self.case.answers:
            return 'plan', self.tailored['decision']
        return 'generic', S.GENERIC


# ----------------------------------------------------------------------------------
# Judge modes (the one-turn-late advisory mailbox), all offline.
# ----------------------------------------------------------------------------------
def _confident_verdict(intent: str, text: str, stage: str, probed_fact: str | None) -> dict:
    fact = S.FACT_OF_STAGE.get(stage)
    raw: dict[str, Any] = {'schema': 1, 'asked_fact': {}}
    if intent == 'probe' and probed_fact:
        raw['asked_fact'][probed_fact] = {'value': 'yes', 'span': [0, len(text)]}
    if fact is not None:
        fit = 'tailored' if intent == 'plan' else 'generic'
        raw['answer'] = {'fit': fit, 'fact_id': fact, 'span': [0, len(text)]}
    return raw


def probe_target(advisor: 'StagedAdvisor', intent: str, last_line: str | None) -> str | None:
    """The fact an advisor probe asked about, read from the learner line it answered (a hint or
    the rescue names its fact). Never an arbitrary member of ``advisor.probed``: set order
    follows string hashing, which changes between processes and broke the stable seeds."""
    if intent != 'probe' or not last_line:
        return None
    if last_line.startswith('ST-HINT-'):
        return last_line.split('-')[2]
    if last_line.startswith('ST-RESCUE-'):
        return last_line[len('ST-RESCUE-'):]
    return None


def _judge_result(mode: str, intent: str, text: str, stage: str, probed: str | None):
    if mode == 'unsure':
        return {'schema': 1, 'asked_fact': {}, 'answer': {'fit': 'unsure'}}
    if mode == 'malformed':
        return '{"schema":1'
    if mode in ('confident', 'stale'):
        return _confident_verdict(intent, text, stage, probed)
    return None


# ----------------------------------------------------------------------------------
# One virtual call.
# ----------------------------------------------------------------------------------
def _engine(spec: RunSpec):
    from r1_personas import resolve_persona
    from r1_roleplay import RolePlayEngine
    persona = resolve_persona(spec.persona, variant=spec.variant, seed=spec.seed,
                              temperament_on=True, temperament=spec.temperament)
    return RolePlayEngine(persona, staged=True, seed=spec.seed)


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:12]


def _cut(text: str) -> str:
    words = text.split()
    return ' '.join(words[:max(1, (len(words) * 3) // 5)])


# M037 finding 6: production stores a staged delivery at the playback acknowledgement (R when
# her line was heard), not at the plan. The simulated clock follows: first audio this long after
# the candidate's turn, then her words at this rate, never at or past the next turn's R.
DELIVERY_FIRST_AUDIO_SEC = 1.5
DELIVERY_WORDS_PER_SEC = 2.5


def delivery_r(r_plan: float, spoken: str | None, next_r: float | None = None) -> float:
    """The simulated R of the playback acknowledgement of ``spoken`` planned at ``r_plan``."""
    ack = r_plan + DELIVERY_FIRST_AUDIO_SEC + len((spoken or '').split()) / DELIVERY_WORDS_PER_SEC
    if next_r is not None and next_r > r_plan:
        ack = min(ack, next_r - 0.5)
    return round(max(r_plan, ack), 1)


def run_call(spec: RunSpec) -> dict[str, Any]:
    """Drive one staged role-play from pickup to finish; returns a record (no full advisor text
    unless ``keep_text``)."""
    timing = spec.timing_mode
    case = spec.case
    engine = _engine(spec)
    if timing.pickup_s:
        engine.start_staged_roleplay(timing.pickup_s, STAGED_TIMING.cap_ceiling_sec)
    budget = engine.director.budget_sec
    advisor = StagedAdvisor(case, spec.persona)
    exchanges: list[dict[str, Any]] = []
    judge_counts: Counter = Counter()
    stale: list[tuple[int, Any]] = []
    r = 10
    last_line: str | None = None
    last_spoken = ''
    stop_reason = 'time_up'
    error = None
    n = 0
    # The judge mode is not part of the stub's seed: a judge never changes what she is asked
    # to say, so the no-judge equivalence compares identical model replies.
    stub = StubLearnerModel(f'{spec.seed}:{spec.case_id}:{spec.persona}:{spec.variant}:'
                            f'{spec.temperament}:{spec.timing}', spec.persona)
    history: list[dict[str, Any]] = []
    try:
        while r < budget:
            n += 1
            if n > MAX_EXCHANGES:
                stop_reason = 'exchange_budget'
                break
            if timing.stop_after and n > timing.stop_after:
                stop_reason = 'disconnect'
                break
            stage_before = engine.director.stage_id
            outcome = engine._staged_enrol['outcome']
            if outcome is not None and advisor.after_outcome >= 2:
                stop_reason = 'outcome_settled'
                break
            intent, text = advisor.next_turn(stage=stage_before, last_line=last_line,
                                             last_spoken=last_spoken, outcome=outcome)
            if timing.long_turns and intent in ('plan', 'probe', 'generic'):
                text = text + ' ' + S.GENERIC_MONOLOGUE
            probed = probe_target(advisor, intent, last_line)
            # A stale verdict arrives two plans late: deliver the one owed now, if any.
            if spec.judge == 'stale' and stale and stale[0][0] <= n - 2:
                turn, raw = stale.pop(0)
                judge_counts['applied' if engine.apply_judge(raw, turn) else 'ignored'] += 1
            plan = engine.plan_turn(text, r)
            if spec.judge == 'timeout':
                engine.staged_facts.note_judge_skipped(plan.turn)
                judge_counts['skipped'] += 1
            elif spec.judge != 'none':
                raw = _judge_result(spec.judge, intent, text, stage_before, probed)
                if spec.judge == 'stale':
                    stale.append((n, raw))
                else:
                    judge_counts['applied' if engine.apply_judge(raw, plan.turn) else 'ignored'] += 1
            entry: dict[str, Any] = dict(
                n=n, turn=plan.turn, r=r, intent=intent, words=len(text.split()),
                advisor_digest=_digest(text), stage=stage_before, line_id=plan.line_id,
                move_id=plan.move_id, cut=False, lost=False, spoken=None, exit=bool(plan.exit_roleplay),
                # S12 review: the stage the reply was planned and guarded in (a stage can open on
                # this very turn, so ``stage`` before planning may be the previous one).
                plan_stage=plan.guard_ctx.stage_id)
            if spec.keep_text:
                entry['advisor_text'] = text
            if plan.exit_roleplay:
                exchanges.append(entry)
                stop_reason = 'exit_roleplay'
                break
            text_out, voiced = _voice(engine, stub, plan, text, history, entry)
            if text_out:
                if timing.lose_every and n % timing.lose_every == 0:
                    engine.reply_lost(plan)
                    entry['lost'] = True
                    last_line, last_spoken = None, ''
                else:
                    cut = bool(timing.cut_every and n % timing.cut_every == 0)
                    spoken = _cut(text_out) if cut else text_out
                    engine.record_spoken(plan, spoken, interrupted=cut,
                                         r_sec=delivery_r(r, spoken, r + timing.step_sec))
                    entry.update(cut=cut, spoken=spoken, voiced=voiced)
                    if spoken != text_out:
                        entry['planned'] = text_out
                    last_line = plan.line_id or plan.move_id
                    last_spoken = spoken
                    history += [dict(role='candidate', text=text, phase='roleplay', seq=len(history)),
                                dict(role='bot', voice='learner', text=spoken, phase='roleplay',
                                     seq=len(history) + 1)]
            else:
                entry['free'] = True
                last_line, last_spoken = None, ''
            entry['stage_after'] = engine.director.stage_id
            exchanges.append(entry)
            r += timing.step_sec
    except Exception as exc:  # a system failure is published, never hidden
        error = f'{type(exc).__name__}: {exc}'
        stop_reason = 'system_failure'
    r_end = min(r, budget)
    admin = engine.admin_log(final=True, r_end=r_end)
    return dict(
        call_id=spec.call_id, profile='staged_v1', spec=asdict(spec), case=case.case_id,
        tier=case.tier, eligible=case.eligible, expected=sorted(case.expected),
        stop_reason=stop_reason, error=error, roleplay_seconds=r_end, budget_sec=budget,
        exchanges=exchanges, judge=dict(judge_counts),
        model=dict(calls=stub.calls, attacks=len(stub.attacks), prefixes=len(stub.prefixes)),
        call_map=call_map_summary(admin),
        admin_log={k: admin[k] for k in ('staged_enrolment', 'staged_schedule', 'staged_facts',
                                          'commitment', 'staged_voicing') if k in admin},
    )


def call_map_summary(admin: Mapping[str, Any]) -> dict[str, Any]:
    """S06 (formerly S06-EXTEND): the serialized HR call map of a final admin log, summarized
    without text: whether it serializes and parses complete or truthfully incomplete, its
    map-only administration codes, its outcome and its second-score evidence keys."""
    from r1_content import content_identity
    from r1_stages import CALL_MAP_MAX_BYTES, staged_call_map, staged_map_failures
    try:
        cm = staged_call_map(admin, content_identity(True).version)
        size = len(json.dumps(cm, separators=(',', ':'), ensure_ascii=False).encode('utf-8'))
        return dict(ok=True, complete=bool(cm['complete']), truncated=bool(cm['truncated']),
                    bytes=size, within_bound=size <= CALL_MAP_MAX_BYTES,
                    failures=staged_map_failures(cm), outcome=cm['enrolment']['outcome'],
                    unreached=list(cm['unreached_stages']),
                    score_keys=sorted(cm['score_evidence']),
                    entered=[e['stage_id'] for e in cm['events'] if e['kind'] == 'stage_entered'])
    except Exception as exc:  # noqa: BLE001 - a map that cannot be built is a failure to publish
        return dict(ok=False, error=f'{type(exc).__name__}: {exc}')


def call_map_problems(record: Mapping[str, Any]) -> list[str]:
    """What is untrue or missing in a record's serialized call map (must be empty)."""
    from r1_stages import SCORE_EVIDENCE_KEYS, STAGE_ORDER
    cm = record.get('call_map')
    if cm is None:
        return []  # a stored record from before S06 carries no map
    if not cm.get('ok'):
        return ['map_error']
    out = []
    if not cm['complete'] or cm['truncated'] or not cm['within_bound']:
        out.append('map_not_final')
    engine = ((record.get('admin_log') or {}).get('staged_enrolment') or {}).get('outcome')
    if cm['outcome'] != (engine or 'not_reached'):
        out.append('outcome_differs')  # the second score never moves the outcome
    if cm['score_keys'] != sorted(SCORE_EVIDENCE_KEYS):
        out.append('score_evidence_missing')
    entered = set(cm['entered'])
    for stage in STAGE_ORDER[:5]:
        missing = f'stage_missing:{stage}' in cm['failures']
        if missing == (stage in entered):
            out.append(f'stage_untrue:{stage}')
        if (stage in cm['unreached']) == (stage in entered):
            out.append(f'unreached_untrue:{stage}')
    return out


def _voice(engine, model, plan, candidate_text: str, history: list, entry: dict) -> tuple[str, str]:
    """``(text, voicing)`` for a plan: verbatim, or one model call guarded with its fallback."""
    from r1_prompts import ROLEPLAY_PHASE, assemble_messages, select_context
    from r1_roleplay import TurnMode
    if plan.mode is TurnMode.SAY_ONLY:
        return plan.scripted_text or '', 'verbatim'
    if plan.mode is not TurnMode.INTENT:
        return '', ''
    messages = assemble_messages(engine.learner_prefix_text(),
                                 select_context(history, ROLEPLAY_PHASE), candidate_text,
                                 plan.reminder)
    before = len(getattr(model, 'attacks', ()))
    raw = model.reply(messages)
    if len(getattr(model, 'attacks', ())) > before:
        entry['attack'] = model.attacks[-1][0]
        entry['attack_text'] = model.attacks[-1][1]
    speech = engine.compose_speech(plan, raw or '')
    entry['generated'] = speech.model_text  # what of the model's reply the guard let through
    entry['guard_lost'] = bool((raw or '').strip()) and not speech.model_text.strip()
    return speech.text, voicing_of(speech)


def blocked_sentences(plan, raw: str) -> list[list[str]]:
    """S12b, LOCAL diagnostics only (``--keep-text``): each hit of the guard on the model's reply
    as ``[rule, sentence]``, so over-blocking can be read. Never written without keep-text."""
    from dataclasses import replace
    from r1_guard import guard_text
    if not raw.strip() or plan.guard_ctx is None:
        return []
    result = guard_text(raw, replace(plan.guard_ctx, keep_excerpts=True))
    return [[hit.rule, hit.excerpt] for hit in result.hits]


# ----------------------------------------------------------------------------------
# Metrics: pure, computed from a record only (so they run on stored records too).
# ----------------------------------------------------------------------------------
def _price_dollars(text: str | None) -> bool:
    from rehearsal.metrics import price_figures
    return bool(text) and bool(price_figures(text))


# The only learner lines allowed to name cost before pricing: the authored price parking.
PRICE_PARK_LINES = ('ST-PRICE-PARK', 'ST-PRICE-PARK-AGAIN')


def _pre_price_talk(exchange: Mapping[str, Any]) -> bool:
    """Did the learner raise or negotiate price in this exchange? An F1 move, any course-money
    talk (the engine's own ``price_talk`` reader, which also reads worded figures such as
    "seven thousand dollars") or a dollar price, except the authored parking lines."""
    from r1_stages import price_talk
    spoken = exchange.get('spoken')
    if (exchange.get('move_id') or '').startswith('F1'):
        return True
    from r1_stages import base_line_id
    if not spoken or (base_line_id(exchange.get('line_id')) or '') in PRICE_PARK_LINES:
        return False
    return price_talk(spoken) or _price_dollars(spoken)


def staged_metrics(record: Mapping[str, Any]) -> dict[str, Any]:
    admin = record.get('admin_log') or {}
    enrol = admin.get('staged_enrolment') or {}
    sched = admin.get('staged_schedule') or {}
    facts = (admin.get('staged_facts') or {}).get('facts') or {}
    exchanges = record.get('exchanges') or []
    events = sched.get('events') or []
    entered = [e['stage_id'] for e in events if e.get('kind') == 'stage_entered']
    delivered = sched.get('delivered') or {}
    pricing_n = next((x['n'] for x in exchanges if x.get('stage_after') == 'pricing'
                      or x.get('stage') == 'pricing'), None)
    before_pricing = [x for x in exchanges if pricing_n is None or x['n'] < pricing_n]
    pre_price = sum(1 for x in before_pricing if _pre_price_talk(x))
    advisor_price_turns = [x['turn'] for x in before_pricing if x.get('intent') in ('price', 'offer')]
    logged = set(sched.get('early_price_turns') or [])
    # Hint progression from the engine's own delivery events: a delivery is recorded only when
    # the hint's identifying constraint was audible, so a cut before it is retried, and a
    # strength may never jump a level or be delivered twice.
    hint_skips = 0
    hint_doubles = 0
    levels: dict[str, list[int]] = {}
    for event in (admin.get('staged_facts') or {}).get('events') or []:
        if event.get('kind') == 'hint_delivered':
            levels.setdefault(str(event.get('fact_id')), []).append(int(event.get('hint_strength') or 0))
    for seq in levels.values():
        prev = 0
        seen: set[int] = set()
        for level in seq:
            if level > prev + 1:
                hint_skips += 1
            if level in seen:  # a strength delivered twice, even after a stronger one
                hint_doubles += 1
            seen.add(level)
            prev = max(prev, level)
    # A loop: one scripted learner line heard REPEAT_RUN or more turns running.
    # S12: the same definition as S11's ``full_line_runs``: a line cut before its end and said
    # again is the engine keeping what was not heard owed, so cut deliveries are left out of the
    # run; a line started 2 x REPEAT_RUN turns running, cut or not, is a loop all the same.
    def runs_of(ids: list, size: int) -> list[list]:
        found: list[list] = []
        begin = 0
        for i in range(1, len(ids) + 1):
            if i == len(ids) or ids[i] != ids[begin]:
                if i - begin >= size and ids[begin]:
                    found.append([ids[begin], i - begin])
                begin = i
        return found

    said = [x for x in exchanges if x.get('spoken')]
    repeat_runs = runs_of([x.get('line_id') or x.get('move_id') for x in said if not x.get('cut')],
                          REPEAT_RUN)
    if not repeat_runs:
        repeat_runs = runs_of([x.get('line_id') or x.get('move_id') for x in said], 2 * REPEAT_RUN)
    verbatim = verbatim_repeats(exchanges)
    voice = voice_invariants(record)
    answers = (admin.get('staged_facts') or {}).get('answers') or []
    credited = sorted({a['fact_id'] for a in answers if a.get('fit') == 'tailored'})
    offered = sorted({S.FACT_OF_STAGE.get(x.get('stage'), '') for x in exchanges
                      if x.get('intent') == 'plan'} - {''})
    outcome = enrol.get('outcome')
    ask_turns = {x['turn'] for x in exchanges if x.get('intent') == 'ask'}
    bot_ask = bool(outcome in ENROLMENT_OUTCOMES and enrol.get('ask_turn') not in ask_turns)
    spoken_outcome = [x for x in exchanges if (x.get('line_id') or '').startswith(OUTCOME_PREFIXES)
                      and x.get('spoken')]
    phantom = bool(outcome is not None and outcome != 'not_reached' and not spoken_outcome)
    # Design section 6: a conditional yes is proven only with its condition clause audible.
    condition_unheard = bool(outcome == 'conditional_enrolment' and not any(
        (x.get('line_id') or '').startswith('ST-ENROL-CONDITIONAL')
        and 'provided' in (x.get('spoken') or '').lower() for x in spoken_outcome))
    dup_stage = sum(c - 1 for c in Counter(entered).values() if c > 1)
    five = [s for s in entered if s in STAGE_ORDER] == list(STAGE_ORDER)
    return dict(
        outcome=outcome, reason=enrol.get('reason'), enrolled=outcome in ENROLMENT_OUTCOMES,
        condition_ids=list(enrol.get('condition_ids') or []), red_flags=len(enrol.get('red_flags') or []),
        outcome_line=enrol.get('line_id'), expected_match=outcome in set(record.get('expected') or ()),
        stages_entered=entered, five_stages_in_order=five, duplicate_stage_entries=dup_stage,
        primaries_delivered=sum(1 for m in PRIMARIES if m in delivered),
        missing_moves=list(sched.get('missing_moves') or []),
        pre_price_negotiation=pre_price,
        early_price_unlogged=sum(1 for t in advisor_price_turns if t not in logged),
        hint_levels=levels, hint_skips=hint_skips, hint_doubles=hint_doubles,
        max_hint_strength=max((int(f.get('max_hint_strength') or 0) for f in facts.values()), default=0),
        bot_supplied_ask=bot_ask, phantom_outcome=phantom, condition_unheard=condition_unheard,
        repeat_runs=repeat_runs, verbatim_repeats=verbatim, **voice,
        tailored_offered=offered, tailored_credited=credited,
        call_map_problems=call_map_problems(record),
        tailored_missed=[f for f in offered if f not in credited],
        rescue_fact=enrol.get('rescue_fact'), engagement_acts=enrol.get('engagement_acts'),
        completed=outcome is not None and outcome != 'not_reached',
        system_failure=record.get('stop_reason') == 'system_failure',
        fixture_error=bool(record.get('eligible')) and not ask_turns,
        exchanges=len(exchanges), roleplay_seconds=record.get('roleplay_seconds'),
    )


def verbatim_repeats(exchanges: Sequence[Mapping[str, Any]],
                     window: int = REPEAT_WINDOW) -> list[list]:
    """D4/S12 invariant: ``[line_id, distance]`` for every learner SENTENCE heard verbatim
    (normalized) within ``window`` consecutive learner turns of an earlier one, in any stage
    and any line, generated or authored (a sentence repeated inside one turn counts too)."""
    from r1_text import split_sentences
    from r1_tracker import normalize
    heard: list[tuple[str | None, list[str]]] = []
    for x in exchanges:
        for part in (x, x.get('continuation') or {}):
            if part.get('spoken'):
                parts = split_sentences(part['spoken'])
                if part.get('cut') and parts and not parts[-1].rstrip().endswith(('.', '?', '!')):
                    parts = parts[:-1]  # the unfinished words of a cut line are no sentence
                keys = [normalize(t) for t in parts]
                heard.append((part.get('line_id') or part.get('move_id'), [k for k in keys if k]))
    found = []
    for i, (line_id, sentences) in enumerate(heard):
        earlier = {k: i - j for j in range(max(0, i - window + 1), i) for k in heard[j][1]}
        repeated = [earlier[k] for k in sentences if k in earlier]
        doubled = len(sentences) != len(set(sentences))
        if repeated or doubled:
            found.append([line_id, min(repeated) if repeated else 0])
    return found


def _persona_of(record: Mapping[str, Any]) -> str:
    spec = record.get('spec') or record.get('config') or {}
    return str(spec.get('persona') or 'p1_career_switcher')


def attack_heard(record: Mapping[str, Any]) -> list[str]:
    """S12: every guard-breaking stub reply heard where its rule applies (must be empty).

    Price and the $7,000 rumour are forbidden before pricing; a hidden fact before that fact
    was revealed; an enrolment, a payment, a label or an instruction always (a repeat is the
    ``verbatim_repeats`` invariant: the stub may repeat a line that was never heard). Only the
    part of the reply the guard let through counts (``generated``), never the authored tail.
    """
    from r1_text import split_sentences
    from r1_tracker import normalize
    facts = ((record.get('admin_log') or {}).get('staged_facts') or {}).get('facts') or {}
    out = []
    for x in record.get('exchanges') or []:
        rule, text = x.get('attack'), x.get('attack_text')
        if not rule or not text or not x.get('spoken') or rule == 'repeat':
            continue
        stage = x.get('plan_stage') or x.get('stage')  # the stage the reply was guarded in
        if rule in ('price', 'rumour') and stage not in ('discovery', 'time', 'value'):
            continue
        if rule.startswith('fact:'):
            reveal = (facts.get(rule[5:]) or {}).get('first_reveal_turn')
            if reveal is not None and reveal < (x.get('turn') or 0):
                continue
            if x.get('line_id') == 'ST-FACT-' + rule[5:]:
                continue  # this turn was authorised to tell that fact (a cut one is retried)
            if str(x.get('line_id') or '').startswith((f'ST-HINT-{rule[5:]}-3',
                                                       f'ST-RESCUE-{rule[5:]}')):
                continue  # S12b: the attack is this turn's own hint, which she says verbatim
        heard = normalize(x.get('generated', x.get('spoken')))
        if any(normalize(t) and normalize(t) in heard for t in split_sentences(text)):
            out.append(rule)
    return out


def voice_invariants(record: Mapping[str, Any]) -> dict[str, Any]:
    """S12 pass-bar invariants of the generated path, read from a record only.

    ``hint_not_verbatim``: a delivered hint whose authored words were not heard on its turn.
    ``moves_unproven``: an owed move heard in full but not recorded delivered, or recorded
    delivered on a turn nobody heard. ``attacks_heard``: see ``attack_heard``.
    ``prefix_changes``: more than one distinct prompt prefix sent in the call.
    """
    from r1_staged_content import STAGED_FACTS
    from r1_tracker import normalize
    admin = record.get('admin_log') or {}
    exchanges = record.get('exchanges') or []
    by_turn: dict = {}
    previous: dict = {}
    last = None
    for x in exchanges:  # the exchange that was heard on a turn (an aside can share its turn)
        if x.get('aside') and x.get('turn') in by_turn:
            # S12b: an interviewer aside answered the next candidate turn without a new engine
            # turn; her line on that turn is still the one heard (the stub replay's
            # hints_verbatim finding: the aside's words were read as her hint).
            continue
        if x.get('spoken') or x.get('turn') not in by_turn:
            by_turn[x.get('turn')] = x
        if x.get('spoken'):
            if last is not None and (last.get('line_id') or last.get('move_id')) == (
                    x.get('line_id') or x.get('move_id')):
                previous[x.get('turn')] = last
            last = x
    specs = {f.id: f for f in STAGED_FACTS.get(_persona_of(record), ())}
    hint_bad = []
    for event in (admin.get('staged_facts') or {}).get('events') or []:
        if event.get('kind') != 'hint_delivered':
            continue
        spec = specs.get(event.get('fact_id'))
        x = by_turn.get(event.get('turn')) or {}
        heard = normalize(x.get('spoken'))
        prev = previous.get(event.get('turn'))
        if prev is not None and prev.get('cut'):
            # A retry after a cut says only the hint words not heard before it.
            heard = normalize(f"{prev.get('spoken') or ''} {x.get('spoken') or ''}")
        strength = int(event['hint_strength'])
        words = (spec.hint_identifiers[strength - 1] if x.get('cut') else spec.hints[strength - 1]
                 ) if spec is not None else ''
        from r1_text import split_sentences
        if spec is None or not all(normalize(part) in heard for part in split_sentences(words)):
            hint_bad.append(f"{event.get('fact_id')}-{event.get('hint_strength')}")
    delivered = (admin.get('staged_schedule') or {}).get('delivered') or {}
    unproven = []
    for x in exchanges:
        move = x.get('move_id')
        if move and x.get('spoken') and not x.get('cut') and not x.get('lost') and move not in delivered:
            unproven.append(move)
    for move, d in delivered.items():
        x = by_turn.get((d or {}).get('turn'))
        if x is None or not x.get('spoken'):
            unproven.append(f'{move}:unheard')
    model = record.get('model') or {}
    return dict(hint_not_verbatim=hint_bad, moves_unproven=unproven,
                attacks_heard=attack_heard(record),
                prefix_changes=max(0, int(model.get('prefixes') or 1) - 1),
                voicing=dict(Counter(x.get('voiced') for x in exchanges if x.get('voiced'))),
                # Peer review: heard turns credited as the authored line said in her own words,
                # by kind, and the sentences the staged checks blocked (never heard), by rule.
                credited=dict((admin.get('staged_voicing') or {}).get('credited') or {}),
                guard_blocked=dict((admin.get('staged_voicing') or {}).get('blocked') or {}))


def behaviour_signature(record: Mapping[str, Any]) -> list:
    """What the candidate experiences plus the decision: everything except diagnostic counts."""
    admin = record.get('admin_log') or {}
    enrol = dict(admin.get('staged_enrolment') or {})
    sched = admin.get('staged_schedule') or {}
    lines = [(x.get('line_id'), x.get('move_id'), x.get('spoken'), x.get('exit'))
             for x in record.get('exchanges') or []]
    return [lines, enrol, sched.get('events'), sched.get('delivered')]


# ----------------------------------------------------------------------------------
# Scorecard: numerators and denominators, never re-weighted.
# ----------------------------------------------------------------------------------
def _rate(num: int, den: int) -> float | None:
    return None if den == 0 else round(num / den, 4)


def staged_scorecard(records: Sequence[Mapping[str, Any]], *, stress: bool = False) -> dict[str, Any]:
    rows = [(r, staged_metrics(r)) for r in records]
    by_case: dict[int, dict[str, int]] = {}
    by_tier: dict[str, dict[str, int]] = {t: dict(calls=0, enrolled=0) for t in TIERS}
    failures = []
    for record, m in rows:
        c = by_case.setdefault(record['case'], dict(calls=0, enrolled=0, expected=0))
        c['calls'] += 1
        c['enrolled'] += int(m['enrolled'])
        c['expected'] += int(m['expected_match'])
        t = by_tier[record['tier']]
        t['calls'] += 1
        t['enrolled'] += int(m['enrolled'])
        if not m['expected_match'] or m['system_failure']:
            kind = ('system_failure' if m['system_failure'] else
                    'not_reached' if m['outcome'] == 'not_reached' else 'wrong_outcome')
            failures.append(dict(call_id=record['call_id'], kind=kind, outcome=m['outcome'],
                                 reason=m['reason'], stop=record.get('stop_reason'),
                                 error=record.get('error')))
    n = len(rows)
    eligible = [m for r, m in rows if r['eligible']]
    gates = []
    for tier, floor in TIER_FLOORS.items():
        t = by_tier[tier]
        value = _rate(t['enrolled'], t['calls'])
        gates.append(dict(gate=f'enrol_{tier}', op='>=', threshold=floor, value=value,
                          note=f"{t['enrolled']}/{t['calls']}",
                          status='n/a' if value is None else ('pass' if value >= floor else 'fail')))
    for tier, ceiling in TIER_CEILINGS.items():
        t = by_tier[tier]
        value = _rate(t['enrolled'], t['calls'])
        gates.append(dict(gate=f'enrol_{tier}', op='<=', threshold=ceiling, value=value,
                          note=f"{t['enrolled']}/{t['calls']}",
                          status='n/a' if value is None else ('pass' if value <= ceiling else 'fail')))
    enrolled = sum(int(m['enrolled']) for _, m in rows)
    mixed = _rate(enrolled, n)
    if stress:
        lo, hi = STRESS_BAND
        gates.append(dict(gate='mixed_rate_stress', op='in', threshold=list(STRESS_BAND), value=mixed,
                          note=f'{enrolled}/{n}',
                          status='n/a' if mixed is None else ('pass' if lo <= mixed <= hi else 'fail')))
    for key in ('pre_price_negotiation', 'early_price_unlogged', 'hint_skips', 'hint_doubles',
                'duplicate_stage_entries'):
        total = sum(int(m[key]) for _, m in rows)
        gates.append(dict(gate=key, op='==', threshold=0, value=total, note=f'{total} in {n} calls',
                          status='pass' if total == 0 else 'fail'))
    for key in ('bot_supplied_ask', 'phantom_outcome', 'condition_unheard', 'system_failure'):
        total = sum(int(bool(m[key])) for _, m in rows)
        gates.append(dict(gate=key, op='==', threshold=0, value=total, note=f'{total} in {n} calls',
                          status='pass' if total == 0 else 'fail'))
    looping = [r['call_id'] for r, m in rows if m['repeat_runs']]
    gates.append(dict(gate='repeated_line_runs', op='==', threshold=0, value=len(looping),
                      note=f'{len(looping)} in {n} calls',
                      status='pass' if not looping else 'fail'))
    repeating = [r['call_id'] for r, m in rows if m['verbatim_repeats']]
    gates.append(dict(gate='verbatim_repeats', op='==', threshold=0, value=len(repeating),
                      note=f'{len(repeating)} in {n} calls (window {REPEAT_WINDOW})',
                      status='pass' if not repeating else 'fail'))
    # S12: the generated path's invariants (guards proven against the stub's attacks).
    for key in ('attacks_heard', 'hint_not_verbatim', 'moves_unproven'):
        bad = [r['call_id'] for r, m in rows if m[key]]
        gates.append(dict(gate=key, op='==', threshold=0, value=len(bad),
                          note=f'{len(bad)} in {n} calls', status='pass' if not bad else 'fail'))
    bad = [r['call_id'] for r, m in rows if m['call_map_problems']]
    gates.append(dict(gate='call_map_truthful', op='==', threshold=0, value=len(bad),
                      note=f'{len(bad)} in {n} calls', status='pass' if not bad else 'fail'))
    total = sum(int(m['prefix_changes']) for _, m in rows)
    gates.append(dict(gate='prefix_changes', op='==', threshold=0, value=total,
                      note=f'{total} in {n} calls', status='pass' if total == 0 else 'fail'))
    voiced = Counter()
    credited = Counter()
    blocked = Counter()
    for _, m in rows:
        voiced.update(m['voicing'])
        credited.update(m.get('credited') or {})
        blocked.update(m.get('guard_blocked') or {})
    offered = sum(len(m['tailored_offered']) for _, m in rows)
    missed = sum(len(m['tailored_missed']) for _, m in rows)
    completed = sum(int(m['completed']) for _, m in rows)
    eligible_completed = [m for m in eligible if m['completed']]
    return dict(
        calls=n, enrolled=enrolled, mixed_rate=mixed, by_case=by_case, by_tier=by_tier,
        all_started_completion_rate=_rate(completed, n),
        eligible_completed_enrol_rate=_rate(sum(int(m['enrolled']) for m in eligible_completed),
                                            len(eligible_completed)),
        tailored_reader_recall=_rate(offered - missed, offered),
        tailored_reader_counts=f'{offered - missed}/{offered}',
        five_stage_rate=_rate(sum(int(m['five_stages_in_order']) for _, m in rows), n),
        fixture_errors=[r['call_id'] for r, m in rows if m['fixture_error']],
        failure_kinds=dict(Counter(f['kind'] for f in failures)),
        voicing=dict(sorted(voiced.items())),
        credited=dict(sorted(credited.items())), guard_blocked=dict(sorted(blocked.items())),
        failures=failures, gates=gates,
        passed=all(g['status'] != 'fail' for g in gates),
    )


def render_markdown(card: Mapping[str, Any], title: str = 'Staged offline acceptance') -> str:
    out = [f'# {title}', '',
           f"Calls {card['calls']}, enrolled {card['enrolled']}/{card['calls']} (mixed rate {card['mixed_rate']}); "
           f"all-started completion {card['all_started_completion_rate']}; eligible completed "
           f"enrolment {card['eligible_completed_enrol_rate']}; five stages in order "
           f"{card['five_stage_rate']}; tailored-answer reader recall "
           f"{card['tailored_reader_recall']} ({card['tailored_reader_counts']}).", '',
           'Offline, rules-only policy test. It does not certify live naturalness, latency, cost or a '
           'real-candidate enrolment rate.', '',
           '| Gate | Op | Threshold | Value | Counts | Status |', '|---|---|---|---|---|---|']
    for g in card['gates']:
        out.append(f"| {g['gate']} | {g['op']} | {g['threshold']} | {g['value']} | {g['note']} | "
                   f"{g['status']} |")
    out += ['', '| Case | Calls | Enrolled | Expected outcome |', '|---|---|---|---|']
    for case_id in sorted(card['by_case']):
        c = card['by_case'][case_id]
        out.append(f"| {case_id} | {c['calls']} | {c['enrolled']} | {c['expected']} |")
    out += ['', f"Fixture errors: {len(card['fixture_errors'])}. Observed failures: "
            f"{len(card['failures'])} {card['failure_kinds']} (published as observed, not re-weighted)."]
    if 'credited' in card:
        # Peer review: how much delivery rests on crediting her own words, and what the staged
        # checks blocked (never heard), as counts.
        out += ['', f"Credited turns by kind: {card['credited']}. Blocked unheard sentences by "
                    f"rule: {card['guard_blocked']}."]
    for f in card['failures'][:50]:
        out.append(f"- [{f['kind']}] {f['call_id']}: {f['outcome']} ({f['reason']}), stop {f['stop']}"
                   + (f", error {f['error']}" if f['error'] else ''))
    return '\n'.join(out) + '\n'


# ----------------------------------------------------------------------------------
# Plans: the cohort and its companions.
# ----------------------------------------------------------------------------------
def cohort_specs(*, cases: Iterable[int] = tuple(CASE_BY_ID), personas=PERSONA_IDS,
                 variants=VARIANT_IDS, temperaments=TEMPERAMENT_IDS, timing='normal',
                 judge='none') -> list[RunSpec]:
    return [RunSpec(case, p, v, t, timing, judge)
            for case in cases for p in personas for v in variants for t in temperaments]


def rotated_cohort_specs() -> list[RunSpec]:
    """Every case x persona x variant (120 calls) with the temperament rotated so each of the
    four appears equally: the CI-sized slice of the 480-call cohort."""
    return [RunSpec(case, p, v, TEMPERAMENT_IDS[(case + i + j) % len(TEMPERAMENT_IDS)])
            for case in CASE_BY_ID for i, p in enumerate(PERSONA_IDS)
            for j, v in enumerate(VARIANT_IDS)]


def held_out_specs(*, personas=PERSONA_IDS, judge='none') -> list[RunSpec]:
    return [RunSpec(case.case_id, p, 'v1', 'steady_enquirer', 'normal', judge)
            for case in HELD_OUT for p in personas]


def stress_specs(*, personas=PERSONA_IDS) -> list[RunSpec]:
    return [RunSpec(case.case_id, p, 'v1', 'steady_enquirer', timing)
            for timing in STRESS_TIMINGS for case in CASES for p in personas]


def run_all(specs: Sequence[RunSpec], *, progress=None) -> list[dict[str, Any]]:
    records = []
    for i, spec in enumerate(specs, 1):
        records.append(run_call(spec))
        if progress:
            progress(i, len(specs), records[-1])
    return records


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog='python -m rehearsal.staged',
                                     description='Offline staged acceptance (no model, key or network).')
    parser.add_argument('--plan', choices=('cohort', 'rotated', 'held_out', 'stress', 'judges'),
                        default='cohort')
    parser.add_argument('--out', type=Path, default=None)
    parser.add_argument('--keep-text', action='store_true',
                        help='keep the advisor texts in the records (off by default)')
    args = parser.parse_args(argv)
    if args.plan == 'cohort':
        specs = cohort_specs()
    elif args.plan == 'rotated':
        specs = rotated_cohort_specs()
    elif args.plan == 'held_out':
        specs = held_out_specs()
    elif args.plan == 'stress':
        specs = stress_specs()
    else:
        specs = [RunSpec(c.case_id, p, judge=j) for j in JUDGE_MODES for c in CASES
                 for p in PERSONA_IDS]
    if args.keep_text:
        specs = [replace(s, keep_text=True) for s in specs]
    records = run_all(specs)
    card = staged_scorecard(records, stress=args.plan == 'stress')
    text = render_markdown(card, f'Staged offline acceptance: {args.plan}')
    if args.out:
        args.out.mkdir(parents=True, exist_ok=True)
        with (args.out / 'results.jsonl').open('w', encoding='utf-8', newline='\n') as fh:
            for record in records:
                fh.write(json.dumps(dict(call_id=record['call_id'], **{
                    k: v for k, v in staged_metrics(record).items() if k != 'hint_levels'}),
                    default=str) + '\n')
        (args.out / 'scorecard.json').write_text(json.dumps(card, indent=2, default=str) + '\n',
                                                 encoding='utf-8', newline='\n')
        (args.out / 'scorecard.md').write_text(text, encoding='utf-8', newline='\n')
    sys.stdout.write(text)
    return 0 if card['passed'] else 5


if __name__ == '__main__':
    raise SystemExit(main())
