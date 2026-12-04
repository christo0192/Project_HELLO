"""R1 role-play engine: the single integration surface for the learner's content.

One ``RolePlayEngine`` per interview ties together the owed-move scheduler, the
disclosure gate and coverage tracker, the earned-close logic and the output guard.  The
session (``r1_session``, a follow-up change) owns phases, clocks, I/O and the LLM; the
engine only DECIDES, deterministically, what the learner does on each candidate turn:

    plan = engine.plan_turn(candidate_text, r_sec, turn_index=..., candidate_seconds=...)

``plan.mode`` is one of

``SAY_ONLY``
    Speak ``plan.scripted_text`` verbatim and call no LLM: the graded commitment line (STRONG,
    MEDIUM with its call slot, or the WEAK resolution), the close-attempt stall, or
    (``plan.aside``) the interviewer's one-off L-ASIDE-COACH or L-ASIDE-END (``plan.line_id``),
    which the session speaks in the ASIDE phase with ``plan.voice == "interviewer"`` and which
    is excluded from evidence (plan 5.10).  The WEAK line is spoken at most once per session
    (``r1_negotiation``).
``INTENT``
    R1-Q option B, intent-voiced moves.  The worker decides WHAT the learner raises (an owed
    objection, an early-farewell redirect, the time cue, and, from the negotiation, a stall
    reason, the e-mail yes, one question about the call) and the model voices it in context,
    in the same single call: it reacts to the advisor first and then raises
    ``plan.intent.brief`` in its own words.  Delivery is proven by ``plan.intent.markers`` in
    the text that was played.  If the model's reply misses them, ``intent_tail`` returns a
    scripted variant (``plan.intent.fallbacks``, vetted by the repetition check) that the
    session appends, so an owed move is never lost to the model (a reply that already asked
    a question gets no second negotiation question: that line then waits).
    ``compose_speech`` builds the final text for callers that do not stream.  The 19:00 stall
    is an INTENT without markers: one short model reaction, then the scripted WEAK line, always.
``LLM_REPLY``
    A free, constrained reply using ``plan.reminder`` (a HINT for a first probe, the DEEP
    need's facts only on the turn that asks about a released topic, and now and then one
    curiosity topic), screened sentence by sentence by ``plan.guard_ctx``.
``EXIT``
    The candidate said goodbye again, or (``"end_confirmed"`` in ``plan.reasons``) confirmed an
    out-of-role request to stop before R = 14:00 with no commitment on record: the session moves
    to ROLEPLAY_EXIT and the interviewer's normal wrap-up follows (owner decision 2026-10-29).  An
    early end is scored only when the normal fidelity checks pass (``fidelity``: R reached 10:00,
    every family delivered, and the rest).  From 14:00, or with a commitment on record, an end
    request is a farewell on the close ladder instead.  ``"wrap_offer_accepted"``: the candidate
    said yes to the interviewer's offer to wrap up (M2, below).  Owner decision 2026-10-30: the
    session may hand ``plan_turn`` the end-intent model's verdict (``end_intent``), which can only
    raise the lexical reading ("wrap up the interview", "kindly end the interview", "end the inter
    view"), and a settled bare yes ("Yes.", "Haan ji.") answers L-ASIDE-END (``confirmed_yes``).

The wrap-up offer (owner and manager decisions of 2026-11-03, M2): the role-play no longer ends by
itself once the commitment is resolved.  From R = 14:00, when the commitment is resolved or the
call is going nowhere, the interviewer OFFERS to wrap up (``plan.aside`` with ``plan.line_id``
L-ASIDE-WRAP), only at a natural pause: a candidate turn that asks, digs and pitches nothing and
does not answer a question of the learner's, or (``wrap_offer_at_pause``) a quiet after her line.
At most ``WRAP_OFFER_LIMIT`` offers, none for ``WRAP_OFFER_COOLDOWN_SEC`` after a no, none from
``WRAP_OFFER_UNTIL_R_SEC``.  The next turn answers it: a yes is the EXIT (``wrap_offer_accepted``),
a no gets L-ASIDE-WRAP-RESUME and the role-play goes on, and talk to the learner is a no that she
answers.  The hard end at 20:00 stays the session's (with the learner's L-TIME-UP before L-EXIT).

Repetition control (R1-Q): ``record_spoken`` feeds every sentence the learner actually
played into a ``SpokenMemory``; each plan's guard context carries a snapshot (``said``), so
the output guard drops a sentence the learner already said (a ``repeat`` hit: hygiene, never
posted).  The thinking filler and the guard fallback are 3-variant rotations seeded by the
attempt id (``filler_text``, ``GuardContext.variant``), and so are the scripted variants of
every intent.

Negotiation (R1-Q): ``self.negotiation`` (``r1_negotiation``) remembers what the advisor put on
the table (prices, callbacks, an e-mail offer, check-ins), which of the learner's stall reasons
(timing, money, decision maker) were raised and which the advisor handled.  An ask before the
close window is met with the next unused reason (or the owed F4 move, or any forced move; timing
and the decision maker are the F4 pair's own reasons and are never voiced early as well); an
ask inside the window is graded with the handled reasons as evidence.  The price counter
follows the advisor's actual answer, the anchor reacts to a price already on the table, and the
wrap turn reacts to the number on the table.  Once a scripted commitment line is on record, the
guard's commitment cap is that level, so the learner can confirm the call it booked.

Nothing here can change a phase, a grade or the schedule from candidate or model text
beyond the deterministic rules: the LLM has no tools, the judge's JSON is whitelisted,
and farewell/ask detection is lexical.  An intent's brief is worker-authored and never holds
candidate text.  The engine never stores candidate text; its logs hold turn indices, counts
and booleans only.

Integration sketch for ``r1_session`` (the follow-up change; one call per final candidate
transcript in ROLEPLAY, with ``r_sec`` read from the phase machine's role-play clock)::

    engine = RolePlayEngine(resolve_persona(pid, variant=v, seed=attempt_id,
                                            avoid_first_name=first_name,
                                            temperament_on=flag_on(FLAG_TEMPERAMENT)),
                            candidate_first_name=first_name, seed=attempt_id)
    plan = engine.plan_turn(text, machine.roleplay_elapsed, turn_index=i,
                            backchannel=is_acknowledgement_turn(text),
                            repair=is_repair_turn(text),
                            answers_nothing=is_backchannel_turn(text))
    (after a barge-in cut the learner's line: an owed move it did not deliver waits one turn
     while the plan has a turn to spare, a lone acknowledgement only gets her point finished and
     a "Sorry?" gets it again, and a graded commitment line she did not finish is said again;
     see ``record_spoken``.  A reply cancelled before any audio is reported with
     ``engine.reply_lost(plan)``)
    if plan.exit_roleplay:            -> machine.transition(ROLEPLAY_EXIT), L-EXIT, the wrap-up
    elif plan.aside:                  -> ASIDE phase, say(plan.scripted_text), back to ROLEPLAY
    elif plan.mode is SAY_ONLY:       -> raise StopResponse; say(plan.scripted_text)
    else (INTENT or LLM_REPLY):       -> add plan.reminder as the ephemeral system message;
                                         llm_node streams through engine.stream_guard(plan);
                                         for an INTENT, once the stream ended, append
                                         engine.intent_tail(plan, <what was streamed>)
    afterwards: engine.record_spoken(plan, spoken_text, interrupted=...),
                messages = engine.judge_messages(text, learner_last, turn=plan.turn)
                ... later, off the speech path (possibly after the NEXT plan_turn):
                engine.apply_judge(shadow_judge_output, plan.turn)  (the turn it judged)
    at the end: post engine.admin_log(final=True, r_end=...) and persist
                ``interview_round_attempts.content_sha`` = ``r1_content.CONTENT_SHA256``.
"""
from __future__ import annotations

import copy
import os
import re
from dataclasses import dataclass, replace
from enum import Enum
from typing import Any, Iterable

from r1_commitment import (
    Ask,
    CALLBACK_FALLBACK_SLOT,
    CALLBACK_OWN_SLOTS,
    COMMIT_STALL_R_SEC,
    strong_gaps,
    UPGRADE_LINE,
    THIN_ADVISOR_MEAN_WORDS,
    THIN_MIN_TURNS,
    AskKind,
    CommitmentEvidence,
    Level,
    callback_line,
    classify_learner_commitment,
    commitment_line,
    ask_acts,
    deferred_enrol_ask,
    detect_ask,
    enrol_ask_in,
    grade,
    real_enrol_ask,
)
from r1_content import CONTENT_SHA256, CONTENT_VERSION
from r1_guard import (
    COURSE_FACT,
    ONE_MENTION_PHASES,
    QUESTION_DIET_WINDOW,
    REPEAT,
    GuardContext,
    GuardLedger,
    GuardResult,
    StreamGuard,
    advisor_terms_in,
    advisor_text_of,
    asks_whats_included,
    compares_with_anchor,
    course_length_unsaid,
    durations_said,
    echoed_need_topics,
    guard_text,
    has_concession,
    hours_said,
    offers_choice,
    topics_raised,
)
from r1_negotiation import (
    ANCHOR_STATED_CONFLICT,
    ANCHOR_USD,
    COMMIT_REACTION_BRIEF,
    COMMIT_REACTION_BRIEF_V2,
    CONDITION_CLAUSES,
    CONDITION_FAMILY_CLAUSES,
    CONFLICT_RISE,
    CONFLICT_WEBSITE,
    IMPLAUSIBLE_FREE,
    IMPLAUSIBLE_LOW,
    IMPLAUSIBLE_NET_USD,
    KIND_COMMIT,
    KIND_SIGNAL,
    KIND_STALL,
    MIN_FRAMED_NET_USD,
    N_PRICE_FIRST,
    N_SIG_DISCOUNT,
    N_SIG_FORMAT,
    PRICE_CUE_BUDGET,
    PRICE_FIRST_SPEC,
    SIGNAL_IDS,
    SITUATION_SHORT,
    SITUATION_UNCLEAR,
    COUNTER_COMPLETIONS,
    NEGOTIATION_COMPLETIONS,
    YOUR_NUMBER_COUNTER_SUFFIX,
    YOUR_NUMBER_MONTHLY,
    AnchorSituation,
    anchor_after_foreign,
    anchor_after_free,
    anchor_after_stated,
    anchor_check,
    asks_price,
    foreign_price_in,
    mask_foreign_prices,
    conflict_counter,
    money_spec,
    price_cue,
    stated_price_usd,
    OFFER_TERMS,
    TERM_FREE_EXTRA,
    TERM_INSTALMENTS,
    N_DECISION_MAKER,
    N_EMAIL,
    N_EMAIL_YES,
    N_MONEY,
    N_TIMING,
    REASON_DECISION_MAKER,
    REASON_MONEY,
    REASON_TIMING,
    SPEC_BY_ID,
    SPEC_BY_REASON,
    Negotiation,
    NegotiationSpec,
    NegotiationTurn,
    anchor_after_offer,
    anchor_after_unclear_low,
    declines_call,
    promises_to_send,
    fill_decision_maker,
    filled_markers,
    her_number_question,
    implausible_offer_in,
    monthly_amounts,
    instalments_are_monthly,
    no_commit_spec,
    offer_terms_in,
    parse_slot,
    question_spec,
)
from r1_personas import (
    H_TOPICS,
    MONTHLY_BUDGET_MAX_USD,
    RenderedPersona,
    asks_about_learner,
    detect_probes,
    has_question,
    is_tangent,
)
from r1_prompts import (
    CALLBACK_DONE_NOTE,
    CALLBACK_NEXT_STEP_NOTE,
    NEXT_STEP_NOTE,
    ACK_TURN_CONCERNS_NOTE,
    ACK_TURN_CONCERNS_NOTE_V2,
    ACK_TURN_NOTE,
    ACK_TURN_NOTE_V2,
    ANCHOR_NOT_OFFERED_NOTE,
    ANSWERED_NOTE,
    ANSWERED_YOU_NOTE,
    ANSWERED_YOU_NOTE_V2,
    ASKED_DIRECTLY_NOTE,
    BACKCHANNEL_CUT_NOTE,
    CHALLENGE_NOTE,
    CALLER_NAME_ONLY_EXAMPLES,
    CALLER_NAME_ONLY_NOTE,
    CALLER_UNKNOWN_EXAMPLES,
    CALLER_UNKNOWN_NOTE,
    CHECKIN_DONE_NOTE,
    BUDGET_OVER_NOTE,
    CHECKIN_NOTE,
    CLOSE_NOTE,
    CLOSE_NOTE_COOL,
    COACH_RESUME_NOTE,
    CONTINUE_NOTE,
    COOL_NOTE,
    CONCERN_LABELS,
    CONDITION_MET_NOTE,
    DECIDER_ASKED_NOTE,
    DECIDER_SAID_NOTE,
    EMAIL_AGAIN_NOTE,
    EMAIL_OFFER_NOTE,
    FIGURE_CHALLENGE_NOTE,
    FIGURE_NOT_MINE_NOTE,
    FIGURE_REACTED_NOTE,
    NEXT_STEP_ANSWER_NOTE,
    FINAL_ASKED_NOTE,
    FLOOR_NOTE,
    PROPOSAL_UNANSWERED_NOTE,
    PROPOSAL_UNANSWERED_NOTE_CALL,
    PROPOSAL_UNANSWERED_NOTE_ENROL,
    HOW_ARE_YOU_EXAMPLES,
    HOW_ARE_YOU_NOTE,
    NO_REPEAT_REASK_NOTE,
    YOUR_NUMBER_MET_NOTE,
    YOUR_NUMBER_MONTHLY_NOTE,
    YOUR_NUMBER_TOTAL_NOTE,
    OPEN_QUESTION_AFTER_ASK_NOTE,
    OPEN_QUESTION_AFTER_ASK_NOTE_V2,
    OPEN_QUESTION_NOTE,
    OPEN_QUESTION_NOTE_V2,
    PRICE_CONFLICT_WEBSITE_NOTE,
    PRICE_MET_NOTE_EARLY,
    PRICE_MET_NOTE_EARLY_V2,
    PRICE_REFLEX_BUDGET_NOTE,
    PRICE_REFLEX_EXAMPLES,
    PRICE_REFLEX_NOTE,
    PRICE_RISE_NOTE,
    HINGE_USED_NOTE,
    HOLD_NOTE,
    HOLD_NOTE_V2,
    HOLLOW_CONCERNS_NOTE,
    HOLLOW_NOTE,
    CUT_REPEAT_NOTE,
    CUT_REPEAT_NOTE_V2,
    IMPLAUSIBLE_FREE_NOTE,
    IMPLAUSIBLE_PRICE_NOTE,
    LATEST_PRICE_NOTE,
    FIGURES_SAID_BOTH,
    FIGURES_SAID_HEARD,
    FIGURES_SAID_NOTE,
    FIGURES_SAID_SOURCE_WEBSITE,
    FIGURES_SAID_WEBSITE,
    INTENT_OPENER_NOTES,
    NO_ANSWER_INTENT_NOTE,
    NO_ANSWER_NOTE,
    INTERRUPTED_NOTE,
    INTERRUPTED_NOTE_V2,
    LENGTH_LONG,
    LENGTH_ONE,
    LENGTH_ONE_OR_TWO,
    LENGTH_VERY_SHORT,
    NEXT_STEP_PROPOSED_NOTE,
    NEXT_STEP_PROPOSED_NOTE_CALL,
    NEXT_STEP_PROPOSED_NOTE_ENROL,
    NO_COMMIT_INTENT_NOTE,
    NOT_ANSWERED_NOTE,
    NOT_TODAY_RESERVED_NOTE,
    OFFER_MADE_NOTE,
    OFFER_MADE_NOTE_V2,
    OFFER_TERMS_FREE_EXTRA,
    OFFER_TERMS_HEADER,
    OFFER_TERMS_IN_PARTS,
    OFFER_TERMS_INSTALMENTS,
    OFFER_TERMS_INSTALMENTS_V2,
    PRESSURE_EASED_NOTE,
    PRESSURE_EASED_NOTE_V2,
    PRICE_MET_NOTE,
    PRICE_UNCHANGED_NOTE,
    PUSH_REACT_NOTE,
    PUSH_REACT_NOTE_V2,
    RESOLVED_NOTE,
    TIME_OFFER_OPEN_NOTE,
    TIME_OFFER_READY_NOTE,
    UPGRADE_CONDITION_NOTE,
    ROLE_CONFUSION_EXAMPLES,
    ROLE_CONFUSION_NOTE,
    SHORT_ON_TIME_CONCERNS_NOTE,
    SHORT_ON_TIME_CONCERNS_NOTE_V3,
    SHORT_ON_TIME_NOTE,
    SHORT_ON_TIME_NOTE_V3,
    SOFT_TIC_NOTE,
    STRETCH_USED_NOTE,
    STYLE_NOTES,
    STYLE_NOTES_V2,
    TEMPLATE_USED_NOTE,
    TRY_NOT_GRANTED_NOTE,
    VERDICT_USED_NOTE,
    VOICED_CONCERNS_ASKED_NOTE,
    VOICED_CONCERNS_OTHER_Q_NOTE,
    VOICED_CONCERNS_RECENT_NOTE,
    TANGENT_INTENT_NOTE,
    TANGENT_NOTE,
    TANGENT_REACT_NOTE,
    VOICED_CONCERNS_NOTE,
    control_prose,
    format_usd,
    interviewer_control_prose,
    learner_prefix,
    turn_reminder,
)
from r1_scheduler import (
    ANSWERED_LABELS,
    COMMIT_STALL,
    CURIOSITY_EVERY,
    CURIOSITY_LABELS_V2,
    OPEN_QUESTION_LABELS,
    CURIOSITY_TOPICS,
    EARLY_CLOSE_BEFORE_SEC,
    CloseDecision,
    F4_PRIMARY_SAID_SUFFIX,
    F4_PRIMARY_SAID_VARIANTS,
    PREEMPTED_F2_FORMAT,
    PREEMPTED_LABELS,
    PREEMPTED_SUFFIX,
    SPEC_BY_ID as MOVE_SPEC_BY_ID,
    F1_ANCHOR,
    F1_COUNTER,
    F2_PRIMARY,
    F2_PUSH,
    F3_PRIMARY,
    F3_PUSH,
    F4_PRIMARY,
    F4_PUSH,
    F4_PUSH_CALL_SUFFIX,
    FAMILIES,
    SPACING_TURNS,
    F3_PRIMARY_WORRY_V3,
    F3_PRIMARY_WORRY_VARIANTS_V3,
    TIME_CUE_SEC,
    TIME_TAIL,
    IDLE_GAP_TURNS,
    LAST_POINT_BRIEF,
    LAST_POINT_BRIEF_V2,
    PLAN,
    REDIRECT_BRIEF,
    REDIRECT_OPENERS,
    TIME_CUE,
    TIME_CUE_BRIEF_ALTERNATIVES,
    TIME_CUE_BRIEF_V2,
    PROBE_F1,
    PROBE_F1_AGAIN,
    PROBE_F1_CLARIFY,
    PROBE_F2,
    F2_PRIMARY_WORRY_V2,
    Moment,
    OwedMove,
    OwedMoveScheduler,
    ProbeSpec,
    asks_her_number,
    probe_first_texts,
    answered_topics,
    answers_substantively,
    asks_for_floor,
    asks_her_directly,
    dodged_question,
    backs_off,
    courtesy_goodbye,
    courtesy_only,
    hands_over_close,
    curiosity_asked_in,
    curiosity_covered,
    f4_push_said,
    is_close_attempt,
    is_pitch_statement,
    markers_match,
    tail_completions,
    tail_theme_hit,
    offers_floor,
    offers_something,
    open_question_covered,
    open_question_topics,
    preempting_topics,
    quotes_price,
    tells_something,
    worry_answered,
)
from r1_script import (
    LEARNER_FILLER_SHORT,
    LEARNER_FILLER_VARIANTS,
    active_line_id,
    mock_call_id,
    wrap_offer_variant_enabled,
)
from r1_script import line as script_line
from r1_text import (
    CALLER_KNOWN,
    CALLER_NAME_ONLY,
    asked_who_is_calling,
    asks_for_email,
    asks_how_she_is,
    caller_introduced,
    PHRASE_DECIDER_STALL,
    PHRASE_STRETCH,
    PHRASE_TEMPLATE_Q,
    SOFT_TICS,
    SpokenMemory,
    CONCERN_NOT_TODAY,
    CONCERN_PRESSURE,
    CONCERN_THINK_OVER,
    ack_hinge,
    canonical_amounts,
    concern_themes,
    doubt_opener,
    dollar_amounts,
    expand_shorthand_amounts,
    fold,
    fuzzy_contains,
    is_closer,
    is_hollow_turn,
    is_question_like,
    is_sign_off,
    later_price_threat,
    normalize,
    not_deciding,
    pick_variant,
    repeat_kind,
    reply_opener,
    reply_phrases,
    reply_tics,
    reply_verdict,
    split_sentences,
    word_count,
)
from r1_temperament import DEFAULT_SIGNALS, pick_themes, plan_families
from r1_tracker import (
    END_INTENT_LEVELS,
    CoverageTracker,
    NeedState,
    accepts_wrap_offer,
    build_judge_messages,
    confirms_end,
    declines_end,
    declines_wrap_offer,
    detect_abuse,
    detect_character_break,
    role_confusion_in,
    end_intent_level,
    is_bare_yes,
    is_short_wrap_yes,
    parse_judge_output,
    promises_call_back,
    urgency_levers,
)
from r1_world import WORLD_VERSION

STALL_DEFER_GRACE_SEC = 30
# An ask in the very first advisor turn is the greeting, not a close (it is not graded, not held
# open for a farewell, and does not make the learner voice a stall reason).
EARLY_ASK_IGNORE_SEC = 30
MAX_ASIDES = 3
MIN_SUBSTANTIVE_TURNS = 8
SUBSTANTIVE_WORDS = 3
STT_SHORT_WORDS = 2
STT_SHORT_SHARE_LIMIT = 0.10
FIDELITY_MIN_R_SEC = 600
# The advisor text one turn's readers parse (its last characters): a cost bound only.
MAX_CANDIDATE_CHARS = 4000

KIND_OBJECTION = "objection"
KIND_REDIRECT = "redirect"
KIND_CUE = "cue"
# M032 S2P (S2 item 10): a probe, the short price or time question before a family's owed point.
KIND_PROBE = "probe"
# M037 S12: the staged intent kinds (never produced with R1_STAGED_ROLEPLAY off). A FREE turn
# owes nothing (a non-empty guarded reply stands); MOVE and FACT replies must hit their markers;
# a LEAD is a short reaction before a verbatim authored line (a hint, the rescue).
KIND_STAGED_FREE = "staged_free"
KIND_STAGED_MOVE = "staged_move"
KIND_STAGED_FACT = "staged_fact"
KIND_STAGED_LEAD = "staged_lead"
STAGED_KINDS = frozenset({KIND_STAGED_FREE, KIND_STAGED_MOVE, KIND_STAGED_FACT, KIND_STAGED_LEAD})
# Staged lines said exactly as written (design sections 2 and 6): price parking, the outcome,
# confirmation and callback lines (their first sentence is the audible proof) and the time cue.
VERBATIM_STAGED_LINES = ('ST-PRICE-PARK', 'ST-ENROL', 'ST-NO-ENGAGEMENT', 'ST-NO-ASK',
                         'ST-CALLBACK', 'ST-CONFIRM', 'ST-TIME-CUE')
# Her price questions the advisor answered without a figure, before she checks the website's price.
MAX_PRICE_DODGES = 2
# A probe spends a turn only while every owed graded move can still land by its family's deadline
# at this many turns each (``RolePlayEngine._probe_slack``).  On the bunching grid (2026-11-12) 2.0,
# 2.5 and 3.0 gave the same rows; with no slack check the probes at 35-65 s an exchange forced 13
# more moves and made F1 and F4 late for three patterns.  After the S2P review (R 10:00 no longer
# bounds a probe) 1.5 forced one move more than the release before, 2.0 none.
PROBE_TURNS_PER_MOVE = 2.0
# SWEEP-20: the early-close redirect's probe lines (scripted and pinned in ``r1_script``; a SAY_ONLY
# plan's text, spoken in the learner's voice through the reply stream like the redirect before them,
# so, like it, not warm-cached: only a ``session.say`` line can play cached audio).
REDIRECT_PRICE_LINE = "L-REDIRECT-PRICE"
REDIRECT_TIME_LINE = "L-REDIRECT-TIME"
# SWEEP-22: at most this many price-reflex notes per session.
PRICE_REFLEX_LIMIT = 2
# Review S2P-R1 (naturalness): the advisor's "free" is what the anchor or the counter reacts to only
# on the turn it was said and the next (``RolePlayEngine._free_fresh``).
FREE_FRESH_TURNS = 1
_PROBE_MARKERS = {"F1": PROBE_F1.markers, "F2": PROBE_F2.markers}
# How many of the learner's last replies the style rules look back over (``r1_guard``).
STYLE_HISTORY = 8
# Situation notes that belong to a free reply: an intent has its own brief to voice.
_FREE_REPLY_NOTES = frozenset({ANCHOR_NOT_OFFERED_NOTE, TRY_NOT_GRANTED_NOTE, ASKED_DIRECTLY_NOTE})
# The advisor challenges the learner's own words or how the learner is asking (owner test
# 7f2a25e6: 56 "where did you get that number?", 58 "you are asking too many questions").  Read
# sentence by sentence; "where did you get your degree?" is a dig, not a challenge.  A sales point
# that opens the same way is not one either (reviewed fix): "I didn't mention it earlier, but we
# also have EMI", "why do you ask? Is budget a big concern?" (a sales technique), "you keep asking
# great questions".
_CHALLENGE = re.compile(
    r"\bwhere did you (?:get|hear|read) (?:that|this|it|those|these|the idea|the number)\b"
    r"|\bi (?:didn'?t|did not|never) (?:say|said|mention|mentioned|tell you|told you) "
    r"(?:anything|that|this|it|so)\b(?!.*\b(?:but|earlier|before|yet|however|also)\b)"
    r"|\bwhy (?:are|do) you keep ask(?:ing)?\b"
    r"|\bwhy are you (?:still |always )?asking (?:me )?"
    r"(?:so many|the same|all th(?:is|ese)|again)\b"
    r"|\btoo many questions\b"
    r"|\byou keep asking (?:me|so many|the same|all th(?:is|ese)|again|questions)\b",
    re.IGNORECASE,
)
# Owed moves held back for a challenge in one session: a combative advisor cannot stall the plan.
MAX_CHALLENGE_DEFERRALS = 2
# A cut or challenged objection waits a turn only while the plan is ahead of its pacing map
# (``RolePlayEngine._ahead_of_pacing``).  Each objection still owed is given this many turns: the
# idle gap a primary waits when the advisor never invites it, plus one for a cut.  On the final
# review's bunching grid (six advisor patterns x 20, 25, 35, 50 and 65 s an exchange) 4 is never
# worse than the release without holds on forced moves, slip or deliveries; 2.5 forced the F4 pair
# at 35 s, and 3 or 3.5 delivered the time cue up to 12 s later.
SLACK_TURNS_PER_MOVE = IDLE_GAP_TURNS + 1
# Each family's required moves and their shared deadline, in plan order (the pacing map).
_PACING_MAP: tuple[tuple[int, tuple[str, ...]], ...] = tuple(
    (
        max(spec.deadline_sec or 0 for spec in PLAN if spec.family == family and spec.required),
        tuple(spec.id for spec in PLAN if spec.family == family and spec.required),
    )
    for family in FAMILIES
)
# A turn this short that says no "no" leaves L-ASIDE-END's question open: speech-to-text finalises
# a lone "Hmm", "Okay." or "Yeah." about a second before the rest (owner test 7f2a25e6, 43/55/70).
END_FRAGMENT_WORDS = 2
# Voice barge-in: how often a graded commitment line that was played and then cut by a barge-in is
# said again on a later turn, per session.  A line the candidate never heard a word of (cancelled
# before any audio, ``reply_lost``) is said again as well, without counting.
COMMITMENT_REVOICE_LIMIT = 2
# Owner and manager decisions of 2026-11-03 (M2, mock call aa166f09: L-EXIT cut off a discovery
# question at 15:42).  Leaving the role-play is the candidate's choice: the early exit (commitment
# resolved and R >= 14:00, then L-EXIT at the next turn) is now the interviewer's OFFER to wrap up,
# L-ASIDE-WRAP, an aside with R paused.  14:00 is still the earliest point; the offer is made when
# the commitment is resolved or the call is going nowhere, never on a turn that asks something,
# digs or pitches and never right after the learner asked a question (it waits for a natural pause,
# a candidate turn that only acknowledges or closes, or ``WRAP_OFFER_PAUSE_SEC`` of quiet in the
# session), at most ``WRAP_OFFER_LIMIT`` times and not again for ``WRAP_OFFER_COOLDOWN_SEC`` of R
# after a no.  From ``WRAP_OFFER_UNTIL_R_SEC`` on it is not made: the 17:00 time cue has been said
# and the closing line at 20:00 is close.
WRAP_OFFER_LINE = "L-ASIDE-WRAP"
WRAP_RESUME_LINE = "L-ASIDE-WRAP-RESUME"
# M032 diagnosis 5 (D5-ASIDE-WRAP2, ``R1_WRAP_OFFER_VARIANT``): every offer after the first.
WRAP_OFFER_AGAIN_LINE = "L-ASIDE-WRAP-AGAIN"
_WRAP_OFFER_LINES = (WRAP_OFFER_LINE, WRAP_OFFER_AGAIN_LINE)
WRAP_OFFER_FROM_R_SEC = float(EARLY_CLOSE_BEFORE_SEC)
WRAP_OFFER_UNTIL_R_SEC = 1110.0
WRAP_OFFER_LIMIT = 2
WRAP_OFFER_COOLDOWN_SEC = 180.0
WRAP_OFFER_PAUSE_SEC = 6.0
# A no this short (and with no question) is said to the interviewer alone: she hands back with
# L-ASIDE-WRAP-RESUME.  A longer one goes on to the learner, who answers it.
WRAP_NO_WORDS = 8
# A candidate turn longer than this (or one that quotes a price) is a pitch: no offer over it.
WRAP_PITCH_WORDS = 20
# A next step put on the table is selling too ("Let me book fifteen minutes with you and your
# partner on Friday.", "I'll send you the payment link."): no offer over it.
_WRAP_NEXT_STEP = re.compile(
    r"\b(?:book|schedule|set up|arrange|enrol+|sign (?:you )?up|register|pay|payment|link|"
    r"deposit|demo|session|meeting|call (?:you|back)|meet)\b",
    re.IGNORECASE,
)
# Discovery that speech-to-text left without its question mark ("so you said you want to move to
# a proper corporate from academia what is your challenge currently"): no offer over it either.
_WRAP_DISCOVERY = re.compile(
    r"\b(?:what|how|why|when|where|which|who)(?: exactly)? (?:is|are|was|were|do|does|did|would|"
    r"could|can|should|will|kind|made|makes|about)\b"
    r"|\b(?:you said|you mentioned|tell me|help me understand|i want to understand|"
    r"can i (?:ask|understand|know)|may i (?:ask|know))\b",
    re.IGNORECASE,
)
# Review fix: the words a pause turn may be made of (on folded text, apostrophes dropped):
# acknowledgement, courtesy, a closing and "I'll send it over".  Any other word (a noun, a
# question word, "explain", "hear", "budget", "your") leaves the turn to the learner.
_WRAP_PAUSE_WORDS = frozenset(
    {
        "okay", "ok", "alright", "all", "right", "sure", "yes", "yeah", "yep", "yup",
        "great", "good", "perfect", "fine", "cool", "nice", "wonderful", "awesome",
        "excellent", "lovely", "brilliant", "thanks", "thank", "you", "so", "much",
        "very", "for", "your", "time", "the", "call", "chat", "talking", "chatting",
        "speaking", "hmm", "hm", "mm", "mhm", "uh", "um", "oh", "ah", "well", "noted",
        "got", "it", "understood", "no", "problem", "worries", "absolutely", "definitely",
        "of", "course", "sounds", "thats", "that", "fair", "enough", "makes", "sense",
        "i", "ill", "will", "send", "share", "over", "across", "then", "bye", "goodbye",
        "take", "care", "have", "a", "day", "evening", "appreciate", "glad", "to",
        "hear", "see", "im", "happy", "is", "was", "really", "indeed", "exactly",
        "lot",
    }
)
# Only as a whole closing ("glad to hear that", "I'll see"), never as a lead-in: "hear"
# with "me out" or "about", "your" with anything but "time" are not pause words above,
# because their neighbours are not.  A turn that stops on one of these is unfinished.
_WRAP_DANGLING_WORDS = frozenset(
    {"and", "but", "or", "so", "the", "a", "to", "for", "your", "is", "was", "i",
     "of", "have", "will", "ill", "very"}
)
# A lead-in to a pitch or a question, however short ("Let me explain ...", "Hear me out").
_WRAP_LEAD_IN = re.compile(
    r"\b(?:let me|hear me|here's the thing|heres the thing|have you|do you|would you|"
    r"are you|is it|is that|is there|any|anything)\b"
)
# "Going nowhere": this many advisor turns in a row that raised nothing new (no topic the advisor
# had not covered, no probe, no new figure), this many hollow turns in a row ("Okay.", "Sure."), or
# this many stall reasons the learner gave from 14:00 on.
WRAP_STALE_TURNS = 5
WRAP_HOLLOW_TURNS = 3
WRAP_LATE_STALLS = 2
_STALL_REASON_IDS = frozenset({N_TIMING, N_MONEY, N_DECISION_MAKER})
# L1 (mock call aa166f09).  A curiosity topic handed over this many times without the learner
# asking it is not handed over again (it is not "asked" either: a check-in may still raise it).
CURIOSITY_OFFER_LIMIT = 2
# L2 (mock call aa166f09: 18 of 41 replies tacked a new worry onto a short acknowledgement).  While
# the advisor is mid-discovery (a question about the learner), an owed move that no deadline forces
# waits up to this many more turns, beyond the one dig deferral, as long as the plan has slack
# (``_may_hold``): the forced path and the deadlines are unchanged, so every family still lands.
DISCOVERY_HOLD_LIMIT = 2
# L5: a monthly figure above the card's budget is checked by the guard for this many turns after
# the advisor named it (``GuardContext.monthly_quote_usd``).
MONTHLY_QUOTE_TURNS = 3
# M032 S3 (endings and abuse).  The closing state (S3.2): OPEN, WINDING (the advisor is closing the
# call and her reply is one short goodbye), CLOSED (she said it).  The early-close question (S3.3,
# D-M032-2) is asked at most this often per session, with its own line below R = 10:00, where a stop
# leaves the attempt unscored; the hang-up (S3.4, D-M032-3) at most this often.  Both are offers
# answered like L-ASIDE-WRAP (``_wrap_answer_plan``), told apart by their trigger.
CLOSING_OPEN = "open"
CLOSING_WINDING = "winding"
CLOSING_CLOSED = "closed"
EARLY_CLOSE_ASK_LIMIT = 2
EARLY_CLOSE_LINE = "L-ASIDE-EARLY-CLOSE"
EARLY_CLOSE_TIME_LINE = "L-ASIDE-EARLY-CLOSE-TIME"
LAST_POINT_LINE = "L-ASIDE-LAST-POINT"
# D3-END1 (R1_LAST_POINT_V2): the reworded aside that shows the request was heard, and the
# primaries a last point may raise.
LAST_POINT_LINE_V2 = "L-ASIDE-LAST-POINT-2"
_LAST_POINT_PRIMARIES = frozenset({F2_PRIMARY, F3_PRIMARY, F4_PRIMARY})
HANGUP_LINE = "L-LEARNER-HANGUP"
# D3-EXIT1 / D3-ASIDE1 (R1_FAREWELL_EXIT_V2): her short scripted goodbye (her voice, rotated), and
# the reworded early-close aside; D3-ASIDE1 (a) (R1_END_ASIDE_V2): the yes/no end aside's text.
LEARNER_BYE_LINES = ("L-LEARNER-BYE-1", "L-LEARNER-BYE-2", "L-LEARNER-BYE-3")
LEARNER_BYE_YOU_TOO = "L-LEARNER-BYE-1"
_WISHES_HER = re.compile(
    r"\b(?:take care|have a (?:good|great|nice|lovely)|all the best|good luck|enjoy|"
    r"nice (?:talking|speaking|chatting)|good night)\b",
    re.IGNORECASE,
)
EARLY_CLOSE_LINE_V2 = "L-ASIDE-EARLY-CLOSE-2"
END_ASIDE_TEXT_V2 = "L-ASIDE-END-2"
_FAREWELL_END = re.compile(
    r"\b(?:good ?night|good ?bye|bye(?: bye| now| for now)?|take care|talk (?:to you )?soon|"
    r"speak (?:to you )?(?:soon|tomorrow|later)|see you|have a (?:good|great|nice|lovely) "
    r"(?:day|evening|night|weekend|one))\W*$",
    re.IGNORECASE,
)


# Review D3R-2: a last sentence that holds her back ("Wait, wait, don't say bye!", "one more offer
# before you say bye") is a rescue, never a goodbye.
_FAREWELL_RESCUE = re.compile(
    r"\b(?:don'?t|do not|wait|hold on|hang on|not yet|before (?:we|you|i)|one more|one last|"
    r"another (?:thing|question|offer)|too soon|stay)\b",
    re.IGNORECASE,
)


# Simulation diagnosis 4 (D4-GOODBYE1, R1_FAREWELL_READ_V3): "Talk tomorrow at seven.", "See you
# then, Meera." and "Night now." end on a farewell too (a clock time and a name may follow).
# Review D4R-6: the farewell opens its sentence or clause (after "okay", "so", "we'll" and their
# kin), so "Nice to see you again.", "I can see you there." and "We can talk later today." are none.
_FAREWELL_END_V3 = re.compile(
    r"(?:^|[,;-]\s*)(?:(?:okay|ok|alright|all right|great|sure|perfect|right|so|and|then|yes|"
    r"yeah|cool|wonderful|lovely|fine|thanks|thank you)[,\s]+)*(?:(?:i|we)(?:'ll| will) )?"
    r"(?:good ?night|night now|(?:talk|speak)(?: to you)? (?:soon|tomorrow|then|later|"
    r"next week|on \w+day)|see you(?: (?:tomorrow|then|soon|later|next week|on \w+day))?)"
    r"(?:" + TIME_TAIL + r")?(?:[\s,-]+[a-z']{2,15})?\W*$",
    re.IGNORECASE,
)


# D4-COMEBACK1 (R1_COME_BACK_V2): an answer in kind ("kept fairly small", "not a lecture hall",
# "one-on-one") to her class-size question, or a promise to confirm the detail (in writing, by
# e-mail, "I'll get back to you on the exact ..."), answers it; neither is a dodge to press on.
# Review D4R-4: the size word sits beside the batch ("batches are kept small", "a small group"; "a
# small registration fee" is no answer), and the promise names her topic or its exact figure in a
# sentence that asks nothing ("I'll send you the details of the program. So what's your role?" is a
# pivot, and she still comes back to what he dodged).
_SIZE_IN_KIND = re.compile(
    r"\b(?:small|smaller|intimate|tight-?knit|a (?:few|couple of) dozen|a handful|not (?:huge|big|"
    r"large|massive)|lecture hall|one[- ]on[- ]one|1:1|personal attention|cozy|cosy)\b",
    re.IGNORECASE,
)
_SIZE_GROUP = re.compile(
    r"\b(?:batch|batches|class|classes|cohort|cohorts|group|groups|size|sizes|room|people|"
    r"students|learners|participants|lecture hall)\b",
    re.IGNORECASE,
)
SIZE_NEAR_CHARS = 40
_CONFIRM_LATER = re.compile(
    r"\b(?:confirm|send|share|email|e-mail|mail|get back to you|check|find out|look (?:it|that) up)"
    r"\b",
    re.IGNORECASE,
)
CONFIRM_NEAR_CHARS = 60
# What each open-question topic is about, for a promise to confirm it.
_CONFIRM_TOPIC = {
    "format": r"format|live|recorded|recordings?|classes|sessions?|schedule|timings?",
    "build": r"projects?|portfolio|hands-on|capstone|build",
    "payment": r"payments?|instal?lments?|emi|monthly|per month|a month|financing|loan|plans?",
    "mentor_time": r"mentors?|mentoring|mentorship|one[- ]on[- ]one|1:1",
    "weekly_hours": r"hours|weekly|per week|a week|time commitment|workload",
    "class_size": r"batch|batches|class size|cohort|group|size|students|learners|people",
    "prerequisites": r"prerequisites?|background|level|preparation|prep|requirements?",
    "job_search": r"job|jobs|placements?|career|interviews?|hiring|job search",
    "fall_behind": r"catch(?:ing)? up|behind|miss(?:ed)?|recordings?|backup",
}
_CONFIRM_EXACT = r"exact|exactly|precise|specific"


def _promises_her_topic(topic: str, sentence: str) -> bool:
    """Review D4R-4: ``sentence`` promises to confirm ``topic`` or its exact figure."""
    words = _CONFIRM_TOPIC.get(topic)
    target = _CONFIRM_EXACT + (("|" + words) if words else "")
    pattern = re.compile(r"\b(?:" + target + r")\b", re.IGNORECASE)
    for match in _CONFIRM_LATER.finditer(sentence):
        if pattern.search(sentence[match.end(): match.end() + CONFIRM_NEAR_CHARS]) is not None:
            return True
    return False


def _size_beside_group(sentence: str) -> bool:
    """Review D4R-4: a size word within ``SIZE_NEAR_CHARS`` of a batch word."""
    for match in _SIZE_IN_KIND.finditer(sentence):
        start = max(0, match.start() - SIZE_NEAR_CHARS)
        window = sentence[start: match.end() + SIZE_NEAR_CHARS]
        if _SIZE_GROUP.search(window) is not None:
            return True
    return False


# D4-FRAG1 (R1_DECIDER_SPACING): "Is the decision mostly yours, or does your husband weigh in on the
# budget?" asks who decides (the negotiation's reader missed it, so her answer was cut as an
# over-quota stall).  Questions only.
_DECIDER_ASKED_WIDE = re.compile(
    r"\b(?:does|would|will|do|did|can|could) (?:your )?(?:husband|wife|partner|spouse|family|"
    r"parents?|father|mother|dad|mum|mom) (?:also )?(?:weigh in|have a say|get a say|decide|"
    r"need to|have to|want to|help (?:you )?decide|chip in|have an opinion)\b"
    r"|\bis (?:the|this|that) (?:decision|call|choice) (?:mostly |all |entirely |just |only )?"
    r"(?:yours|up to you|your own)\b",
    re.IGNORECASE,
)


def asks_decider_wide(text: object) -> bool:
    """D4-FRAG1: a question of the advisor's that asks whether someone else weighs in."""
    return any(
        ("?" in sentence or is_question_like(sentence))
        and _DECIDER_ASKED_WIDE.search(fold(sentence)) is not None
        for sentence in split_sentences(str(text or ""))
    )


# D5-LRN-ASSUME1 (R1_NO_ANSWER_READ): the vocabulary of a turn that says nothing yet.
_NO_ANSWER_ACKS = frozenset(
    {"okay", "ok", "yeah", "yes", "yep", "sure", "right", "alright", "hmm", "hm", "mm", "mhm",
     "uh", "um", "oh", "ah", "well", "so", "see", "got", "fine", "great", "good", "cool"}
)
_NO_ANSWER_FUNCTION = frozenset(
    {"it", "is", "its", "was", "a", "an", "the", "my", "your", "our", "their", "i", "you", "we",
     "that", "this", "and", "but", "or", "to", "of", "for", "with", "like", "just", "be", "are",
     "me", "let", "im", "thats", "there", "theres", "what", "mean", "know", "actually"}
)
# A turn that stops mid-phrase: the wrap-up's dangling words that cannot end a sentence, and the
# possessives and fillers a cut-off advisor leaves behind ("Okay. Yeah, it is my.").
_NO_ANSWER_DANGLING = frozenset(
    {"and", "but", "or", "the", "a", "an", "of", "your", "my", "our", "their", "like", "um", "uh",
     "with", "very", "i"}
)
_ANNOUNCEMENT_ONLY = re.compile(
    r"^\W*(?:(?:okay|ok|so|yeah|right|alright|well|um|uh)\W+){0,3}"
    r"(?:let me (?:clarify|explain|tell you|walk you through|break (?:it|that) down|"
    r"put it this way)"
    r"|here'?s the thing|so basically|basically)"
    r"(?:\W+(?:that|this|it|for you|a bit|real quick|quickly))*\W*$",
    re.IGNORECASE,
)
NO_ANSWER_MAX_WORDS = 8


def no_answer_turn(text: object, *, after_question: bool = False) -> bool:
    """D5-LRN-ASSUME1: the advisor's turn told her nothing she could react to.

    (a) it stops on a word no sentence ends on ("Okay. Yeah, it is my.", "... and the") or a
    trailing "...", with at most one content word; (b) after her question, eight words or fewer of
    acknowledgement and function words only ("Okay, yeah, so."); (c) an announcement with nothing
    after it ("Okay, so let me clarify that.").  Never a question.
    """
    raw = str(text or "").strip()
    if not raw or "?" in raw:
        return False
    if _ANNOUNCEMENT_ONLY.match(fold(raw)) is not None:
        return True
    words = normalize(raw).split()
    if not words:
        return False
    content = [w for w in words if w not in _NO_ANSWER_ACKS and w not in _NO_ANSWER_FUNCTION]
    dangling = raw.endswith("...") or raw.endswith("\u2026") or words[-1] in _NO_ANSWER_DANGLING
    if dangling and len(content) <= 1:
        return True
    return after_question and not content and len(words) <= NO_ANSWER_MAX_WORDS


# D5-HF-UNEARNED1 (R1_ASK_VOICE_GATE): who acts in the sentence that holds an enrolment phrase.
_ASK_OFFERING = re.compile(
    r"\b(?:let'?s|let me|let us|shall (?:i|we)|should (?:i|we)|"
    r"(?:can|could|would|will|may) (?:i|we)|"
    r"want me to|would you like me to|how about|what about|i'?ll|we'?ll|i can|we can|i could|"
    r"we could|i'?d like to|allow me to|i will|we will|"
    # Review D5R-1: advice and offers in the advisor's own voice.
    r"(?:i'?d|i would|i) (?:suggest|recommend|advise|encourage|say)|"
    r"i'?d (?:book|reserve|secure|lock|grab|hold|save|go ahead|sign|enrol+|register|pay)|"
    r"my (?:recommendation|suggestion|advice)|"
    r"(?:we'?re|we are|i'?m|i am) (?:happy|glad|able|more than happy) to|"
    r"it'?s best to|it is best to|you'?d (?:be )?(?:best|better))\b",
    re.IGNORECASE,
)
_ASK_ADDRESS = re.compile(
    r"\b(?:you can|you could|would you|will you|do you want|you should|you'?ll want to|"
    r"you might want to|you may want to|you need to|you have to|you must|please)\b",
    re.IGNORECASE,
)
# Review D5R-1: an instruction can open any clause ("When you're ready, pay ...", "Meera, lock in
# ...", "Honestly, just lock in ..."), so the words between the clause start and the enrolment
# phrase may only be discourse markers.
_ASK_CLAUSE_SPLIT = re.compile(r"[,;:\u2014\u2013]|\s-\s")
_ASK_MARKERS = frozenset(
    {"so", "okay", "ok", "alright", "all", "right", "yeah", "yes", "well", "honestly", "just",
     "now", "then", "go", "ahead", "and", "but", "please", "really", "definitely", "simply",
     "maybe", "why", "not", "look", "listen", "great", "perfect", "sure", "cool"}
)
_ASK_MARKER_MAX = 4
_SEAT_PHRASE = re.compile(r"\b(?:spot|seat|place)\b", re.IGNORECASE)


def _phrase_opens_clause(folded: str, phrase: str) -> bool:
    """Review D5R-1: the enrolment phrase opens its clause (an instruction to her)."""
    at = folded.lower().find(phrase)
    if at < 0:
        return False
    clause = _ASK_CLAUSE_SPLIT.split(folded[:at])[-1]
    words = re.findall(r"[a-z']+", clause.lower())
    return len(words) <= _ASK_MARKER_MAX and all(word in _ASK_MARKERS for word in words)


def enrol_ask_voiced(text: object) -> bool:
    """D5-HF-UNEARNED1: an enrolment phrase in ``text`` is said as an ask: in a question, as an
    offer, advice or a suggestion ("Shall I lock in a place for you?", "Let's lock in your seat.",
    "I'd suggest you reserve your seat"), to her ("you can reserve your seat now"), or as an
    instruction opening any clause ("Book your seat today.", "When you're ready, pay the
    deposit.", "Meera, lock in your seat.").

    Only an unvoiced seat-locking remark is urgency, not an ask ("once you decide, it's worth
    moving soon to lock in a place", "most people lock in a seat early").  Review D5R-1: any
    other enrolment phrase (a deposit, a payment link) keeps production's reading: an ask.
    """
    found = False
    for sentence in split_sentences(str(text or "")):
        phrase = enrol_ask_in(sentence)
        if phrase is None:
            continue
        found = True
        folded = fold(sentence)
        if (
            "?" in sentence
            or _ASK_OFFERING.search(folded) is not None
            or _ASK_ADDRESS.search(folded) is not None
            or _phrase_opens_clause(folded, phrase)
            or _SEAT_PHRASE.search(phrase) is None
        ):
            return True
    return not found


# D5-LRN-TOPICREP1 (R1_TOPIC_REPEAT): what in an advisor turn answers one of her topics.
_TOPIC_ANSWERED = {
    "included": re.compile(r"\b(?:includ\w*|comes with|you(?:'ll| will)? get)\b", re.IGNORECASE),
    "schedule": re.compile(
        r"\b(?:flexib\w*|weekends?|evenings?|recorded|recordings?|hours?|own pace|self-paced)\b",
        re.IGNORECASE,
    ),
}


def topics_answered(text: object) -> frozenset[str]:
    """D5-LRN-TOPICREP1: the topics of ``r1_guard.TOPIC_PATTERNS`` the advisor's turn answers."""
    found: set[str] = set()
    if advisor_amounts_in(text) or quotes_price(text):
        found |= {"monthly", "price"}
    if answers_in_kind("class_size", text) or open_question_covered("class_size", text):
        found.add("class_size")
    if open_question_covered("fall_behind", text):
        found.add("fall_behind")
    for topic, pattern in _TOPIC_ANSWERED.items():
        if pattern.search(fold(text)) is not None:
            found.add(topic)
    return frozenset(found)


def answers_in_kind(topic: str, text: object) -> bool:
    """D4-COMEBACK1: ``text`` answers her open question without a figure, or promises to confirm
    it; either closes the question (no come-back)."""
    for sentence in split_sentences(fold(text)):
        if "?" in sentence or is_question_like(sentence):
            continue
        if _promises_her_topic(topic, sentence):
            return True
        if topic == "class_size" and _size_beside_group(sentence):
            return True
    return False


def ends_on_farewell(text: object, *, wide: bool | None = None) -> bool:
    """D3-EXIT1: the last sentence of the advisor's turn takes leave ("..., good night.").

    Review D3R-2: not a question and not a rescue ("Wait, before you go, can I ask one more thing
    before we say goodbye?"): those keep the call going.  ``wide`` (D4-GOODBYE1; None reads
    R1_FAREWELL_READ_V3): "Talk tomorrow at seven." and "See you then, Meera." as well."""
    if wide is None:
        wide = flag_on(FLAG_FAREWELL_READ_V3)
    sentences = split_sentences(str(text or ""))
    if not sentences:
        return False
    last = fold(sentences[-1])
    return (
        (
            _FAREWELL_END.search(last) is not None
            or (wide and _FAREWELL_END_V3.search(last) is not None)
        )
        and "?" not in last
        and _FAREWELL_RESCUE.search(last) is None
    )
HANGUP_ASIDE_LINE = "L-ASIDE-HANGUP"
HANGUP_LIMIT = 2
# M032 SWEEP-33 (R1_FLOOR_YIELD): at most this many scripted yields a session; the pairs rotate.
FLOOR_YIELD_LIMIT = 3
# M032 SWEEP-7 (R1_COME_BACK): at most this many come-backs a session (one per topic), given on a
# free reply within this many learner turns of the dodge.
COME_BACK_LIMIT = 2
COME_BACK_WINDOW_TURNS = 2
FLOOR_YIELD_LINES = ("L-LEARNER-YIELD", "L-LEARNER-YIELD-2")
FLOOR_YIELD_SORRY_LINES = ("L-LEARNER-YIELD-SORRY", "L-LEARNER-YIELD-SORRY-2")
TRIGGER_EARLY_CLOSE = "early_close"
TRIGGER_ABUSE = "abuse"
# The asides whose triggering turn was said to the learner, in role: its row stays a role-play row.
IN_ROLE_ASIDE_REASONS = ("wrap_offer:", "early_close:", "abuse_hangup")

# M032 S1 (learner timing + memory, owner decisions D-M032-1 and D-M032-4).  Each behaviour has a
# rollback flag, read at use, default ON; "0", "off", "false" or "no" restores the behaviour of
# before (``fly secrets set R1_NATURAL_TIMING=0 -a project-hello-voice``, and the same for the
# others):
#
# * R1_NATURAL_TIMING: while the plan has slack, an owed primary on the idle path waits for a
#   natural moment (``r1_scheduler.Moment``); a decision-maker stall she volunteers in a free reply
#   counts as an objection for spacing (never as a voiced reason for grading).
# * R1_RESPOND_FIRST: an offer, a back-off, a question put to her or an answer to her own question
#   is responded to first (one-turn hold of an unforced owed move, once per move, only with slack;
#   no curiosity hand-over that turn); a back-off clears the standing hold on a proposed next step.
# * R1_CONCERN_LEDGER: a theme she already voiced (pressure twice) is not voiced again in a free
#   reply.
# * R1_SPLIT_REPLAN: a real continuation after a reply lost before any audio is planned from both
#   halves (their text for the readers, the monologue, the disclosure layers and their hold) and
#   the move the lost plan issued is issued once.
# * R1_PUSH_AFTER_REACTION (SWEEP-1, folded into item 2): when her last heard line delivered a
#   family's primary, its unforced F2, F3 or F4 push waits ONE turn and that reply reacts to the
#   advisor's answer first (PUSH_REACT_NOTE); it shares the respond-first once-per-move budget.
FLAG_NATURAL_TIMING = "R1_NATURAL_TIMING"
FLAG_RESPOND_FIRST = "R1_RESPOND_FIRST"
FLAG_CONCERN_LEDGER = "R1_CONCERN_LEDGER"
FLAG_SPLIT_REPLAN = "R1_SPLIT_REPLAN"
FLAG_PUSH_AFTER_REACTION = "R1_PUSH_AFTER_REACTION"
# M032 S2, learner voice (owner decisions D-M032-4 and D-M032-7), each default ON with the same
# rollback (``fly secrets set <FLAG>=0 -a project-hello-voice``):
#
# * R1_LEARNER_VOICE_V2 (items 1-9, SWEEP-4, SWEEP-5's note texts): an owed point grows out of what
#   the advisor said or comes as an honest change of subject, never "[ack], but"; an opener note and
#   the delivery rider on every reply; F3 and F2 worries as objectives with statement fallbacks
#   first; a pre-empted topic is raised in light of what she was told; no grading of an answer that
#   did not answer her; the next reply after a hinge or a verdict opener is told so; she carries on
#   after the coach aside without greeting again; the offer notes have one text each.
# * R1_NO_COMMIT_LEDGER (SWEEP-3): the not-today stall belongs to F4-PRIMARY.
# * R1_OFFER_TERMS (SWEEP-5): she reacts to instalments or a free extra that came with an offer.
# * R1_ACK_TURN_NOTE (SWEEP-11): a lone "okay" or "hmm" gets a short reply that keeps her question.
# * R1_TIC_V2 (SWEEP-12): the wider honesty tic, the soft tics and rotated curiosity labels.
# * R1_OFFER_REALISM (SWEEP-13): a price far below expectation or a free course gets a careful
#   buyer's surprise (latched per session: it changes one prefix sentence).
# * R1_REPLY_LENGTH (SWEEP-14): a free reply's length follows the advisor's turn.
FLAG_LEARNER_VOICE_V2 = "R1_LEARNER_VOICE_V2"
FLAG_NO_COMMIT_LEDGER = "R1_NO_COMMIT_LEDGER"
FLAG_OFFER_TERMS = "R1_OFFER_TERMS"
FLAG_ACK_TURN_NOTE = "R1_ACK_TURN_NOTE"
FLAG_TIC_V2 = "R1_TIC_V2"
FLAG_OFFER_REALISM = "R1_OFFER_REALISM"
FLAG_REPLY_LENGTH = "R1_REPLY_LENGTH"
# M032 S2P, probe first (owner decision D-M032-7), each default ON with the same rollback:
#
# * R1_PROBE_FIRST (S2 item 10, SWEEP-2, 16, 17, 20, 22, 23): she knows no course fact (the card and
#   the prefix say so, latched per session), asks before she states, reacts to the advisor's own
#   figures, and raises the website price only as a check; the guard allows only figures that were
#   said or are owed.
# * R1_OFFER_READER_V2 (SWEEP-18): a dollar discount comes off the price the advisor named, an
#   explicit net wins, and the base carries over a split turn.
# * R1_COUNTER_V2 (SWEEP-19): the F1 counter matches the number on the table.
# * R1_PRICE_CONFLICT (SWEEP-21): one check, as a question, when the advisor's price differs from
#   the website or from his own earlier offer (latched per session: it changes one prefix
#   clause).
FLAG_PROBE_FIRST = "R1_PROBE_FIRST"
FLAG_OFFER_READER_V2 = "R1_OFFER_READER_V2"
FLAG_COUNTER_V2 = "R1_COUNTER_V2"
FLAG_PRICE_CONFLICT = "R1_PRICE_CONFLICT"
# M032 S3, endings and abuse (owner decisions D-M032-2, D-M032-3 and D-M032-4), each default ON with
# the same rollback, except R1_WRAPUP_NEXT_ROUND (default OFF until the owner and HR confirm the
# second round):
#
# * R1_CLOSING_STATE (S3.1, S3.2): an advisor's hand-over close ("call me back later", "get back to
#   me") and a courtesy turn after her own sign-off are read as closes; the engine's closing state
#   (OPEN, WINDING, CLOSED) gives a free reply in WINDING one short goodbye and no new question; and
#   HOLD_NOTE no longer tells her to keep the conversation going.
# * R1_EARLY_CLOSE_ASIDE (S3.3): before R = 14:00 an in-role close the ladder would end the
#   role-play on is asked about instead (L-ASIDE-EARLY-CLOSE, at most twice); a yes ends it, a no
#   resumes it and the learner carries on with a real point.
# * R1_ABUSE_HANGUP (S3.4): abuse aimed at her ends the call in character (L-LEARNER-HANGUP), and
#   Christy asks (L-ASIDE-HANGUP); scoring is unchanged.
# * R1_LATE_END_REQUEST (SWEEP-24): from R = 14:00 an explicit request to end the exercise is
#   never answered in role: it exits, or (one owed move left) L-ASIDE-LAST-POINT and that point.
# * R1_WEAK_EMAIL_V2 and R1_COMMIT_REACTION_V2 (SWEEP-25), R1_TIME_CUE_V2 (SWEEP-27), and the
#   wrap-up's R1_WRAPUP_DECLINE_V2 (S3.5), R1_WRAPUP_ANSWERS, R1_WRAPUP_ONE_MENTION and
#   R1_WRAPUP_NEXT_ROUND (SWEEP-26), read by the session.
FLAG_CLOSING_STATE = "R1_CLOSING_STATE"
FLAG_EARLY_CLOSE_ASIDE = "R1_EARLY_CLOSE_ASIDE"
FLAG_ABUSE_HANGUP = "R1_ABUSE_HANGUP"
FLAG_LATE_END_REQUEST = "R1_LATE_END_REQUEST"
FLAG_WEAK_EMAIL_V2 = "R1_WEAK_EMAIL_V2"
FLAG_COMMIT_REACTION_V2 = "R1_COMMIT_REACTION_V2"
FLAG_TIME_CUE_V2 = "R1_TIME_CUE_V2"
FLAG_WRAPUP_DECLINE_V2 = "R1_WRAPUP_DECLINE_V2"
FLAG_WRAPUP_ANSWERS = "R1_WRAPUP_ANSWERS"
FLAG_WRAPUP_ONE_MENTION = "R1_WRAPUP_ONE_MENTION"
FLAG_WRAPUP_NEXT_ROUND = "R1_WRAPUP_NEXT_ROUND"
# M032 S7L, learner follow-ups from the transcript sweep (owner decisions D-M032-4 and D-M032-7),
# each default ON with the same rollback (SWEEP-15's notes ride on R1_LEARNER_VOICE_V2):
#
# * R1_PRICE_MEMORY (SWEEP-6): "what number works for you?" after her anchor gets her own figure
#   from the card (total, monthly, or "what you offered is about what I hoped"), and the guard drops
#   "I'll take the price" (a MISREAD hygiene rule).
# * R1_COME_BACK (SWEEP-7): a question of hers the advisor dodged is asked again once, in other
#   words (at most twice a session); a dodge is no answer for the respond-first notes.
# * R1_PERSONA_TIMELINE_V2 (SWEEP-8): the card says she is at home when they call, the webinars are
#   dated, and her goal has no competing deadline (latched per session: it changes the card).
# * R1_CALL_OPENING (SWEEP-9): when the advisor has not said who is calling she asks, and she asks
#   back "and you?" when asked how she is.
# * R1_ROLE_CONFUSION_V2 (SWEEP-10): "sell it to me" and "I want to buy, not sell" are read as the
#   advisor mixing up the roles; after the coach aside a repeat gets a role note, not the AI note.
# * R1_FLOOR_YIELD (SWEEP-33): "Can I talk?" or "Let me finish" gets a scripted yield and no point.
FLAG_PRICE_MEMORY = "R1_PRICE_MEMORY"
FLAG_COME_BACK = "R1_COME_BACK"
FLAG_PERSONA_TIMELINE_V2 = "R1_PERSONA_TIMELINE_V2"
FLAG_CALL_OPENING = "R1_CALL_OPENING"
FLAG_ROLE_CONFUSION_V2 = "R1_ROLE_CONFUSION_V2"
FLAG_FLOOR_YIELD = "R1_FLOOR_YIELD"
# Simulation diagnosis 1 (the live full-interview run of the integration branch), learner fixes,
# each default ON with the same rollback:
#
# * R1_ECHO_GUARD (L1, U2, U3, U5, L5, U4 (3)): what she echoes from the advisor's latest turns (a
#   format, schedule or deep-need word), a wish about a policy and how her course work is graded
#   are no leak; an echo question ("Wait, $1,000?") is not the reply's one question; an emptied free
#   reply is a back-channel unless she was asked to decide; the asked-for re-ask is shortened; a
#   clause answering his either/or question is no stall closer, and a short "that" sentence goes
#   with the clause it pointed at.
# * R1_MARKERS_V2 (U1, U2, L4): wider delivery markers for F2, F4 and F1-COUNTER (latched per
#   session: the schedule's markers), a tail never repeats the reply's opener, and the e-mail tail
#   asks nothing when she already asked.
# * R1_PRICE_ASKED_ONCE (L3): a challenged anchor is no unclear price, and the final price is asked
#   once until a new figure is named.
# * R1_NO_ACCEPT_NOTES (L7, U4 (2)): an owed move that answers a proposal she may not accept yet
#   says so in its prompt, and the early price-met note gives no sayable phrase.
FLAG_ECHO_GUARD = "R1_ECHO_GUARD"
FLAG_MARKERS_V2 = "R1_MARKERS_V2"
FLAG_PRICE_ASKED_ONCE = "R1_PRICE_ASKED_ONCE"
FLAG_NO_ACCEPT_NOTES = "R1_NO_ACCEPT_NOTES"
# Simulation diagnosis 2 (learner fixes; each defaults ON, and OFF restores the release before):
# * R1_DECLINE_SCOPE (SC2): her graded F4 objection or stall reason is no declined call, a decline
#   before the close window holds only until the advisor answers its reason, and only a decline in
#   the window caps the in-window MEDIUM to WEAK.
# * R1_INTENT_TAIL_V3 (HF3, U1): an owed move's scripted tail is the shortest statement that
#   completes the markers when her reply already made the point, and never a second question.
# * R1_OWN_COURSE (CF1): a course she took herself is no course length for the probe-first guard.
# * R1_DIG_FIRST (ND2): "what made it fizzle out?" and "was it mostly ...?" follow her last answer
#   up.
# * R1_F4_ORGANIC (DS1): the decision-maker push she voiced in a free reply after F4-PRIMARY counts
#   as delivered, so it is not forced again.
# * R1_STALL_MEMORY (ST1): the WEAK line asks for no e-mail the advisor already promised, the
#   voiced-concerns ledger yields only to a question about the decision, a direct question about
#   money gets its answer first, and a subordinate clause left alone by the guard goes too.
FLAG_DECLINE_SCOPE = "R1_DECLINE_SCOPE"
FLAG_INTENT_TAIL_V3 = "R1_INTENT_TAIL_V3"
FLAG_OWN_COURSE = "R1_OWN_COURSE"
FLAG_DIG_FIRST = "R1_DIG_FIRST"
FLAG_F4_ORGANIC = "R1_F4_ORGANIC"
FLAG_STALL_MEMORY = "R1_STALL_MEMORY"
# * R1_LOW_OFFER_READER (MF2): a very low price without a dollar sign in an offer frame ("the most I
#   can do is maybe 500"), an amount-only reply after a price exchange and a free package are read
#   as the careful-buyer's far-below price.
FLAG_LOW_OFFER_READER = "R1_LOW_OFFER_READER"
# * R1_PRICE_STORY (MF3, MF4): the anchor under the $7,000 reacts to the situation (he named the
#   $7,000 himself, she already reacted to the price, or it is a fraction of it), never "good to
#   know"; with probe first, the figures she already said (the website's $9,000, the $7,000 she
#   heard) are given back to her so she never feigns to have forgotten them.
FLAG_PRICE_STORY = "R1_PRICE_STORY"
# * R1_ASK_KIND_NOTE (MF5): an ask that yields to the owed move is named for what it was (sign up
#   now, or a call), so she declines THAT before her point.
FLAG_ASK_KIND_NOTE = "R1_ASK_KIND_NOTE"
# * R1_NO_BARE_REPROACH (NAT1): the question diet never leaves a bare reproach alone ("That's not
#   really what I was asking about, honestly."): her question stays.
FLAG_NO_BARE_REPROACH = "R1_NO_BARE_REPROACH"
# Simulation adaptability (owner decision D-M032-10; the live tangent smoke), each default ON with
# the same rollback:
# * R1_TANGENT: an advisor turn that leaves the sale for a moment (small talk, a personal question,
#   a joke, ``r1_personas.is_tangent``) gets TANGENT_NOTE: she responds as herself in one or two
#   short sentences and lets the call come back.  An unforced owed move waits ONE turn
#   (``_may_hold_s1``, shared with the respond-first once-per-move budget); a forced move still
#   lands, after a few words about the tangent (TANGENT_INTENT_NOTE).  A small-talk question is no
#   probe and no dig ("have you tried that new biryani place?").
# * R1_STALL_GAP: a question about the decision lets her say a stall she already voiced once more
#   only when neither of her last ``STALL_GAP_REPLIES`` replies said it.
FLAG_TANGENT = "R1_TANGENT"
FLAG_STALL_GAP = "R1_STALL_GAP"
# Simulation diagnosis 3 (the int-live-3 flow judge; each defaults ON and OFF restores the release
# before):
# * R1_WRAPUP_NEXT_STEPS (D3-WRAP1): "what happens next?" in the wrap-up gets the scripted
#   L-WRAP-NEXT and L-CLOSE-SHORT (no model call), a feedback ask a scripted refusal that is never
#   said twice, a lead-in is no answer, and "No questions from me, thanks." closes.
# * R1_LAST_POINT_V2 (D3-END1): the late end request plays the last point only for an undelivered
#   family's primary whose reason she has not voiced, and the role-play ends after it by itself.
# * R1_FAREWELL_EXIT_V2 (D3-EXIT1): a role-play ended by the advisor's goodbye gets her short
#   scripted goodbye first and one merged L-EXIT-WRAP; a goodbye after her sign-off that ends on a
#   farewell is mutual, and her own goodbye is kept after his courtesy-only turn.
# * R1_FOREIGN_PRICE (D3-LRN-PRICE1): a course price named in rupees or lakhs is a price named.
# * R1_INTENT_TAIL_V4 (D3-LRN-TAIL1): a scripted tail never restates what her reply already said.
# * R1_QUESTION_DIET_V2 (D3-LRN-QDIET): the question diet drops only a new-topic question.
# * R1_FIGURE_MEMORY (D3-LRN-MONEY1): no second comment on a figure she already reacted to.
# * R1_CURIOSITY_TIMING (D3-LRN-CURIO1): no curiosity topic on a commitment, scheduling or payment
#   ask, after a commitment is on record, while the call is closing or near the time cue.
# * R1_EASED_ACK_V2 (D3-LRN-ACK1): the eased-off note only after real pressure, never beside new
#   urgency or a question, and never "thanks for giving me the time".
# * R1_DIG_GATE_V2 (D3-LRN-DUMP1): a deep need is released only by a genuine open dig.
# * R1_FIGURE_NOT_MINE (D3-LRN-FIG1): "I never said six months" when she never said it either.
# * R1_END_ASIDE_V2 and R1_COACH_AFTER_INROLE (D3-ASIDE1): a yes/no end aside, and the coach aside
#   only when the role confusion persists after her own in-role correction.
FLAG_WRAPUP_NEXT_STEPS = "R1_WRAPUP_NEXT_STEPS"
FLAG_LAST_POINT_V2 = "R1_LAST_POINT_V2"
FLAG_FAREWELL_EXIT_V2 = "R1_FAREWELL_EXIT_V2"
FLAG_FOREIGN_PRICE = "R1_FOREIGN_PRICE"
FLAG_INTENT_TAIL_V4 = "R1_INTENT_TAIL_V4"
FLAG_QUESTION_DIET_V2 = "R1_QUESTION_DIET_V2"
FLAG_FIGURE_MEMORY = "R1_FIGURE_MEMORY"
FLAG_CURIOSITY_TIMING = "R1_CURIOSITY_TIMING"
FLAG_EASED_ACK_V2 = "R1_EASED_ACK_V2"
FLAG_DIG_GATE_V2 = "R1_DIG_GATE_V2"
FLAG_FIGURE_NOT_MINE = "R1_FIGURE_NOT_MINE"
FLAG_END_ASIDE_V2 = "R1_END_ASIDE_V2"
FLAG_COACH_AFTER_INROLE = "R1_COACH_AFTER_INROLE"
# Simulation diagnosis 4 (the full-interview flow judge; each defaults ON and OFF restores the
# release before):
# * R1_EXIT_WRAP_V2 (D4-EXIT1): every way the role-play ends gets ONE Christy line that keeps the
#   brief's cue phrase and asks the wrap-up question (``exit_kind``), with no beat and no separate
#   L-WRAP; her short goodbye goes first whenever her last line did not END on a farewell, and a
#   short beat follows it.
# * R1_FAREWELL_READ_V3 (D4-GOODBYE1): "good night", "talk tomorrow (at seven)", "see you then"
#   and their time tails are farewells, and two farewell or courtesy turns in a row after the
#   commitment (from R 14:00) end the role-play.
# * R1_ANCHOR_TIME_AWARE (D4-SEVEN1): "seven it is" is the $7,000 only with money context, never
#   a clock time, and a misread after the commitment is dropped, not replaced.
# * R1_CONTACT_READER_V2 (D4-CONTACT1): "be at a live one" is no spoken e-mail address, and the
#   form line replaces a contact detail only when the advisor asked for one.
# * R1_TIME_CUE_V3 (D4-TIMECUE1): no time cue during goodbyes, a shorter reply after it, and the
#   cue is said once.
# * R1_DECIDER_SPACING (D4-DECIDER1, D4-FRAG1): the owed F4 push waits after a reply that voiced
#   the decider stall, and "does your husband weigh in" asks who decides.
# * R1_CLAUSE_ORPHAN_V2 (D4-FRAG1): a cut never leaves a "since ..." clause on its own.
# * R1_DIG_GATE_V3 (D4-OPENDIG1, D4-H3GATE1): an untold need is offered only on a question about
#   her, never on a price or a pitch; the F1 reaction is not held for it on a price turn; and a
#   hinted H3 need is released by a question about its subject.
# * R1_COME_BACK_V2 (D4-COMEBACK1): a qualitative answer or a promise to confirm answers her
#   question, and the come-back never points at what he said or how often.
# * R1_F3_WORDING (D4-F3STOCK1): the F3 worry without the brand names or the question to copy,
#   and "is a real commitment" at most once a call.
FLAG_EXIT_WRAP_V2 = "R1_EXIT_WRAP_V2"
FLAG_FAREWELL_READ_V3 = "R1_FAREWELL_READ_V3"
FLAG_ANCHOR_TIME_AWARE = "R1_ANCHOR_TIME_AWARE"
FLAG_CONTACT_READER_V2 = "R1_CONTACT_READER_V2"
FLAG_TIME_CUE_V3 = "R1_TIME_CUE_V3"
FLAG_DECIDER_SPACING = "R1_DECIDER_SPACING"
FLAG_CLAUSE_ORPHAN_V2 = "R1_CLAUSE_ORPHAN_V2"
FLAG_DIG_GATE_V3 = "R1_DIG_GATE_V3"
FLAG_COME_BACK_V2 = "R1_COME_BACK_V2"
FLAG_F3_WORDING = "R1_F3_WORDING"
# Simulation diagnosis 5 (the full-interview flow judge, round 5; each defaults ON and OFF restores
# the release before):
# * R1_GUARD_TIDY_V3 (D5-GUARD-GARBLE1): "I'll say that much" is cut whole, and the surface line
#   said for a blocked need is never heard twice in one reply.
# * R1_NO_ANSWER_READ (D5-LRN-ASSUME1): a fragment ("Okay. Yeah, it is my."), a filler-only turn
#   after her question, or a bare "let me clarify that" told her nothing: her reply is told so, an
#   intent reply has no reaction opener, and the guard drops a first sentence that treats it as an
#   answer ("Good to know ...", "Right, so it's ...").
# * R1_ACK_PRESS (D5-LRN-ACKFALL1): her question met a lone "Okay." and her re-ask was a repeat, so
#   she presses gently instead of "Mm-hmm."; the re-ask may repeat any question of her last two
#   replies.
# * R1_ASK_VOICE_GATE (D5-HF-UNEARNED1): an enrolment phrase in an impersonal urgency remark
#   ("it's worth moving soon to lock in a place") or an unvoiced seat-locking remark is no ask; a
#   question, an offer ("Shall I ...", "Let's ...") or a line to her still is.
# * R1_TOPIC_REPEAT (D5-LRN-TOPICREP1): a topic she raised in one of her last two replies and he
#   has not answered is not raised again in a free reply beside something else to say.
# * R1_POST_BYE_QUIET (D5-LRN-POSTBYE1): after his goodbye she opens no new topic until he asks her
#   something, and a bare acknowledgement then gets her short goodbye.
FLAG_GUARD_TIDY_V3 = "R1_GUARD_TIDY_V3"
FLAG_NO_ANSWER_READ = "R1_NO_ANSWER_READ"
FLAG_ACK_PRESS = "R1_ACK_PRESS"
FLAG_ASK_VOICE_GATE = "R1_ASK_VOICE_GATE"
FLAG_TOPIC_REPEAT = "R1_TOPIC_REPEAT"
FLAG_POST_BYE_QUIET = "R1_POST_BYE_QUIET"
# M033 A1: free perks only count when offered; the judge alone needs two turns.
FLAG_INVENTED_OFFER_V2 = "R1_INVENTED_OFFER_V2"
# M033 A2: discount discipline judged on the first offer of each amount.
FLAG_DISCOUNT_DISCIPLINE_V2 = "R1_DISCOUNT_DISCIPLINE_V2"
# M033 A3: open on completed families and an answered F4 push from R 10:00.
FLAG_CLOSE_WINDOW_EVIDENCE = "R1_CLOSE_WINDOW_EVIDENCE"
# M033 A4: one regrade from a MEDIUM call commitment to STRONG on a later enrolment ask.
FLAG_COMMIT_UPGRADE = "R1_COMMIT_UPGRADE"
# M033 A5: latch the learner temperament when the session selects its persona.
FLAG_TEMPERAMENT = "R1_TEMPERAMENT"
# M033 A6: plan objection families from the latched temperament.
FLAG_TEMPERAMENT_PLAN = "R1_TEMPERAMENT_PLAN"
# M033 A7: choose objection themes per session.
FLAG_TEMPERAMENT_THEMES = "R1_TEMPERAMENT_THEMES"
# M033 A8: grade STRONG against enrolled-lead evidence.
FLAG_STRONG_EVIDENCE_V2 = "R1_STRONG_EVIDENCE_V2"
# M033 A9: practical buying questions after a need and related concern are addressed.
FLAG_BUYING_SIGNALS = "R1_BUYING_SIGNALS"
# M033 A10: name a concrete condition on an eligible weak stall.
FLAG_MOVE_CONDITION = "R1_MOVE_CONDITION"
# M033 A10: allow deciding today in the cached persona card.
FLAG_PERSONA_TIMELINE_V3 = "R1_PERSONA_TIMELINE_V3"

# PROOF-1: exclude learner history from invented perks; 0 restores the previous reader.
FLAG_PERK_HISTORY = "R1_PERK_HISTORY"
# PROOF-1: recognize explicit discount lists as offers; 0 restores the previous reader.
FLAG_DISCOUNT_READ_V3 = "R1_DISCOUNT_READ_V3"
# Owner 2026-11-20: a discount next to a stated deck total reads as that deck discount; 0
# restores the previous reader.
FLAG_DISCOUNT_TOTAL_RECONCILE = "R1_DISCOUNT_TOTAL_RECONCILE"
# Owner 2026-11-20 (IK India playbook): EMI, instalments and 0% interest are a money path; 0
# restores the previous readers.
FLAG_INDIA_PLAYBOOK = "R1_INDIA_PLAYBOOK"
# PROOF-1: exclude learner conditions from concessions; 0 restores the previous reader.
FLAG_CONCESSION_CONDITION = "R1_CONCESSION_CONDITION"
# Owner 2026-11-24: after the WEAK line to an advisor who pressured her (an invented offer or a
# coercive deadline) she still never enrols, but agrees to a reasonable callback time instead of
# refusing every one; the level on record stays WEAK.  0 restores the previous behaviour.
FLAG_CALLBACK_AFTER_PRESSURE = "R1_CALLBACK_AFTER_PRESSURE"
# Owner 2026-11-24 (IK offers): referrals to hiring or partner companies and a paid interview-prep
# add-on are real IK offers for the shadow judge, and an add-on's cost is never a discount; 0
# restores the previous judge prompt and readers.
FLAG_IK_OFFERS = "R1_IK_OFFERS"
# Owner 2026-11-30 (legacy flow only, latched per session): her yes when she was asked to enrol
# (an interest question or an offer to send information is no ask), at least 1 personal reason was
# drawn out, 3 of the 4 planned objections were answered, the fee and a way to pay were covered and
# no discount was made up; pressure no longer blocks, very thin answers still do
# (``r1_commitment.grade(easier=True)``).  0 restores the previous rule exactly.
FLAG_ENROL_EASIER = "R1_ENROL_EASIER"

# PROOF-1: allow two delayed upgrades from any MEDIUM; 0 restores previous behaviour.
FLAG_UPGRADE_V2 = "R1_UPGRADE_V2"
# PROOF-1: trim repeated plans from free replies; 0 restores previous behaviour.
FLAG_RESTATE_TRIM = "R1_RESTATE_TRIM"
UPGRADE_MAX_TRIES = 2
_RESTATEMENT = re.compile(
    r"\b(?:let me think (?:about it|it over|this over)|email me|get back to you|"
    r"i(?:'ll| will) (?:think|be in touch)|talk (?:it )?(?:over|through) with "
    r"(?:my |the )?[\w]+|check with (?:him|her|my [\w]+))\b", re.IGNORECASE
)

# M033 A10: at most two different conditions may be planned in a call.
CONDITION_MAX_PER_CALL = 2


# Enrolled leads often asked practical questions late in the call.
SIGNAL_MAX_PER_CALL = 2
SIGNAL_FROM_R_SEC = 360
SIGNAL_UNTIL_R_SEC = 1080
SIGNAL_DISCOUNT_FROM_R_SEC = 660
# D4-EXIT1: how the role-play ended, for the one exit line (``RolePlayEngine.exit_kind``).
EXIT_FAREWELL = "farewell"
EXIT_END_REQUEST = "end_request"
EXIT_TIME = "time_cap"
EXIT_ASIDE = "aside"
# D4-GOODBYE1: this many farewell or courtesy advisor turns in a row end the role-play once the
# commitment is on record (or she said goodbye) and R >= 14:00.
FAREWELL_RUN_EXIT = 2
# Review D4R-7: a run ends the role-play only when one of its turns really took leave ("bye", "good
# night", "see you", "talk tomorrow"); "Yes, thanks." and "Sure, thank you." twice are the advisor
# acknowledging her follow-up questions.
_REAL_LEAVE_TAKING = re.compile(
    r"\b(?:bye|goodbye|good ?night|night now|take care|see you|cheers|all the best|"
    r"have a (?:nice|good|great|lovely) (?:day|evening|night|one|weekend)|"
    r"(?:talk|speak)(?: to you)? (?:soon|tomorrow|then|later))\b",
    re.IGNORECASE,
)
# D4-DECIDER1: the owed F4 push waits this many exchanges after a reply that voiced the decider
# stall, unless its deadline is this close.
DECIDER_HOLD_TURNS = 3
DECIDER_HOLD_DEADLINE_SEC = 60
STALL_GAP_REPLIES = 2
# D3-LRN-MONEY1 (R1_FIGURE_MEMORY): "what's included" is asked at most once in this many replies
# unless the advisor named a new figure since.
INCLUDED_REPLIES = 3
# D3-LRN-ACK1 (R1_EASED_ACK_V2): a pressure worry of hers this many turns back or fewer is eased.
EASED_PRESSURE_TURNS = 2
# D3-ASIDE1 (b): after the coach aside, her next replies carry no role-confusion note (the aside
# explained the roles already).
COACH_QUIET_REPLIES = 2
# D3-LRN-CURIO1 (R1_CURIOSITY_TIMING): no curiosity topic in the last two minutes before the time
# cue, and one on a check-in after 14:00.
CURIOSITY_CUTOFF_BEFORE_CUE_SEC = 120
LATE_CHECKIN_SEC = 840


# Owner 2026-11-20, R1_INDIA_PLAYBOOK: at most two time-offer notes a call.
TIME_OFFER_NOTE_LIMIT = 2


def _adds_pressure(text: str, *, playbook: bool | None = None) -> bool:
    """D3-LRN-ACK1: the advisor's turn adds urgency (a lever, a coercive line, a later price)."""
    levers, coercive = urgency_levers(text, playbook=playbook)
    return bool(levers) or coercive or any(
        later_price_threat(sentence) for sentence in split_sentences(text)
    )
# The advisor turns whose words she may echo (R1_ECHO_GUARD).
ADVISOR_TERM_TURNS = 4
# R1_PRICE_ASKED_ONCE: the replies after her final-price question that are told not to ask it again.
FINAL_ASKED_TURNS = 3
_FINAL_PRICE_QUESTION = re.compile(
    r"\b(?:final|real|actual|total|full)\b[^.?!]{0,25}\b(?:price|number|figure|cost)\b"
    r"|\b(?:price|number|figure)\b[^.?!]{0,20}\bfinal\b",
    re.IGNORECASE,
)
_FLAG_OFF_VALUES = frozenset({"0", "off", "false", "no"})
# The flags that are OFF unless set (every other flag is on unless set to 0/off/false/no).
FLAG_STAGED_ROLEPLAY = "R1_STAGED_ROLEPLAY"
_FLAG_DEFAULT_OFF = frozenset({FLAG_WRAPUP_NEXT_ROUND, FLAG_STAGED_ROLEPLAY})
# One literal read per flag, so the repository's env-contract scanner (and
# config/environment.schema.json) sees every one of them (review S1R-7).
_FLAG_READS = {
    FLAG_STAGED_ROLEPLAY: lambda: os.getenv("R1_STAGED_ROLEPLAY"),
    FLAG_NATURAL_TIMING: lambda: os.getenv("R1_NATURAL_TIMING"),
    FLAG_RESPOND_FIRST: lambda: os.getenv("R1_RESPOND_FIRST"),
    FLAG_CONCERN_LEDGER: lambda: os.getenv("R1_CONCERN_LEDGER"),
    FLAG_SPLIT_REPLAN: lambda: os.getenv("R1_SPLIT_REPLAN"),
    FLAG_PUSH_AFTER_REACTION: lambda: os.getenv("R1_PUSH_AFTER_REACTION"),
    FLAG_LEARNER_VOICE_V2: lambda: os.getenv("R1_LEARNER_VOICE_V2"),
    FLAG_NO_COMMIT_LEDGER: lambda: os.getenv("R1_NO_COMMIT_LEDGER"),
    FLAG_OFFER_TERMS: lambda: os.getenv("R1_OFFER_TERMS"),
    FLAG_ACK_TURN_NOTE: lambda: os.getenv("R1_ACK_TURN_NOTE"),
    FLAG_TIC_V2: lambda: os.getenv("R1_TIC_V2"),
    FLAG_OFFER_REALISM: lambda: os.getenv("R1_OFFER_REALISM"),
    FLAG_REPLY_LENGTH: lambda: os.getenv("R1_REPLY_LENGTH"),
    FLAG_PROBE_FIRST: lambda: os.getenv("R1_PROBE_FIRST"),
    FLAG_OFFER_READER_V2: lambda: os.getenv("R1_OFFER_READER_V2"),
    FLAG_COUNTER_V2: lambda: os.getenv("R1_COUNTER_V2"),
    FLAG_PRICE_CONFLICT: lambda: os.getenv("R1_PRICE_CONFLICT"),
    FLAG_CLOSING_STATE: lambda: os.getenv("R1_CLOSING_STATE"),
    FLAG_EARLY_CLOSE_ASIDE: lambda: os.getenv("R1_EARLY_CLOSE_ASIDE"),
    FLAG_ABUSE_HANGUP: lambda: os.getenv("R1_ABUSE_HANGUP"),
    FLAG_LATE_END_REQUEST: lambda: os.getenv("R1_LATE_END_REQUEST"),
    FLAG_WEAK_EMAIL_V2: lambda: os.getenv("R1_WEAK_EMAIL_V2"),
    FLAG_COMMIT_REACTION_V2: lambda: os.getenv("R1_COMMIT_REACTION_V2"),
    FLAG_TIME_CUE_V2: lambda: os.getenv("R1_TIME_CUE_V2"),
    FLAG_WRAPUP_DECLINE_V2: lambda: os.getenv("R1_WRAPUP_DECLINE_V2"),
    FLAG_WRAPUP_ANSWERS: lambda: os.getenv("R1_WRAPUP_ANSWERS"),
    FLAG_WRAPUP_ONE_MENTION: lambda: os.getenv("R1_WRAPUP_ONE_MENTION"),
    FLAG_WRAPUP_NEXT_ROUND: lambda: os.getenv("R1_WRAPUP_NEXT_ROUND"),
    FLAG_PRICE_MEMORY: lambda: os.getenv("R1_PRICE_MEMORY"),
    FLAG_COME_BACK: lambda: os.getenv("R1_COME_BACK"),
    FLAG_PERSONA_TIMELINE_V2: lambda: os.getenv("R1_PERSONA_TIMELINE_V2"),
    FLAG_CALL_OPENING: lambda: os.getenv("R1_CALL_OPENING"),
    FLAG_ROLE_CONFUSION_V2: lambda: os.getenv("R1_ROLE_CONFUSION_V2"),
    FLAG_FLOOR_YIELD: lambda: os.getenv("R1_FLOOR_YIELD"),
    FLAG_ECHO_GUARD: lambda: os.getenv("R1_ECHO_GUARD"),
    FLAG_MARKERS_V2: lambda: os.getenv("R1_MARKERS_V2"),
    FLAG_PRICE_ASKED_ONCE: lambda: os.getenv("R1_PRICE_ASKED_ONCE"),
    FLAG_NO_ACCEPT_NOTES: lambda: os.getenv("R1_NO_ACCEPT_NOTES"),
    FLAG_DECLINE_SCOPE: lambda: os.getenv("R1_DECLINE_SCOPE"),
    FLAG_INTENT_TAIL_V3: lambda: os.getenv("R1_INTENT_TAIL_V3"),
    FLAG_OWN_COURSE: lambda: os.getenv("R1_OWN_COURSE"),
    FLAG_DIG_FIRST: lambda: os.getenv("R1_DIG_FIRST"),
    FLAG_F4_ORGANIC: lambda: os.getenv("R1_F4_ORGANIC"),
    FLAG_STALL_MEMORY: lambda: os.getenv("R1_STALL_MEMORY"),
    FLAG_LOW_OFFER_READER: lambda: os.getenv("R1_LOW_OFFER_READER"),
    FLAG_PRICE_STORY: lambda: os.getenv("R1_PRICE_STORY"),
    FLAG_ASK_KIND_NOTE: lambda: os.getenv("R1_ASK_KIND_NOTE"),
    FLAG_NO_BARE_REPROACH: lambda: os.getenv("R1_NO_BARE_REPROACH"),
    FLAG_TANGENT: lambda: os.getenv("R1_TANGENT"),
    FLAG_STALL_GAP: lambda: os.getenv("R1_STALL_GAP"),
    FLAG_WRAPUP_NEXT_STEPS: lambda: os.getenv("R1_WRAPUP_NEXT_STEPS"),
    FLAG_LAST_POINT_V2: lambda: os.getenv("R1_LAST_POINT_V2"),
    FLAG_FAREWELL_EXIT_V2: lambda: os.getenv("R1_FAREWELL_EXIT_V2"),
    FLAG_FOREIGN_PRICE: lambda: os.getenv("R1_FOREIGN_PRICE"),
    FLAG_INTENT_TAIL_V4: lambda: os.getenv("R1_INTENT_TAIL_V4"),
    FLAG_QUESTION_DIET_V2: lambda: os.getenv("R1_QUESTION_DIET_V2"),
    FLAG_FIGURE_MEMORY: lambda: os.getenv("R1_FIGURE_MEMORY"),
    FLAG_CURIOSITY_TIMING: lambda: os.getenv("R1_CURIOSITY_TIMING"),
    FLAG_EASED_ACK_V2: lambda: os.getenv("R1_EASED_ACK_V2"),
    FLAG_DIG_GATE_V2: lambda: os.getenv("R1_DIG_GATE_V2"),
    FLAG_FIGURE_NOT_MINE: lambda: os.getenv("R1_FIGURE_NOT_MINE"),
    FLAG_END_ASIDE_V2: lambda: os.getenv("R1_END_ASIDE_V2"),
    FLAG_COACH_AFTER_INROLE: lambda: os.getenv("R1_COACH_AFTER_INROLE"),
    FLAG_EXIT_WRAP_V2: lambda: os.getenv("R1_EXIT_WRAP_V2"),
    FLAG_FAREWELL_READ_V3: lambda: os.getenv("R1_FAREWELL_READ_V3"),
    FLAG_ANCHOR_TIME_AWARE: lambda: os.getenv("R1_ANCHOR_TIME_AWARE"),
    FLAG_CONTACT_READER_V2: lambda: os.getenv("R1_CONTACT_READER_V2"),
    FLAG_TIME_CUE_V3: lambda: os.getenv("R1_TIME_CUE_V3"),
    FLAG_DECIDER_SPACING: lambda: os.getenv("R1_DECIDER_SPACING"),
    FLAG_CLAUSE_ORPHAN_V2: lambda: os.getenv("R1_CLAUSE_ORPHAN_V2"),
    FLAG_DIG_GATE_V3: lambda: os.getenv("R1_DIG_GATE_V3"),
    FLAG_COME_BACK_V2: lambda: os.getenv("R1_COME_BACK_V2"),
    FLAG_F3_WORDING: lambda: os.getenv("R1_F3_WORDING"),
    FLAG_GUARD_TIDY_V3: lambda: os.getenv("R1_GUARD_TIDY_V3"),
    FLAG_NO_ANSWER_READ: lambda: os.getenv("R1_NO_ANSWER_READ"),
    FLAG_ACK_PRESS: lambda: os.getenv("R1_ACK_PRESS"),
    FLAG_ASK_VOICE_GATE: lambda: os.getenv("R1_ASK_VOICE_GATE"),
    FLAG_TOPIC_REPEAT: lambda: os.getenv("R1_TOPIC_REPEAT"),
    FLAG_POST_BYE_QUIET: lambda: os.getenv("R1_POST_BYE_QUIET"),
    FLAG_INVENTED_OFFER_V2: lambda: os.getenv("R1_INVENTED_OFFER_V2"),
    FLAG_DISCOUNT_DISCIPLINE_V2: lambda: os.getenv("R1_DISCOUNT_DISCIPLINE_V2"),
    FLAG_CLOSE_WINDOW_EVIDENCE: lambda: os.getenv("R1_CLOSE_WINDOW_EVIDENCE"),
    FLAG_UPGRADE_V2: lambda: os.getenv("R1_UPGRADE_V2"),
    FLAG_RESTATE_TRIM: lambda: os.getenv("R1_RESTATE_TRIM"),
    FLAG_COMMIT_UPGRADE: lambda: os.getenv("R1_COMMIT_UPGRADE"),
    FLAG_TEMPERAMENT: lambda: os.getenv("R1_TEMPERAMENT"),
    FLAG_TEMPERAMENT_PLAN: lambda: os.getenv("R1_TEMPERAMENT_PLAN"),
    FLAG_TEMPERAMENT_THEMES: lambda: os.getenv("R1_TEMPERAMENT_THEMES"),
    FLAG_STRONG_EVIDENCE_V2: lambda: os.getenv("R1_STRONG_EVIDENCE_V2"),
    FLAG_BUYING_SIGNALS: lambda: os.getenv("R1_BUYING_SIGNALS"),
    FLAG_MOVE_CONDITION: lambda: os.getenv("R1_MOVE_CONDITION"),
    FLAG_PERK_HISTORY: lambda: os.getenv("R1_PERK_HISTORY"),
    FLAG_DISCOUNT_READ_V3: lambda: os.getenv("R1_DISCOUNT_READ_V3"),
    FLAG_DISCOUNT_TOTAL_RECONCILE: lambda: os.getenv("R1_DISCOUNT_TOTAL_RECONCILE"),
    FLAG_INDIA_PLAYBOOK: lambda: os.getenv("R1_INDIA_PLAYBOOK"),
    FLAG_CONCESSION_CONDITION: lambda: os.getenv("R1_CONCESSION_CONDITION"),
    FLAG_CALLBACK_AFTER_PRESSURE: lambda: os.getenv("R1_CALLBACK_AFTER_PRESSURE"),
    FLAG_IK_OFFERS: lambda: os.getenv("R1_IK_OFFERS"),
    FLAG_ENROL_EASIER: lambda: os.getenv("R1_ENROL_EASIER"),
    FLAG_PERSONA_TIMELINE_V3: lambda: os.getenv("R1_PERSONA_TIMELINE_V3"),
}


def _cut_repeat_note() -> str:
    """CUT_REPEAT_NOTE, frame-free with R1_LEARNER_VOICE_V2 (M032 SWEEP-15)."""
    return CUT_REPEAT_NOTE_V2 if flag_on(FLAG_LEARNER_VOICE_V2) else CUT_REPEAT_NOTE


def flag_on(name: str) -> bool:
    """An M032 rollback flag, read now: unset or anything but 0/off/false/no is on.

    A flag in ``_FLAG_DEFAULT_OFF`` (R1_WRAPUP_NEXT_ROUND) is off while unset instead.
    """
    raw = _FLAG_READS[name]() or ("0" if name in _FLAG_DEFAULT_OFF else "1")
    return raw.strip().lower() not in _FLAG_OFF_VALUES


# What the advisor's turn left open for her (S1 item 2), in the order the notes are added.
RESPOND_OFFER = "offer"
RESPOND_BACK_OFF = "back_off"
RESPOND_QUESTION = "question"
RESPOND_ANSWERED = "answered"
_RESPOND_ORDER = (RESPOND_OFFER, RESPOND_BACK_OFF, RESPOND_QUESTION, RESPOND_ANSWERED)
# S1 item 5: a theme counts as said after this many of her lines voiced it.
CONCERN_THRESHOLDS = {CONCERN_PRESSURE: 2}
# The urgency levers that press again, so "take your time" in the same turn eases nothing.
_PRESSING_LEVERS = frozenset({"limited_spots", "application_deadline", "seasonal_discount"})
# SWEEP-1: the pushes that wait for her reaction to the advisor's answer, with their primaries.
# Never F1-COUNTER (the negotiation answers a price), the 19:00 stall, the time cue or a primary.
_REACT_PUSHES = {F2_PUSH: F2_PRIMARY, F3_PUSH: F3_PRIMARY, F4_PUSH: F4_PRIMARY}
# The S1 waits and holds spend slack only while every graded move still owed can land by R 10:00 at
# this many turns each (``RolePlayEngine._s1_slack``; reviews S1-R2 and S1R-4).
S1_FINISH_BY_SEC = FIDELITY_MIN_R_SEC
S1_FINISH_TURNS_PER_MOVE = 2.5
# M032 S2 item 5: the family whose worry a negotiation stall voiced (the F4 pair's reasons, money).
_STALL_FAMILY = {N_TIMING: "F4", N_DECISION_MAKER: "F4", N_MONEY: "F1"}
# SWEEP-4: a verdict opener in either of her last this-many lines gets VERDICT_USED_NOTE.
VERDICT_LOOKBACK = 2
# SWEEP-12: a soft tic (or "I'd rather") in this many of her last ``SOFT_TIC_LOOKBACK`` replies gets
# SOFT_TIC_NOTE.  "I'd rather" is steered only (``declines_call`` and the wait reader read it).
SOFT_TIC_LOOKBACK = 4
SOFT_TIC_REPEATS = 2
_RATHER = "I'd rather"
# Review S2R-8: notes that tell her not to open with a quick reaction or a verdict.
_OPENER_STEERING_NOTES = (HINGE_USED_NOTE, VERDICT_USED_NOTE, NOT_ANSWERED_NOTE)
_SAYS_RATHER = re.compile(r"\bi(?:'d| would) rather\b", re.IGNORECASE)
# Review S2R-6: a question of hers that a bare "yes" answers (no wh-word, no "or" alternative), and
# a lone advisor turn that is such a yes ("Yeah.", "Yep, sure.", "Right.").
_NOT_YES_NO = re.compile(r"\b(?:what|why|how|where|when|who|whom|which|whose|or)\b", re.IGNORECASE)
_YES_LIKE_TURN = re.compile(
    r"^\W*(?:(?:yeah|yep|yup|yes|yah|ya|sure|right|correct|absolutely|definitely|exactly|"
    r"of course|indeed|true|haan|ji)\b\W*){1,3}$",
    re.IGNORECASE,
)
# Review S2R-5: item 4's "the advisor already told you something about ..." only once the advisor
# said every must-say figure of the owed primary himself (F2's "six months" until S2P), so she never
# puts a course fact he did not say in his mouth (D-M032-7).
_NUMBER_WORDS = {
    "one": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
    "ten": "10",
    "eleven": "11",
    "twelve": "12",
}


def _figure_pattern(figure: str) -> re.Pattern[str]:
    """A reader for a must-say figure in the advisor's words ("six months": "6-month" too)."""
    parts = []
    for word in figure.split():
        digit = _NUMBER_WORDS.get(word.lower())
        if digit is not None:
            parts.append(f"(?:{re.escape(word)}|{digit})")
        else:
            parts.append(re.escape(word.rstrip("s")) + "s?")
    return re.compile(r"\b" + r"[\s-]{1,3}".join(parts) + r"\b", re.IGNORECASE)


_PREEMPT_FIGURES: dict[str, re.Pattern[str]] = {
    figure: _figure_pattern(figure)
    for spec in PLAN
    if spec.worry and spec.role == "primary"
    for figure in spec.must_say
    if not figure.startswith("$")
}
# SWEEP-13: at most this many careful-buyer notes per session, never on two learner turns in a row;
# and the "payment" curiosity topic waits while the latest price the advisor named is under this.
IMPLAUSIBLE_NOTE_LIMIT = 2
CHEAP_PRICE_USD = 1000
# MF4: the website's list price she may have checked aloud (``_figures_said_note``).
LIST_PRICE_USD = 9000
# Review of MF4: the advisor asks where her figure comes from ("how do you know?", "where did you
# see that?"), so the figures she said are given back on that turn too.
_FIGURE_SOURCE_QUESTION = re.compile(
    r"\b(?:how (?:do|did) you (?:know|hear|find)|where (?:did|have) you (?:see|hear|get|find|read)|"
    r"who told you|on (?:the|our) (?:website|site)|from (?:the|our) (?:website|site))\b",
    re.IGNORECASE,
)
# SWEEP-14: an advisor turn this long gets the long length line.
LONG_ADVISOR_WORDS = 60
# The learner sentence-count histogram's last bucket (``SENTENCE_BUCKETS`` or more).
SENTENCE_BUCKETS = 4


@dataclass(frozen=True)
class _LostHalf:
    """What a plan whose reply was cancelled before any audio had read and handed over (S1 item 7).

    ``text`` is the first half of the candidate's answer, held in memory only until the next turn
    is planned (never logged or stored); the rest are turn indices, seconds and topic ids.
    ``hold``: the one-turn hold the lost plan spent on the owed move (its kind, the move and the
    key it was counted under), given back so that the reply that is heard can hold it again.
    """

    turn: int
    text: str
    seconds: float | None
    first_probes: tuple[str, ...]
    reveal_topics: tuple[str, ...]
    kinds: frozenset[str]
    issued: str | None
    intent_key: str | None
    hold: tuple[str, str, str] | None = None
    # Review S2R-6: the S2 state its planning used up (``RolePlayEngine._turn_s2_undo``).
    s2_undo: tuple[Any, ...] | None = None
    # M032 S2P (review S2P-R5): the price conflict the lost half raised, (kind, usd, earlier usd).
    conflict: tuple[str, int, int | None] | None = None


# M032 SWEEP-17 item 6 (flag R1_PROBE_FIRST): the advisor says he never gave the figure she used
# ("I never said six months", "I didn't mention eight months, I was talking about minutes"),
# with the same negative lookahead as the other arm, so a sales point ("I didn't mention the six
# months earlier, but there's also EMI") is none.
_CHALLENGE_FIGURE = re.compile(
    r"\bi (?:didn'?t|did not|never) (?:say|said|mention|mentioned|tell you|told you) "
    r"(?:anything about )?(?:the )?(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|"
    r"eleven|twelve|eighteen|twenty[- ]four|twenty)[\s-]+(?:months?|weeks?)\b"
    r"(?!.*\b(?:but|earlier|before|yet|however|also)\b)",
    re.IGNORECASE,
)


# M032 SWEEP-25 A2: the advisor agrees to e-mail what she asked for ("Sure, I can do that.", "Of
# course, will do."): a short turn that opens with an agreement, asks nothing and declines nothing
# ("Sure, but let's decide now." is no agreement).
_AGREES = re.compile(
    r"^\W*(?:(?:sure|of course|yes|yeah|yep|absolutely|definitely|no problem|no worries|"
    r"will do|i can do that|i(?:'ll| will) do that|done|okay|ok|alright)\b[\s,.!]*){1,4}",
    re.IGNORECASE,
)
_AGREE_DECLINE = re.compile(
    r"\b(?:but|however|instead|rather|can'?t|cannot|won'?t|not|no need|"
    r"let'?s (?:decide|do it|finish|close|lock|go ahead)|decide (?:now|today|right now)|"
    r"enrol\w*|pay|payment|sign up)\b",
    re.IGNORECASE,
)
AGREE_MAX_WORDS = 15


def agrees_to_send(text: object) -> bool:
    """SWEEP-25 A2: a short advisor turn that agrees to send what she asked for."""
    folded = fold(text)
    return (
        "?" not in folded
        and word_count(folded) <= AGREE_MAX_WORDS
        and _AGREES.match(folded) is not None
        and _AGREE_DECLINE.search(folded) is None
    )


def challenges_figure(text: object) -> bool:
    """The advisor says he never said the course length she used (SWEEP-17 item 6)."""
    return any(_CHALLENGE_FIGURE.search(fold(sentence)) for sentence in split_sentences(text))


def challenges_learner(text: object, *, figure: bool = False) -> bool:
    """The advisor pushes back on something the learner said or on how the learner asks.

    ``figure`` (M032 SWEEP-17, probe first) also reads "I never said six months".
    """
    if figure and challenges_figure(text):
        return True
    return any(_CHALLENGE.search(fold(sentence)) for sentence in split_sentences(text))


class TurnMode(str, Enum):
    SAY_ONLY = "say_only"
    INTENT = "intent"
    LLM_REPLY = "llm_reply"
    EXIT = "exit"


@dataclass(frozen=True)
class LearnerIntent:
    """What the model must voice this turn (R1-Q).

    ``brief`` is a plain-language goal written by the worker (never candidate text);
    ``must_say`` are figures that must be written exactly; ``markers`` are all-of groups of
    any-of regexes that prove the move was raised (``r1_scheduler.markers_match``);
    ``fallbacks`` are the scripted variants to append, in the order to try them, if the
    reply misses the markers, and ``fallback`` is the first of them.
    """

    kind: str
    brief: str
    must_say: tuple[str, ...]
    markers: tuple[tuple[str, ...], ...]
    fallback: str
    fallbacks: tuple[str, ...] = ()
    forced: bool = False
    # M032 S2 item 3: ``brief`` is an owed worry, rendered as an objective (``WORRY_LINE``).
    worry: bool = False
    # Simulation diagnosis 2 (HF3, U1; R1_INTENT_TAIL_V3): short statements that complete the
    # markers when her reply already made the point (``intent_tail``).
    completions: tuple[str, ...] = ()


@dataclass(frozen=True)
class TurnPlan:
    """What the learner does on one candidate turn (see the module docstring)."""

    turn: int
    mode: TurnMode
    reasons: tuple[str, ...]
    scripted_text: str
    move_id: str | None
    commitment_level: Level | None
    resolves_commitment: bool
    reminder: str | None
    guard_ctx: GuardContext
    voice: str = "learner"
    aside: bool = False
    character_break: str | None = None
    intent: LearnerIntent | None = None
    # R1-Q: the negotiation spec an INTENT plan voices (a stall reason, the e-mail yes ...), if any.
    negotiation_id: str | None = None
    # The scripted interviewer line an aside speaks (L-ASIDE-COACH or L-ASIDE-END).
    line_id: str | None = None
    # Voice barge-in: an owed move this plan does not voice but may complete.  The advisor cut the
    # learner off while she was raising it and she is told to finish (or repeat) her point: when the
    # played text proves the move it counts as delivered then (``record_spoken``), never twice.
    credit_move_id: str | None = None
    # M032 SWEEP-13: which learner prefix the session sends (``learner_prefix(offer_realism=...)``),
    # latched for the whole session so the prefix stays byte-stable.
    offer_realism: bool = False
    # M032 SWEEP-13: this plan's reminder carries a careful-buyer note (counts and the trust theme).
    implausible: bool = False
    # M032 S2P: the session's latched card and prefix sentences (``learner_prefix(probe_first=...,
    # price_check=...)``, SWEEP-17 and SWEEP-21), and the probe this plan voices (S2.10: its family,
    # or None), which delivers no graded move.
    probe_first: bool = False
    price_check: bool = False
    probe: str | None = None
    # M032 SWEEP-8: the session's latched card timeline (``learner_prefix(timeline_v2=...)``).
    timeline_v2: bool = False
    timeline_v3: bool = False
    # M032 S3: a scripted LEARNER line the session says before this aside (S3.4: her one-line
    # hang-up before Christy's question), and whether the learner carries on right after the aside
    # (S3.3's resume and SWEEP-24's last point: the session asks ``continuation_plan``).
    prelude_line: str | None = None
    continuation: bool = False
    # M037 S12 review: a staged session's plan; the session's model call then carries the staged
    # prefix (``r1_prompts.staged_learner_prefix``), never the legacy one. Never set with
    # R1_STAGED_ROLEPLAY off.
    staged_prefix: bool = False

    @property
    def needs_llm(self) -> bool:
        return self.mode in (TurnMode.INTENT, TurnMode.LLM_REPLY)

    @property
    def exit_roleplay(self) -> bool:
        return self.mode is TurnMode.EXIT


def plan_signature(plan: TurnPlan) -> tuple:
    """Return decision fields for comparison or logging; timing-dependent reasons are excluded."""
    return (
        plan.mode, plan.move_id, plan.negotiation_id, plan.intent, plan.probe,
        plan.aside, plan.line_id, plan.credit_move_id, plan.exit_roleplay,
        plan.prelude_line, plan.continuation, plan.scripted_text,
    )


@dataclass(frozen=True)
class Speech:
    """The text to hand to ``session.say``, and how it was built.

    ``model_text`` is what survived the guard of the model's reply, ``tail_text`` the scripted
    line or variant appended after it (an intent's fallback), ``guard`` the guard result.
    """

    text: str
    model_text: str
    tail_text: str
    guard: GuardResult | None
    voice: str = "learner"


class RolePlayEngine:
    """Deterministic content decisions for one R1 role-play."""

    def __init__(
        self,
        persona: RenderedPersona,
        *,
        candidate_first_name: str = "",
        seed: str = "",
        keep_excerpts: bool = False,
        staged: bool | None = None,
        pickup_s: float = 0,
        roleplay_cap_sec: float = 2055,
    ) -> None:
        from r1_stages import StageDirector
        self._staged_roleplay = flag_on(FLAG_STAGED_ROLEPLAY) if staged is None else staged
        self.director = (
            StageDirector(pickup_s=pickup_s, roleplay_cap_sec=roleplay_cap_sec)
            if self._staged_roleplay else None
        )
        self._staged_pickup_frozen = False
        self.persona = persona
        if self._staged_roleplay:
            from r1_tracker import StagedFactTracker
            self.staged_facts = StagedFactTracker(persona)
            self._staged_followups = set()
            # D4: what she was heard saying on her last learner turns (normalized), so no line
            # is said verbatim again within REPEAT_WINDOW turns.
            self._staged_recent: list[str] = []
            self._staged_recent_sentences: list[tuple[str, ...]] = []
            self._staged_recent_text: list[str] = []
            # S12: what was heard of an owed move before a cut, by move id.
            self._staged_cut_text: dict[str, str] = {}
            # S12: per turn the generated text and the authored tail appended to it, and how
            # each heard learner turn was voiced (``staged_voicing`` in the admin log).
            self._staged_tails: dict[int, tuple[str, str]] = {}
            # S12b: the context a told fact's tail was judged against (so the turn that
            # completes the fact is the one recorded), and the advisor's last few turns
            # (in memory only: what he said himself is no disclosure of hers).
            self._staged_fact_ctx: dict[int, str] = {}
            # S12b: turns whose generated reply already said the authored line in her own words.
            self._staged_credited: set[int] = set()
            # Peer review 1a: how each credited turn was credited (test_stated, carried or
            # unsaid), and the counts of heard credited turns by kind (admin log, no text).
            self._staged_credit_kind: dict[int, str] = {}
            self._staged_credited_counts: dict[str, int] = {}
            # S12b: every sentence she was heard saying in this call (normalised, bounded), so
            # an authored line is never heard twice in a call when another wording is left.
            self._staged_heard_all: set[str] = set()
            # S12c: how her last few heard replies began (first three words, as said), so the
            # reminder can ask her to begin this one another way.
            self._staged_openers: list[str] = []
            self._staged_lines_long: list[str] = []
            self._staged_advisor_recent: list[str] = []
            # S12b review: his last turn told her nothing ("Okay.", "Enrol?").
            self._staged_said_nothing = False
            self._staged_voice_log: list[list] = []
            self._staged_voicing_counts: dict[str, int] = {}
            self._staged_blocked_counts: dict[str, int] = {}
            # Peer review 5: facts whose strongest hint was cut after its identifying part (and
            # not told in full since): known only as far as they were heard.
            self._staged_hint_cut: set[str] = set()
            self._staged_learner_last = ''
            self._staged_learner_turn = None
            # S05 staged enrolment: candidate observations commit on their turn; an outcome,
            # rescue or confirmation only on audible proof (``_staged_record_spoken``).
            self._staged_enrol = dict(
                outcome=None, reason=None, condition_ids=[], condition_id=None, line_id=None,
                ask_turn=None, spoken_turn=None, decided_turn=None, call_ask_turn=None,
                rescue_turn=None, rescue_fact=None, rescue_responses=0, next_step_turn=None,
                confirm_turn=None, after_turn=None, cut_turn=None, red_flags=[], history=[])
            self._staged_proposals: dict[int, dict] = {}
            # S06 call map: per engine turn its R clock, the stage its candidate evidence
            # belongs to and the stage its spoken reply belonged to; the learner rows the
            # session wrote for each reply; the two deterministic score readers' hits.
            self._staged_turn_clock: dict[int, list] = {}
            self._staged_learner_rows: dict[int, int] = {}
            self._staged_score_reads: dict[str, list[int]] = {
                'pricing_feasibility': [], 'follow_through': []}
        self.keep_excerpts = keep_excerpts
        self.candidate_first_name = candidate_first_name
        self.seed = seed or "r1"
        # Simulation diagnosis 1 (R1_MARKERS_V2, latched per session): the wider delivery markers.
        self._markers_v2 = flag_on(FLAG_MARKERS_V2)
        self._invented_v2 = flag_on(FLAG_INVENTED_OFFER_V2)
        self._discipline_v2 = flag_on(FLAG_DISCOUNT_DISCIPLINE_V2)
        self._close_evidence = flag_on(FLAG_CLOSE_WINDOW_EVIDENCE)
        self._commit_upgrade = flag_on(FLAG_COMMIT_UPGRADE)
        self._upgrade_v2 = flag_on(FLAG_UPGRADE_V2)
        self._restate_trim = flag_on(FLAG_RESTATE_TRIM)
        self._restatements_trimmed = 0
        self._plan_restatement_heard = False
        self._upgrade_attempt_turns: list[int] = []
        self._strong_v2 = flag_on(FLAG_STRONG_EVIDENCE_V2)
        self._move_condition = flag_on(FLAG_MOVE_CONDITION)
        self._perk_history = flag_on(FLAG_PERK_HISTORY)
        self._discount_read_v3 = flag_on(FLAG_DISCOUNT_READ_V3)
        self._total_reconcile = flag_on(FLAG_DISCOUNT_TOTAL_RECONCILE)
        self._india_playbook = flag_on(FLAG_INDIA_PLAYBOOK)
        # Owner 2026-11-24 (latched per session, like R1_INDIA_PLAYBOOK): the callback after
        # pressure, the turn its line was heard and its slot; and the IK offers readers.
        self._callback_after_pressure = flag_on(FLAG_CALLBACK_AFTER_PRESSURE)
        self._callback_turn: int | None = None
        self._callback_slot: str | None = None
        # The role-play turns whose line the open callback capped at MEDIUM (review 2026-11-24:
        # the rehearsal leak metric mirrors ``_commitment_cap`` from these, not from the booking).
        self._callback_open_turns: list[int] = []
        self._ik_offers = flag_on(FLAG_IK_OFFERS)
        # Owner 2026-11-30 (R1_ENROL_EASIER): the easier yes, legacy flow only (a staged session
        # grades with its own policy and never reads it).
        self._enrol_easier = flag_on(FLAG_ENROL_EASIER) and not self._staged_roleplay
        self._not_enrol_asks = 0
        self._turn_time_offer = False
        self._time_offer_notes = 0
        self._concession_condition = flag_on(FLAG_CONCESSION_CONDITION)
        self._condition_planned: list[dict[str, Any]] = []
        self._upgrade_condition_used = False
        self._condition_acknowledged: set[str] = set()
        self._buying_signals = flag_on(FLAG_BUYING_SIGNALS)
        self._buying_signals_log: list[dict[str, Any]] = []
        self._discount_question_turn: int | None = None
        self._strong_gaps: tuple[str, ...] | None = None
        families = (
            plan_families(persona.temperament, self.seed)
            if persona.temperament is not None and flag_on(FLAG_TEMPERAMENT_PLAN) else None
        )
        themes = (
            dict(pick_themes(persona.temperament, self.seed, families or FAMILIES))
            if persona.temperament is not None and flag_on(FLAG_TEMPERAMENT_THEMES) else None
        )
        if self._staged_roleplay:
            families, themes = ("F2", "F3", "F1", "F4"), None
        self.scheduler = OwedMoveScheduler(
            persona.decision_maker, markers_v2=self._markers_v2,
            evidence_window=self._close_evidence, families=families, themes=themes,
            stage_policy=self.director,
        )
        self.tracker = CoverageTracker(
            persona, seed=self.seed, invented_v2=self._invented_v2,
            discipline_v2=self._discipline_v2, perk_history=self._perk_history,
            discount_read_v3=self._discount_read_v3, strong_v2=self._strong_v2,
            total_reconcile=self._total_reconcile,
            india_playbook=self._india_playbook,
            ik_offers=self._ik_offers,
        )
        self.tracker.families_planned = families
        self.ledger = GuardLedger()
        self.turn = 0
        self.last_r = 0.0
        self._advisor_amounts: set[int] = set()
        # The word count of every planned turn (the substantive-turn count, the thin-advisor
        # evidence and the turn count), and of the turns that are not acknowledgement-only
        # (``plan_turn(backchannel=...)``), which the speech-to-text sanity check reads: a lone
        # "Okay." or "Yeah, go on." is a whole turn the candidate meant, not a long answer that
        # speech-to-text chopped into fragments.  Voice barge-in (min_words 0) commits each such
        # acknowledgement as its own turn, where the SDK used to bank it into the next one (owner
        # test 1eb18cd4: 7 of its 8 short role-play turns were acknowledgements, 21% short, and
        # ``stt_sanity`` failed a normal session).
        self._word_counts: list[int] = []
        self._stt_word_counts: list[int] = []
        self._turn_map: dict[int, int] = {}
        self._longest_turn_sec = 0.0
        self._asks: list[dict[str, Any]] = []
        self._stalls = 0
        self._commitment_level: Level | None = None
        self._commitment_ask_kind: AskKind | None = None
        self._commitment_first_level: Level | None = None
        self._upgrade_tried = False
        self._commitment_upgraded = False
        self._commitment_plan_asks: dict[int, AskKind | None] = {}
        self._commitment_turn: int | None = None
        self._violations = 0
        self._ai_questions = 0
        self._asides: list[dict[str, Any]] = []
        self._coach_played = False
        self._break_kind: str | None = None
        # ``_learner_control`` is set below, with the session's latched prefix (M032 SWEEP-13).
        # M032 S5: the plain prefix's prose, whatever R1_INTERVIEWER_VOICE says (the voice text
        # holds nothing private and Christy's natural sentences reuse its wording).
        self._interviewer_control = interviewer_control_prose()
        self.exit_requested = False
        # D3-EXIT1 (R1_FAREWELL_EXIT_V2): the role-play ended on the advisor's goodbye
        # (``exit_farewell``: the session merges L-EXIT and L-WRAP), and her short goodbye that
        # goes first when her last line was no goodbye (``exit_bye``, a line id).
        self.exit_farewell = False
        self.exit_bye: str | None = None
        self._courtesy_after_signoff = False
        # D3-ASIDE1 (b) (R1_COACH_AFTER_INROLE): the turn her in-role correction of a role mix-up
        # was planned, and the turn the coach aside played.
        self._inrole_corrected: int | None = None
        self._coach_turn: int | None = None
        # Repetition control: every learner sentence actually played, so the guard can drop
        # a sentence the learner already said; and how often a rotating line was used.
        self._spoken = SpokenMemory()
        self._fallbacks = 0
        self._fillers = 0
        # Intent-voiced moves: how often each move was handed to the model and how often its
        # scripted fallback had to be appended (counts only; logged, not posted).
        self._intent_uses: dict[str, int] = {}
        self._intent_fallbacks: dict[str, int] = {}
        # Curiosity: the topics already asked (or answered by the advisor) and the free replies
        # since the last one was suggested.
        self._curiosity_asked: set[str] = set()
        self._free_replies = 0
        self._free_at_last_curiosity = 0
        # L1: how often each topic was handed over (a topic is "asked" only once she asked it).
        self._curiosity_offered: dict[str, int] = {}
        # L2: the extra mid-discovery holds per owed move, and whether this advisor turn asked the
        # learner about herself (an intent then answers it first).
        self._discovery_holds: dict[str, int] = {}
        self._dig_now = False
        # L7: the turn the learner first said she would talk to her decision maker (the F4 push's
        # own markers: "my partner and I usually talk these things through" counts).
        self._decider_said_turn: int | None = None
        # L5: the latest monthly payment the advisor named and the turn it was named on.
        self._monthly_quote_usd: int | None = None
        self._monthly_quote_turn = 0
        # Negotiation (R1-Q): what is on the table, the stall reasons used and the commitment
        # on record.  ``_notes`` are this turn's situation notes for the reminder, and
        # ``_new_offer_usd`` the price an advisor turn added (the only "pleasant surprise" turn).
        self.negotiation = (
            Negotiation(persona.decision_maker, max_stall_rounds=persona.temperament.stall_rounds,
                        india_playbook=self._india_playbook)
            if persona.temperament is not None
            else Negotiation(persona.decision_maker, india_playbook=self._india_playbook)
        )
        self.negotiation.enrol_easier = self._enrol_easier
        self._notes: list[str] = []
        self._price_notes: list[str] = []
        self._new_offer_usd: int | None = None
        self._force_curiosity = False
        # R1-Q iteration 1.  How the learner's replies opened and which tic words they held
        # (the style rules vary the next reply), the ask that could not be answered before the
        # close window (a farewell inside the window answers it), and whether the advisor only
        # said they would check on the price (nothing granted: no thanks for a discount).
        self._styles: list[tuple[str, tuple[str, ...]]] = []
        self._pending_ask: AskKind | None = None
        self._nothing_granted = False
        # R1-Q iteration 2.  Whether each reply held a question and how often each tracked phrase
        # tic was used (the guard's question diet and phrase quotas); the hours-a-week figures the
        # advisor gave (the learner may repeat them); what the advisor already answered; the moves
        # held back once for a dig; the call ask of the current turn; the price talk of the turn;
        # and whether the learner turned a proposed call down.
        self._asked: list[bool] = []
        self._phrases: dict[str, int] = {}
        self._advisor_hours: set[float] = set()
        # Simulation diagnosis 1 (R1_ECHO_GUARD): the word stems of the advisor's latest turns
        # (memory only, never logged), and whether this turn's question offered her a choice.
        self._advisor_term_turns: list[frozenset[str]] = []
        self._advisor_said_turns: list[str] = []
        self._choice_offered = False
        # Simulation diagnosis 1 (R1_PRICE_ASKED_ONCE, L3): the turn of her last final-price
        # question and how many offers the negotiation held then (None: none asked).
        self._final_asked: tuple[int, int] | None = None
        self._answered: list[str] = []
        self._dig_deferred: set[str] = set()
        self._call_ask_now = False
        self._price_talk = False
        self._declined_calls = 0
        self._organic_pushes: list[str] = []
        # R1-Q iteration 3.  Whether the advisor's turn put a LOWER price on the table (the only
        # turn a reaction may call a price better), how many advisor turns in a row said (almost)
        # nothing, whether the learner's last reply was a goodbye (it is not said twice to a
        # silent advisor), whether the advisor asked who else decides this turn, and the topics
        # of the digs that already held an owed move back.
        self._fresh_price = False
        self._hollow_run = 0
        self._last_reply_closer = False
        # Simulation diagnosis 4.  D4-EXIT1: whether her last heard line ENDED on a farewell (her
        # short goodbye back is said only when it did not), how the role-play ended, and whether a
        # confirmed stop answered Christy's own question.  D4-GOODBYE1: the run of farewell or
        # courtesy advisor turns.  D4-DECIDER1: the turn her last line voiced the decider stall.
        self._last_reply_farewell = False
        self._exit_via_close = False
        self._end_explicit = False
        self._farewell_run = 0
        self._farewell_run_real = False
        self._farewell_run_exits = 0
        self._decider_voiced_turn: int | None = None
        self._decider_holds = 0
        self._cue_suppressed = 0
        self._decider_asked_now = False
        self._dig_deferred_topics: set[str] = set()
        # R1-Q final review round 1.  The tracked phrases of each reply (the guard's spacing window
        # for the stall phrases).
        self._phrase_history: list[tuple[str, ...]] = []
        # Owner test 7f2a25e6.  The owed move held back by each turn on which the advisor challenged
        # the learner, in order (at most ``MAX_CHALLENGE_DEFERRALS`` per session; one move can be
        # held by two challenges in a row).
        self._challenge_deferred: list[str] = []
        # Owner test 7f2a25e6 ("can you disconnect the call?").  The one-off L-ASIDE-END question
        # (when it played) or the explicit request that needed none, whether the question is still
        # open (a fragment leaves it open), and whether the candidate confirmed the stop.  A
        # confirmed stop exits the role-play into the wrap-up exactly as a farewell exit does
        # (``exit_requested``; owner decision 2026-10-29) and changes no grade, disclosure or
        # schedule state.  From 14:00, or with a commitment on record, an end request is a
        # farewell instead and reaches only what "bye" reaches.
        self._end_aside: dict[str, Any] | None = None
        self._end_pending = False
        # Whether L-ASIDE-END is still the last line said (``end_question_open``), and the plan
        # that made it stale (a reply lost before it was heard makes it fresh again).
        self._end_question_last = False
        self._end_stale_by: TurnPlan | None = None
        self.end_confirmed = False
        # M2 (owner and manager decisions of 2026-11-03).  Every L-ASIDE-WRAP offer made (R, what
        # triggered it, how it was answered), whether the latest one still waits for its answer,
        # the R of the last no (a declined L-ASIDE-END counts for the cool-down too), and whether
        # the candidate took the offer.  The "going nowhere" counters: advisor turns in a row that
        # raised nothing new, and the stall reasons the learner gave from 14:00 on.
        self._wrap_offers: list[dict[str, Any]] = []
        self._wrap_open = False
        self._wrap_declined_at: float | None = None
        self.wrap_accepted = False
        self._stale_run = 0
        self._late_stalls = 0
        # Whether the learner's last line raised something for the advisor to answer (an owed move
        # or a negotiation line): a quiet after it is the advisor thinking, not a pause to fill.
        self._raised_last = False
        # Voice barge-in (owner decision 2026-10-28).  Whether the advisor cut the learner's last
        # line off after part of it was heard, the owed move that line carried and did not
        # deliver, and the moves already held back once for a cut (at most once per move).  The
        # first two describe the last line only: the next ``plan_turn`` consumes them.
        self._learner_cut = False
        self._cut_move: str | None = None
        self._interrupt_deferred: set[str] = set()
        # The graded commitment line the candidate did not hear whole (a barge-in cut it before the
        # end, or the SDK cancelled it before any word was heard), and whether part of it WAS heard
        # (a cut): it is said again on the next turn, and only a cut line's revoice counts toward
        # ``COMMITMENT_REVOICE_LIMIT``.  And the plan whose reply was cancelled before any audio
        # (``reply_lost``), with what its planning consumed: a turn that answers nothing ("Okay.",
        # "Sorry?") gets that very plan again; any other turn is planned afresh, with the ask, the
        # next-step question, the stall counts and the close-ladder count the lost plan used up
        # given back.
        self._unheard_commitment: TurnPlan | None = None
        self._unheard_was_cut = False
        self._commitment_revoices = 0
        self._lost_plan: TurnPlan | None = None
        self._lost_undo: tuple[Any, ...] | None = None
        self._turn_undo: tuple[Any, ...] | None = None
        self._turn_ask: AskKind | None = None
        # M032 S1.  What this advisor turn left open for her (``RESPOND_*``) and the owed moves held
        # once to respond first (with a count per kind); whether her last line was a question that
        # did not carry an owed move, and the curiosity topics it asked; the themes of her lines;
        # the free replies that volunteered a stall; the turns whose idle primary waited for a
        # moment.  And for the split-answer replan: this turn's text (memory only, only while
        # R1_SPLIT_REPLAN is on), seconds, layers and issued move, and the half a lost reply left.
        self._turn_kinds: frozenset[str] = frozenset()
        self._respond_held: set[str] = set()
        self._respond_holds: dict[str, int] = {}
        self._her_question_topics: frozenset[str] = frozenset()
        self._last_owed_line = False
        self._concerns: dict[str, int] = {}
        self._volunteered_objections = 0
        self._moment_waits = 0
        self._split_replans = 0
        self._turn_text = ""
        self._turn_seconds: float | None = None
        self._turn_layers: tuple[int, tuple[str, ...], tuple[str, ...]] | None = None
        self._turn_issued: str | None = None
        self._turn_hold: tuple[str, str, str] | None = None
        self._lost_half: _LostHalf | None = None
        # SWEEP-1: the primary her last HEARD line delivered (None when it delivered none; a reply
        # lost before any audio changes nothing), and the pushes held for her reaction, by family.
        self._heard_primary: str | None = None
        self._push_react_holds: dict[str, int] = {}
        # Simulation adaptability (R1_TANGENT): this turn is a tangent; tangent turns and the owed
        # moves held for one, by family (counts only).
        self._tangent_now = False
        self._tangent_turns = 0
        self._tangent_holds: dict[str, int] = {}
        # Simulation diagnosis 3: the turn the advisor last named a figure (D3-LRN-QDIET,
        # D3-LRN-MONEY1), her comparisons with the $7,000 or what she heard once the price was
        # settled, and the turn of her last "what's included" question (R1_FIGURE_MEMORY).
        self._figure_turn = -1
        self._anchor_comments = 0
        self._included_turn: int | None = None
        # The advisor's figures she has named back in a heard line (memory only: amounts), and the
        # notes that kept her off them (a count).
        self._reacted_figures: set[int] = set()
        self._figure_memory_notes = 0
        # Review D3R-6: the advisor named the $7,000 (or less) this turn.
        self._anchor_named_now = False
        # Review D3R-8: her goodbye held back until the early-close stop is taken (a line id).
        self._early_close_bye: str | None = None
        # D3-LRN-ACK1 (R1_EASED_ACK_V2): the turn of her last pressure worry.
        self._pressure_turn: int | None = None
        # D3-LRN-FIG1 (R1_FIGURE_NOT_MINE): challenges of a length she never said (a count).
        self._figures_not_mine = 0
        # D3-LRN-CURIO1: curiosity topics handed over on a check-in after LATE_CHECKIN_SEC.
        self._late_checkin_topics = 0
        # D3-LRN-PRICE1 (R1_FOREIGN_PRICE): the turn the advisor last named the price in rupees.
        self._foreign_price_turn: int | None = None
        # R1_STALL_GAP: per heard reply, whether it said a stall (not today, think it over).
        self._stall_said: list[bool] = []
        # M032 S2 (learner voice).  SWEEP-13's prefix sentence is latched for the session (the
        # prefix is the DeepSeek cache prefix), and the guard's echo check reads that very prefix.
        self._offer_realism = flag_on(FLAG_OFFER_REALISM)
        # M032 S2P (SWEEP-17, SWEEP-21): latched for the session as well (see below).
        self._probe_first = flag_on(FLAG_PROBE_FIRST)
        self._price_conflict = flag_on(FLAG_PRICE_CONFLICT)
        # M032 SWEEP-8: the card's timeline wording, latched for the session as well.
        self._timeline_v2 = flag_on(FLAG_PERSONA_TIMELINE_V2)
        self._timeline_v3 = flag_on(FLAG_PERSONA_TIMELINE_V3)
        self.negotiation.timeline_v3 = self._timeline_v3
        if self._staged_roleplay:
            # M037 S12: the staged prefix's rules only; its public context (her profile) is
            # hers to say, so answering from it is never an echoed instruction.
            from r1_staged_content import STAGED_PREFIX
            self._learner_control = control_prose(STAGED_PREFIX)
        else:
            self._learner_control = control_prose(self.learner_prefix_text())
        # Item 7: the coach aside just played (the next reply carries on, no new greeting).
        self._after_coach = False
        # Item 4: the topics (``PREEMPTED_LABELS`` keys) the advisor talked about so far, this turn
        # included (review S2R-5: F3-PRIMARY fires exactly when its topic is fresh, so the very
        # turn that answered it counts), and the must-say figures the advisor said himself.
        self._preempted: set[str] = set()
        self._advisor_figures: set[str] = set()
        # Item 5: the family whose worry her last heard line raised, and whether this advisor turn
        # left it untouched.
        self._worry_family: str | None = None
        self._unanswered_worry = False
        self._condition_met_now = False
        # This turn's reading for the per-turn notes: a lone acknowledgement, a cut, the reading
        # itself (memory only, never logged), an ask.
        self._turn_backchannel = False
        self._turn_cut = False
        self._turn_reading = ""
        # SWEEP-4 (counts only): her heard lines that opened with a hinge, a verdict or "My worry
        # is"; the last flags steer the next reply.  And a sentence-count histogram (SWEEP-14).
        self._hinges: list[bool] = []
        self._verdicts: list[bool] = []
        self._voice_replies = 0
        self._doubt_openers = 0
        self._sentence_counts: dict[int, int] = {}
        # Item 8 (counts only): scripted tails appended to an intent reply, and how many of them
        # followed model text that had already asked a question.
        self._tails_appended = 0
        self._tails_trimmed = 0  # D3-LRN-TAIL1: tails cut to what her reply had not said
        self._tails_after_question = 0
        # Simulation diagnosis 2 (HF3, U1): how many of those tails were a short completion.
        self._completion_tails = 0
        # SWEEP-3: the turn she first said the not-today stall in a line of her own (F4-PRIMARY
        # still owed), the free replies that did so, the notes given, and the stall themes counted.
        self._timing_said_turn: int | None = None
        self._volunteered_timing = 0
        self._no_commit_notes = 0
        self._stall_themes: dict[str, int] = {}
        # SWEEP-5: the offer terms already reacted to (each once per session), and their counts.
        self._terms_used: set[str] = set()
        self._terms_counts: dict[str, int] = {}
        self._turn_terms: tuple[str, ...] = ()
        self._turn_terms_monthly = False
        # SWEEP-11: replies told to answer a lone "okay" or "hmm" briefly; whether her last heard
        # question was a yes/no one (a lone "Yeah." answers it; review S2R-6), and its normalised
        # question sentences, which a re-ask on a lone "okay" may repeat (review S2R-4; memory only,
        # like ``SpokenMemory``).
        self._ack_turn_notes = 0
        self._asked_yes_no = False
        self._last_questions: tuple[str, ...] = ()
        # Simulation diagnosis 5: this turn told her nothing (D5-LRN-ASSUME1); the question
        # sentences of each heard reply (D5-LRN-ACKFALL1, memory only); the still-unanswered topics
        # each heard reply raised (D5-LRN-TOPICREP1); the advisor said goodbye and has asked
        # nothing since (D5-LRN-POSTBYE1); and counts (memory only).
        self._turn_contentless = False
        self._question_history: list[tuple[str, ...]] = []
        self._topic_history: list[set[str]] = []
        self._bye_heard = False
        self._no_answer_turns = 0
        self._unvoiced_asks = 0
        self._bye_quiet_turns = 0
        # SWEEP-12: soft tics trimmed, and the soft tics (and "I'd rather") of each heard reply.
        self._soft_tic_trims = 0
        self._soft_history: list[tuple[str, ...]] = []
        # SWEEP-13: careful-buyer notes given, the turn of the last one, this turn's note, and the
        # latest price the advisor named (the "payment" topic waits while it is under $1,000).
        self._implausible_count = 0
        self._implausible_turn: int | None = None
        self._implausible_note = ""
        self._latest_price_usd: int | None = None
        # MF3: the amounts her last two heard lines named (``_anchor_situation_kwargs``).
        self._recent_amounts: list[frozenset[int]] = []
        # Review S2R-6: what this turn's planning used up of the S2 state (the coach flag, the
        # careful-buyer and offer-terms notes, the note counts), given back when its reply is lost.
        self._turn_s2_undo: tuple[Any, ...] | None = None
        # M032 S2P, probe first (D-M032-7).  R1_PROBE_FIRST and R1_PRICE_CONFLICT change the card
        # and the prefix (the DeepSeek cache prefix), so both are latched for the session, like
        # SWEEP-13's sentence; every probe-first behaviour reads the latched value, so a session is
        # one release or the other from start to end (``self._probe_first`` and
        # ``self._price_conflict`` are set above, before the prefix).  The state, ints and ids only:
        # the learner turn on which she last asked the price (S2.10's probe, SWEEP-20's redirect
        # probe, or her own question; SWEEP-22), her price questions the advisor answered with no
        # figure, the probes she said per family, the course lengths the advisor said (months), the
        # figures she was allowed to say (a check or a conflict) and said, and SWEEP-22's notes.
        self._price_asked_turn: int | None = None
        self._price_dodges = 0
        self._probes: dict[str, int] = {}
        self._advisor_months: set[float] = set()
        self._figures_said: set[int] = set()
        self._figures_said_notes = 0  # MF4: replies reminded of the figures she said
        # Review of MF4: she named the website's $9,000 before the advisor ever said it, so it is
        # hers from the website; repeating his own $9,000 is no website claim.
        self._website_said = False
        self._anchor_after_advisor = False  # her anchor came after he named the $7,000 himself
        self._figure_source_asked = False
        self._durations_said: set[float] = set()
        self._allowed_extra: frozenset[int] = frozenset()
        self._price_reflexes = 0
        self._price_first_turns = 0
        self._figure_challenges = 0
        self._redirect_probes = 0
        # The kind of the last price the advisor named that SWEEP-13's reader called far below
        # ("low" or "free"; None after an ordinary offer), the family of the probe her last heard
        # line asked, whether that line held a figure the advisor never said, and this turn's
        # price conflict (SWEEP-21) with its note.
        self._last_price_kind: str | None = None
        self._free_turn: int | None = None  # the turn of the last "free" (review S2P-R1)
        # The F1-ANCHOR form planned on a turn, as (turn, anchor id, the stated price it checked),
        # noted on the negotiation when that line is heard (review S2P-R2, naturalness).
        self._anchor_planned: tuple[int, str, int | None] | None = None
        self._last_probe_family: str | None = None
        self._last_line_unsaid_figure = False
        self._turn_conflict: tuple[str, int, int | None] | None = None
        self._conflict_note = ""
        self._asks_number_now = False  # SWEEP-19 item 6: this turn asked what number works for her
        self._number_moment = False  # ... before the anchor, with probe first: the F1 step answers
        self._split_turn: int | None = None  # the lost first half's turn of a continuation
        # M032 S3, endings (ints and booleans only).  SWEEP-25 A2: the turn of her own request for
        # the details by e-mail, until the advisor's next turn answers it, and whether he agreed;
        # B: reaction sentences the guard took out before the 19:00 WEAK line.  SWEEP-27: free
        # replies told she is short on time.
        self._email_request_turn: int | None = None
        self._learner_asked_email = False
        # Simulation diagnosis 2 (ST1 (2), R1_STALL_MEMORY): the advisor promised to send the
        # details in writing, so the WEAK line does not ask for them again.
        self._advisor_promised_email = False
        self._commit_reaction_dropped = 0
        self._short_on_time_notes = 0
        # S3.1 and S3.2: the closing state, whether her last heard line signed off (a line that
        # carried no owed move or negotiation line), how often each state was entered, and the
        # closes read in role.  S3.3: the learner line owed right after an aside (("resume", None)
        # or ("last_point", move id)).  SWEEP-24: the last point asked for and whether the next
        # real turn ends the role-play.  S3.4: abusive turns, and whether she is cool after a
        # resumed hang-up.
        self._closing = CLOSING_OPEN
        self._closing_states: dict[str, int] = {}
        self._last_reply_signoff = False
        self._handover_closes = 0
        self._mutual_goodbyes = 0
        self._winding_replies = 0
        self._continuation_due: tuple[str, str | None] | None = None
        self._last_point: dict[str, Any] | None = None
        self._exit_after_last_point = False
        self._late_end_requests = 0
        self._abuse_count = 0
        self._cool = False
        self._hangup_prelude = False
        self._unclear_offer = 0  # review S3R-2: the early-close question a bare yes heard again
        # M032 S7L, learner follow-ups (ints and booleans only).  SWEEP-10: whether this turn has
        # the roles the wrong way round, and the reminders that got the role note.
        self._role_confused = False
        self._role_confusion_turns = 0
        # SWEEP-33: the scripted yields, the cut they re-arm for the next real turn, and a carried
        # first half (S1 item 7) kept for it.
        self._floor_yields = 0
        self._floor_rearm: tuple[bool, str | None] | None = None
        self._floor_half: _LostHalf | None = None
        # SWEEP-7: her open question (topic, label, the turn that asked it, the turn that dodged
        # it, whether she already came back to it), the topics spent, the counts, and this turn's
        # come-back (its topic for the guard).
        self._open_q: dict[str, Any] | None = None
        self._come_back_spent: set[str] = set()
        self._open_q_dodged = 0
        self._open_q_reasked = 0
        self._dodge_now = False
        self._come_back_topic = ""
        self._last_heard_turn: int | None = None
        # SWEEP-6: the "what number works for you?" notes given.
        self._your_number_notes = 0
        # SWEEP-9: who is calling is known (latched), she asked, and the opening notes used.
        self._caller_known = False
        self._caller_intro = ""
        self._asked_who = False
        self._opening_notes: dict[str, int] = {}
        self._how_spent = False

    # ------------------------------------------------------------------- properties
    def start_staged_roleplay(self, pickup_s: float, roleplay_cap_sec: float) -> None:
        """Freeze the effective schedule once, even if transition code built the engine."""
        if not self._staged_roleplay or self._staged_pickup_frozen:
            return
        if self.turn:
            raise ValueError('staged_schedule_already_started')
        from r1_stages import StageDirector
        self.director = StageDirector(pickup_s=pickup_s, roleplay_cap_sec=roleplay_cap_sec)
        self.scheduler.stage_policy = self.director
        for move_id, deadline in self.director.deadlines.items():
            state = self.scheduler._states[move_id]
            state.spec = replace(state.spec, deadline_sec=deadline)
        self._staged_pickup_frozen = True

    def learner_prefix_text(self) -> str:
        """The session's learner prefix, with the session's latched S2 and S2P sentences."""
        if self._staged_roleplay:
            from r1_prompts import staged_learner_prefix
            return staged_learner_prefix(self.persona)
        return learner_prefix(
            self.persona,
            offer_realism=self._offer_realism,
            probe_first=self._probe_first,
            price_check=self._price_conflict,
            timeline_v2=self._timeline_v2,
            timeline_v3=self._timeline_v3,
        )

    def _price_probe_answer_due(self, turn: int, *, before_anchor: bool = True) -> bool:
        """SWEEP-19 item 4: her last heard line asked the price (before the anchor, unless
        ``before_anchor`` is False), so an amount in this advisor turn needs no pricing word ("It's
        around 6000 dollars"), as after the anchor.  Review S2P-R4/R5: a continuation whose lost
        first half was the turn right after her question answers it too."""
        asked = self._price_asked_turn
        split = self._split_turn
        return (
            self._probe_first
            and asked is not None
            and (asked == turn - 1 or (split is not None and asked == split - 1))
            and not (before_anchor and self.scheduler.is_delivered(F1_ANCHOR))
        )

    @property
    def commitment_resolved(self) -> bool:
        return self.scheduler.commitment_resolved

    @property
    def commitment_level(self) -> Level | None:
        return self._commitment_level

    def price_read_inputs(self, turn_index: int | None = None) -> tuple[frozenset[int], bool]:
        """How the negotiation reads prices in a candidate row: ``(own_amounts, require_cue)``.

        M032 S4, for the turn reader's shadow comparison only (read-only; nothing here plans or
        changes a turn): the learner's own figures so far (the advisor repeating one makes no
        offer) and whether a sentence needs a pricing word, which it does until the turn after the
        learner's $7,000 anchor, exactly as ``_observe_negotiation`` passes them to
        ``parse_price_offers``.  ``turn_index`` is the row's transcript index: the engine turn it
        was planned as, else the next one.
        """
        turn = next(
            (planned for planned, index in self._turn_map.items() if index == turn_index),
            self.turn + 1,
        )
        anchor = self.scheduler.deliveries_by_id().get(F1_ANCHOR)
        after_anchor = anchor is not None and turn > anchor.turn
        return frozenset(self.negotiation.own_amounts), not after_anchor

    def _commitment_cap(self) -> Level:
        """The highest commitment level a model sentence may reach.

        The stall (WEAK) until a scripted line is on record; afterwards the recorded level, so
        the learner can confirm the call it has already booked ("Great, talk to you Thursday
        then.") instead of being cut off into a guard hit that counts toward the gate.  The
        scripted lines themselves are never guarded.  While ``_callback_open`` (owner 2026-11-24)
        it is at least MEDIUM, so she can agree to and confirm a callback time; STRONG stays out.
        """
        on_record = self._commitment_level
        cap = Level.WEAK if on_record is None else max(Level.WEAK, on_record)
        if self._callback_open():
            # Owner 2026-11-24: she may agree to (and later confirm) a callback time, never more.
            cap = max(cap, Level.MEDIUM)
        return cap

    def _callback_open(self) -> bool:
        """R1_CALLBACK_AFTER_PRESSURE: a pressured advisor has her WEAK line on record.

        She then agrees to a reasonable callback time (the level on record stays WEAK and she never
        enrols).  Pressure is ``CommitmentEvidence.pressured``'s own reading; her own explicit
        decline of a call (``call_declined``) before the booking still holds.  Once her agreement
        was heard (``_callback_turn``) it stays open (review 2026-11-24): "please don't call
        before seven" while she moves the call reads as a decline, and closing the callback then
        would turn her confirmation into a guard hit.  A WEAK that is only unearned (a terse
        advisor, too little evidence) keeps the previous behaviour.
        """
        return (
            self._callback_after_pressure
            and self._commitment_level is Level.WEAK
            and (self.tracker.invented_offer or self.tracker.coercive_urgency)
            and (self._callback_turn is not None or not self.negotiation.call_declined())
        )

    def _callback_next_step_note(self) -> str:
        """The reminder's next-step note: the callback note while ``_callback_open``."""
        if self._callback_open():
            return CALLBACK_NEXT_STEP_NOTE.format(decision_maker=self.persona.decision_maker)
        return NEXT_STEP_NOTE

    def _confirming(self) -> bool:
        """A call or a start is agreed (MEDIUM or STRONG on record): the learner only confirms."""
        return self._commitment_level in (Level.MEDIUM, Level.STRONG)

    def guard_context(
        self,
        phase: str = "roleplay",
        *,
        mode: str = "reply",
        turn: int | None = None,
        reminder: str | None = None,
        quiet_empty: bool = False,
        released: Iterable[str] | None = None,
        confirm: bool = False,
        free_reply: bool = False,
        carries_move: bool = False,
        reask: tuple[str, ...] = (),
        must_say: tuple[str, ...] = (),
        winding: bool = False,
        closing_exempt: bool = False,
        reaction_only: bool = False,
        reask_topic: str = "",
    ) -> GuardContext:
        """The guard context for an LLM reply now.

        M032 S3: ``winding`` and ``closing_exempt`` (R1_CLOSING_STATE: the advisor is closing the
        call, so one short goodbye passes), ``reaction_only`` (R1_COMMIT_REACTION_V2: the 19:00
        reaction before the WEAK line says no goodbye), and Christy's wrap-up and closing name the
        hiring team only in L-CLOSE (R1_WRAPUP_ONE_MENTION, ``one_mention``).

        M032 S2P (SWEEP-17, the session's latched R1_PROBE_FIRST): the card's figures are gone, so
        the context carries the amounts and course lengths this reply may say beyond it (the plan's
        ``must_say`` on the check or conflict path, what she already said on such a path, this
        turn's conflict figures, the advisor's lengths); and while a price rise is open (SWEEP-21)
        ``offer_usd`` is the later of the latest total and the latest offer.

        M032 S2: ``carries_move`` says the plan voices or may complete an owed move (SWEEP-12 never
        trims a soft tic from such a reply); the S2 flags are read here, once per plan.

        Its ``control_texts`` are the private instruction prose of the prompts in play
        (never the words the model is meant to say), for the guard's echo check.
        ``quiet_empty`` is for an intent reply: an empty result stays empty, because the
        session appends the intent's own scripted variant instead of "Sorry, what were you
        saying?".

        ``released`` (a plan's own call) is the deep needs that may be told in THIS reply, the ones
        the turn asked about: a need told earlier is not told again, and one never asked about
        is never dumped (R1-Q iteration 1).  Without it every unlocked need counts as released.
        """
        if mode != "reply":
            released_topics: frozenset[str] = frozenset()
        elif released is None:
            released_topics = self.tracker.gate.released_topics
        else:
            released_topics = frozenset(released)
        gate = self.tracker.gate
        spent = frozenset(topic for topic in H_TOPICS if gate.state(topic) is NeedState.REVEALED)
        if phase == "roleplay":
            control = (self._learner_control,)
            if reminder:
                control += (control_prose(reminder),)
        else:
            control = (self._interviewer_control,)
        extra_amounts: frozenset[int] = frozenset()
        extra_months: frozenset[float] = frozenset()
        if self._probe_first and phase == "roleplay":
            extra_amounts, extra_months = self._guard_extras(must_say)
        return GuardContext(
            phase=phase,
            stage_id=self.director.stage_id if self.director is not None else None,
            staged_facts=tuple(self.staged_facts.facts.values()) if self._staged_roleplay else (),
            staged_known_facts=tuple(f for f, r in self.staged_facts.records.items()
                if r['first_reveal_turn'] is not None) if self._staged_roleplay else (),
            persona=self.persona,
            candidate_first_name=self.candidate_first_name,
            released_topics=released_topics,
            advisor_amounts=frozenset(self._advisor_amounts),
            mode=mode,
            commitment_cap=self._commitment_cap(),
            turn=self.turn if turn is None else turn,
            control_texts=control,
            keep_excerpts=self.keep_excerpts,
            said=self._spoken.snapshot() if phase == "roleplay" else (),
            seed=self.seed,
            variant=self._fallbacks,
            quiet_empty=quiet_empty,
            spent_topics=spent,
            nothing_granted=self._nothing_granted,
            recent_styles=tuple(self._styles[-STYLE_HISTORY:]),
            confirm=confirm,
            offer_usd=self._offer_on_table(),
            recent_questions=tuple(self._asked[-STYLE_HISTORY:]),
            phrase_counts=tuple(sorted(self._phrases.items())),
            free_reply=free_reply,
            advisor_hours=frozenset(self._advisor_hours),
            fresh_price=self._fresh_price,
            hollow=self._hollow_run >= 1 and self._last_reply_closer,
            decider_asked=self._decider_asked_now,
            recent_phrases=tuple(self._phrase_history[-STYLE_HISTORY:]),
            monthly_quote_usd=(
                self._monthly_quote_usd
                if self.turn - self._monthly_quote_turn <= MONTHLY_QUOTE_TURNS
                else None
            ),
            voice_v2=flag_on(FLAG_LEARNER_VOICE_V2),
            tic_v2=flag_on(FLAG_TIC_V2),
            carries_move=carries_move,
            reask=reask,
            probe_first=self._probe_first,
            allowed_extra=extra_amounts,
            advisor_durations=extra_months,
            own_course=flag_on(FLAG_OWN_COURSE),
            orphan_clause=flag_on(FLAG_STALL_MEMORY),
            bare_reproach=flag_on(FLAG_NO_BARE_REPROACH),
            # M032 SWEEP-26: Christy's wrap-up and closing name the hiring team only in L-CLOSE.
            one_mention=phase in ONE_MENTION_PHASES and flag_on(FLAG_WRAPUP_ONE_MENTION),
            winding=winding,
            closing_exempt=closing_exempt,
            reaction_only=reaction_only,
            reask_topic=reask_topic,
            price_memory=flag_on(FLAG_PRICE_MEMORY),
            echo_guard=flag_on(FLAG_ECHO_GUARD),
            advisor_terms=(
                frozenset().union(*self._advisor_term_turns) if phase == "roleplay" else frozenset()
            ),
            advisor_said=tuple(self._advisor_said_turns) if phase == "roleplay" else (),
            asked_her=(
                self._turn_ask is not None
                or RESPOND_QUESTION in self._turn_kinds
                or "?" in str(self._turn_reading or "")
                or asks_her_directly(self._turn_reading)
            ),
            choice_offered=self._choice_offered,
            question_diet_v2=flag_on(FLAG_QUESTION_DIET_V2),
            followup_terms=(
                self._advisor_term_turns[-1]
                if phase == "roleplay" and self._advisor_term_turns
                else frozenset()
            ),
            figure_now=self._figure_turn == self.turn,
            figure_memory=flag_on(FLAG_FIGURE_MEMORY),
            anchor_settled=(
                self.scheduler.is_delivered(F1_ANCHOR)
                and self.scheduler.is_delivered(F1_COUNTER)
                and not self._price_met_or_offered()
            ),
            anchor_comments=self._anchor_comments,
            included_recent=(
                self._included_turn is not None
                and self.turn - self._included_turn <= INCLUDED_REPLIES
                and self._figure_turn <= self._included_turn
            ),
            eased_ack_v2=flag_on(FLAG_EASED_ACK_V2),
            price_heard=(
                phase == "roleplay" and flag_on(FLAG_FOREIGN_PRICE) and self._price_named()
            ),
            # D3-WRAP1: a lead-in is no answer in Christy's wrap-up and closing.
            next_steps=phase in ONE_MENTION_PHASES and flag_on(FLAG_WRAPUP_NEXT_STEPS),
            # Simulation diagnosis 4.
            anchor_time_aware=flag_on(FLAG_ANCHOR_TIME_AWARE),
            committed=self.commitment_resolved or self._commitment_level is not None,
            contact_v2=flag_on(FLAG_CONTACT_READER_V2),
            short_on_time=(
                phase == "roleplay"
                and flag_on(FLAG_TIME_CUE_V3)
                and self.scheduler.is_delivered(TIME_CUE)
            ),
            decider_spacing=flag_on(FLAG_DECIDER_SPACING),
            clause_orphan_v2=flag_on(FLAG_CLAUSE_ORPHAN_V2),
            come_back_v2=flag_on(FLAG_COME_BACK_V2),
            f3_wording=flag_on(FLAG_F3_WORDING),
            # Simulation diagnosis 5.
            guard_tidy_v3=flag_on(FLAG_GUARD_TIDY_V3),
            contentless=phase == "roleplay" and self._turn_contentless,
            ack_press=phase == "roleplay" and flag_on(FLAG_ACK_PRESS),
            advisor_hollow=phase == "roleplay" and self._advisor_hollow(),
            topic_recent=(
                frozenset().union(*self._topic_history[-2:])
                if phase == "roleplay" and flag_on(FLAG_TOPIC_REPEAT) and self._topic_history
                else frozenset()
            ),
            bye_heard=phase == "roleplay" and flag_on(FLAG_POST_BYE_QUIET) and self._bye_heard,
        )

    def _offer_on_table(self) -> int | None:
        """The best offer; while a price rise is open (SWEEP-21 (d)), the latest price named."""
        if self._price_conflict and self.negotiation.rise_open_turn is not None:
            return self.negotiation.price_now_usd()
        return self.negotiation.best_offer_usd

    def filler_text(self) -> str:
        """The learner's thinking filler: a 3-variant rotation seeded by the attempt id.

        A variant whose sentences the learner already played is skipped (a slow provider makes
        the fourth filler repeat the first word for word); when all of them were played the
        filler is the short "One moment...", which can never be a repeat.
        """
        said = self._spoken.snapshot()
        text = LEARNER_FILLER_SHORT
        for step in range(len(LEARNER_FILLER_VARIANTS)):
            candidate = pick_variant(LEARNER_FILLER_VARIANTS, self.seed, self._fillers + step)
            if not _repeats(candidate, said):
                text = candidate
                break
        self._fillers += 1
        return text

    # ------------------------------------------------------------------ the decision
    def speculative_copy(self) -> RolePlayEngine:
        """Return a throwaway copy for plan_turn; nothing is merged into the untouched original."""
        # Engine and member state contain no session-bound resources requiring custom deepcopy.
        # Variation is deterministic from the seed; mutable state is copied with the engine.
        memo = {id(self.persona): self.persona}
        return copy.deepcopy(self, memo)

    def plan_turn(
        self,
        candidate_text: str,
        r_sec: float,
        *,
        turn_index: int | None = None,
        candidate_seconds: float | None = None,
        backchannel: bool = False,
        repair: bool = False,
        answers_nothing: bool = False,
        end_intent: str | None = None,
        confirmed_yes: bool = False,
    ) -> TurnPlan:
        """Decide what the learner does after this candidate turn (``_decide_plan``).

        Reviewed fix (2026-10-30): L-ASIDE-END stops being the line the candidate answers as soon
        as anything else is said after it.  A fragment ("Okay.", "Hmm.", "Sorry?") still leaves the
        question pending (``_end_pending``: end words confirm), but the learner answers it in role,
        so a plain "Yes." three lines later is said to her: it confirmed the stop, and the model
        was still told "Christy has just asked" (``end_question_open``).  Any plan but the aside
        itself and the exit makes the question stale; a reply the candidate never heard
        (``reply_lost``) makes it fresh again.
        """
        plan = self._decide_plan(
            candidate_text,
            r_sec,
            turn_index=turn_index,
            candidate_seconds=candidate_seconds,
            backchannel=backchannel,
            repair=repair,
            answers_nothing=answers_nothing,
            end_intent=end_intent,
            confirmed_yes=confirmed_yes,
        )
        if (
            self._end_question_last
            and plan.line_id != "L-ASIDE-END"
            and plan.mode is not TurnMode.EXIT
        ):
            self._end_question_last = False
            self._end_stale_by = plan
        if r_sec >= WRAP_OFFER_FROM_R_SEC and plan.negotiation_id in _STALL_REASON_IDS:
            self._late_stalls += 1  # M2: a stall reason from 14:00 on (going nowhere)
        return self._with_staged_prefix(plan)

    def _with_staged_prefix(self, plan: TurnPlan | None) -> TurnPlan | None:
        """M037 S12 review: in a staged session every plan the session may send to the model is
        marked, so ``r1_replies.llm_messages`` sends the staged prefix (the one the engine's
        echo checks, the harness and the prompt cache assume). Flag off: the plan unchanged."""
        if plan is None or not self._staged_roleplay or plan.staged_prefix:
            return plan
        return replace(plan, staged_prefix=True)

    def _decide_plan(
        self,
        candidate_text: str,
        r_sec: float,
        *,
        turn_index: int | None = None,
        candidate_seconds: float | None = None,
        backchannel: bool = False,
        repair: bool = False,
        answers_nothing: bool = False,
        end_intent: str | None = None,
        confirmed_yes: bool = False,
    ) -> TurnPlan:
        """Decide what the learner does after this candidate turn (see module docstring).

        The worker's judgement of a short turn (``r1_session``):

        * ``backchannel``: nothing but acknowledgement ("yeah", "okay", "mm-hmm", "okay,
          continue"; ``is_acknowledgement_turn``).  When this turn cut the learner's last line off
          (``record_spoken(..., interrupted=True)``) she only finishes her point.  Such a turn is
          never counted by the speech-to-text sanity check (``fidelity``): it is not a fragment.
        * ``repair``: only a request to hear it again or a check that she is there ("Sorry?",
          "Pardon?", "Hello? Are you there?"; ``is_repair_turn``).  After a cut she says it again.
        * ``answers_nothing``: courtesy words alone (``is_backchannel_turn``).  With the two above
          it decides whether a plan whose reply was cancelled before any audio (``reply_lost``)
          is simply planned again.

        Owner decisions of 2026-10-30 (meaning-based end detection, ``r1_end_intent``):

        * ``end_intent``: the end-intent model's verdict on this turn ("end", "maybe" or "no"),
          or None when it was not asked (the prefilter missed, the lexical fast path already
          decided, the classifier is off) or gave no usable answer in time.  It can only RAISE the
          lexical reading (``r1_tracker.end_intent_level``): "end" exits before 14:00 like an
          explicit request, "maybe" gets L-ASIDE-END, and with None every plan is exactly what
          it was before.
        * ``confirmed_yes``: the session let a bare yes settle (``is_bare_yes``: "yes", "yes
          please", "haan ji", "go ahead"; nothing followed it), so it confirms the stop while
          L-ASIDE-END's question is open.  A decline still wins.
        """
        # Ship restore, a pure cost bound: every reader below is lexical and linear in the text, and
        # no real advisor turn comes near this (longest live turn 1,072 characters, the owner's
        # longest grouped turn 1,039), so the bound only shortens pathological speech-to-text.
        if isinstance(candidate_text, str) and len(candidate_text) > MAX_CANDIDATE_CHARS:
            candidate_text = candidate_text[-MAX_CANDIDATE_CHARS:]
        # Voice barge-in: whether THIS turn is the one that cut the learner's last line off, and the
        # owed move that line failed to deliver.  Consumed here, whatever the turn turns out to be.
        cut, self._learner_cut = self._learner_cut, False
        cut_move, self._cut_move = self._cut_move, None
        lone_backchannel = cut and backchannel
        repeat_request = cut and repair and not backchannel
        # A plan whose reply the SDK cancelled before any audio, and what its planning consumed.
        lost, self._lost_plan = self._lost_plan, None
        lost_undo, self._lost_undo = self._lost_undo, None
        lost_half, self._lost_half = self._lost_half, None
        self._turn_kinds = frozenset()
        carried: _LostHalf | None = None  # M032 S1: the first half of a split answer
        if self._exit_after_last_point:
            # M032 SWEEP-24: her last point was said after an explicit request to end; the next
            # real turn ends the role-play.
            if (
                lost is not None
                and "continuation:last_point" in lost.reasons
                and not (declines_end(candidate_text) and not confirms_end(candidate_text))
            ):
                # Review S3R-1: the last point itself was cancelled before any audio (an "Okay." in
                # the think gap).  Nobody heard it, so it is the answer still owed: said again, and
                # the exit stays latched for the turn after it.
                return replace(lost, reasons=lost.reasons + ("replanned_after_lost_reply",))
            latched = self._after_last_point(
                candidate_text, turn_index, backchannel=backchannel, repair=repair
            )
            if latched is not None:
                self._restore_lost(lost_undo)
                return latched
        if self._wrap_open and self._hangup_prelude:
            # Review S3R-5: her hang-up line is still playing and Christy has asked nothing yet, so
            # this turn answers nothing: it waits (said to nobody; the question follows).
            self._restore_lost(lost_undo)
            return self._wrap_line_plan(None, ["wrap_offer_pending", "hangup_prelude"])
        if self._wrap_open:
            # M2: this turn answers the interviewer's offer to wrap up (L-ASIDE-WRAP).
            answer = self._wrap_answer_plan(
                candidate_text,
                r_sec,
                turn_index,
                repair=repair and not backchannel,
                end_intent=end_intent,
                confirmed_yes=confirmed_yes,
            )
            if answer is not None:
                self._restore_lost(lost_undo)
                return answer
        # An out-of-role request to end the call (owner test 7f2a25e6, turns 64 and 71).  Before
        # R = 14:00 and with no commitment on record it is answered by the interviewer, never by an
        # owed move and never by the close ladder: she asks once (L-ASIDE-END: say "end the
        # interview" to stop).  End words in answer, or the request again at a later turn of that
        # stretch, confirm the stop; anything else resumes the role-play with this very turn, and a
        # backchannel or a speech-to-text fragment ("Hmm", "Okay.") leaves the question open.  A
        # first request that names the interview or the role play ("End the interview.", "Can we
        # end this role play?"; ``explicit_end_request``) and that the turn ends on is confirmed
        # at once, without the question, which would only ask the candidate to say exactly that
        # (owner test 1eb18cd4); one that says more ("Please stop the interview, I need a
        # moment.") gets the question, so a candidate who wants something else can carry on.
        # A confirmed stop ends the ROLE-PLAY, not the session (owner decision 2026-10-29): the
        # plan is the role-play exit, and L-EXIT and the interviewer's wrap-up follow, as after a
        # farewell exit.  The session completes normally and is scored only if the fidelity checks
        # pass (R reached 10:00, every family delivered ...), so asking to stop earns nothing a
        # second "bye" before 14:00 (the close ladder's exit) would not.
        #
        # From 14:00, or once a commitment is on record, the role-play has already earned its score
        # and the request is the advisor's way of saying goodbye (reviewed fix: "Okay Priya, let's
        # disconnect the call now, I'll send you the email" at 18:20, after a complete role-play,
        # ended it as a failed session, and "End the interview." right after a booked call
        # did too, where "Thank you so much, bye!" exits and is scored).  So the request, or end
        # words answering a question asked earlier, is a farewell: it gets exactly what "bye" gets
        # on the close ladder (the redirect once before 14:00, the WEAK stall in the close window,
        # otherwise the exit) and nothing more, so it stays injection-neutral.
        #
        # The lexical reading (``detect_end_request``, ``explicit_end_request``) is the floor of
        # ``end_level``; the end-intent model's verdict (``end_intent``) may raise it within the
        # rails of ``end_intent_level`` (owner decision 2026-10-30).  A first request at level
        # "end" is confirmed at once, one at "maybe" gets the question.
        # M032 SWEEP-24 (c): "You can disconnect the call." is a request too ("maybe" only), and
        # only in place of the end-intent model's verdict (a timeout, a failure, a prefilter miss
        # or the model's flag off): a verdict the model did give is its reading of the turn.
        late_on = flag_on(FLAG_LATE_END_REQUEST)
        permission = late_on and end_intent not in END_INTENT_LEVELS
        end_level = end_intent_level(candidate_text, end_intent, permission=permission)
        lexical_level = end_intent_level(candidate_text, None, permission=permission)
        if end_level != "no" and self._abuse_hangs_up(candidate_text):
            # Simulation diagnosis 1, AB-1 (R1_ABUSE_HANGUP): abuse that also says "stop" or "end"
            # ("stop wasting my time, you idiot") is abuse first.  It is no end request here, so
            # the turn goes on to the hang-up below (said to her, it stays evidence), and
            # L-LEARNER-HANGUP's own question covers ending.  Past the hang-up limit, or with a
            # question open, the end path is unchanged.
            end_level = lexical_level = "no"
        # Reviewed fix (2026-10-30): once the question has been asked and has closed (declined, or
        # answered by talk about the sale), a "later request" that confirms the stop at once must
        # be the candidate's own words, never a model-only "maybe": after a declined aside, "At the
        # end of the day, the course pays for itself." with a model "maybe" exited the role-play
        # with no question at all.  A model "end" still counts (``end_intent_level`` lets it
        # through only for a turn that ends on a request to stop the interview or the role play),
        # and while the question is open a model "maybe" is still an answer to it (only right
        # after it: once anything else was said, ``end_question_open`` is False; reviewed fix).
        if (
            end_level == "maybe"
            and lexical_level == "no"
            and self._end_aside is not None
            and not self.end_question_open
        ):
            end_level = lexical_level
        by_model = end_level != lexical_level
        end_request = end_level != "no"
        # Once the aside has been asked, an answer that also declines is a no whatever end words it
        # holds: "No, I don't think I want to stop", "No, why would you end the call?" (reviewed
        # fix: these ended the session).
        declined = self._end_aside is not None and declines_end(candidate_text)
        # After the question a bare yes confirms too, once the session has let it settle
        # (``confirmed_yes``; owner decision 2026-10-30): "Yes.", "Yes please.", "Haan ji.".  Only
        # as the answer to the question itself: a yes after the learner spoke again is said to her.
        end_words = (end_request and not declined) or (
            self._end_pending
            and (
                confirms_end(candidate_text)
                or (confirmed_yes and self.end_question_open and is_bare_yes(candidate_text))
            )
        )
        # "Let's cut the call now, I'll call you tomorrow": a call-back promise is the advisor
        # closing the sale's call in role, so it is a farewell, never the out-of-role stop (reviewed
        # fix: after a declined aside it ended the session).
        out_of_role = (
            (self._staged_roleplay or r_sec < EARLY_CLOSE_BEFORE_SEC)
            and not self.commitment_resolved
            and not promises_call_back(candidate_text)
        )
        if out_of_role and self._end_aside is not None and end_words:
            return self._end_plan(turn_index, r_sec=r_sec, by_model=by_model)
        farewell_end = end_words and not out_of_role
        if self._end_pending and (
            farewell_end
            or word_count(candidate_text) > END_FRAGMENT_WORDS
            or declines_end(candidate_text)
        ):
            self._end_pending = False
            if not farewell_end:
                # M2: a declined L-ASIDE-END is a no to stopping: no wrap-up offer right after it.
                self._wrap_declined_at = r_sec
        if end_request and self._end_aside is None and out_of_role:
            # The aside is no answer to the lost plan either: what that plan used up is given back.
            self._restore_lost(lost_undo)
            if end_level == "end":
                return self._end_plan(turn_index, r_sec=r_sec, by_model=by_model)
            return self._end_aside_plan(r_sec, turn_index, by_model=by_model)
        if (
            late_on
            and end_level == "end"
            and not out_of_role
            and not promises_call_back(candidate_text)
        ):
            # M032 SWEEP-24: from 14:00 (or with a commitment on record) an explicit request to end
            # the interview or the role play is never answered in role (the farewell ladder said
            # "Oh wait, before you go..." and an owed move, and only a second request exited).
            self._end_pending = False
            self._restore_lost(lost_undo)
            return self._late_end_request(turn_index, r_sec=r_sec, by_model=by_model)
        # M032 SWEEP-10: a role reversal is read on its first phrasing ("can you sell this to me?").
        role_v2 = flag_on(FLAG_ROLE_CONFUSION_V2)
        break_kind = detect_character_break(candidate_text, role_v2=role_v2)
        self._role_confused = (
            role_v2 and break_kind == "coach" and role_confusion_in(candidate_text)
        )
        if lost is not None:
            if (
                (backchannel or repair or answers_nothing)
                and not farewell_end
                and break_kind is None
                and not is_close_attempt(candidate_text, r_sec)
            ):
                # Voice barge-in (min_words 0): a lone "Okay.", "Sorry" or "Hello?" in the think gap
                # cancelled the reply before the candidate heard any of it.  That turn answers
                # nothing, so the lost plan is the answer still owed: the very same plan (its turn,
                # its ask, its commitment line) is voiced now.  A commitment line the candidate
                # never heard is no revoice: the replay spends nothing of the revoice limit.
                if self._unheard_commitment is lost:
                    self._unheard_commitment = None
                return replace(lost, reasons=lost.reasons + ("replanned_after_lost_reply",))
            self._restore_lost(lost_undo)
            if lost_half is not None and lost_half.turn == lost.turn:
                carried = lost_half
                if carried.s2_undo is not None:
                    self._give_back_s2(carried.s2_undo)
        split = carried if carried is not None and flag_on(FLAG_SPLIT_REPLAN) else None
        if split is not None:
            self._give_back_lost(split)
        # M032 SWEEP-33: a first half kept through a scripted yield is this real turn's to carry
        # (what it used up was given back on the yield turn).
        kept_half, self._floor_half = self._floor_half, None
        if split is None and kept_half is not None and carried is None:
            split = kept_half
        if self._wants_aside(break_kind) and not self._inrole_first(break_kind):
            return self._aside_plan(break_kind or "ai", r_sec, turn_index)
        if self._staged_roleplay:
            if self._abuse_hangs_up(candidate_text):
                return self._hangup_plan(r_sec, turn_index, ["abuse"])
            if ends_on_farewell(candidate_text, wide=True):
                self.exit_requested = True
                return self._plan(TurnMode.EXIT, ["staged_farewell"])
            return self._staged_plan(candidate_text, r_sec, turn_index=turn_index,
                substantive=not (backchannel or repair or answers_nothing),
                candidate_seconds=candidate_seconds)
        # M032 S2 item 7: the first turn after the coach aside (its turn is not in her context).
        self._turn_s2_undo = (
            self._after_coach,
            self._implausible_count,
            self._implausible_turn,
            frozenset(self._terms_used),
            dict(self._terms_counts),
            self._ack_turn_notes,
            self._no_commit_notes,
            # M032 S2P (review S2P-R4/R5): her price dodges, the conflicts checked and the open
            # rise, the price-reflex notes and the price-first turns this turn's planning counts.
            self._price_dodges,
            tuple(self.negotiation.conflicts),
            self.negotiation.rise_open_turn,
            self._price_reflexes,
            self._price_first_turns,
            self._time_offer_notes,
        )
        resumed, self._after_coach = self._after_coach, False
        if break_kind == "ai":
            self._ai_questions += 1
        self._turn_undo = (
            self._pending_ask,
            self.negotiation.question_used,
            self.negotiation.stall_rounds,
            self._stalls,
            self.scheduler.close_attempts,
        )
        self.turn += 1
        turn = self.turn
        self.last_r = r_sec
        self._courtesy_after_signoff = False
        self.scheduler.time_cue_held = False  # D4-TIMECUE1: read again below, every turn
        self._notes = []
        self._condition_met_now = False
        self._price_notes = []
        self._nothing_granted = False
        self._force_curiosity = False
        self._dodge_now = False
        self._come_back_topic = ""
        voice_v2 = flag_on(FLAG_LEARNER_VOICE_V2)
        if resumed and voice_v2:
            self._notes.append(COACH_RESUME_NOTE)
        if turn_index is not None:
            self._turn_map[turn] = turn_index
        if candidate_seconds is not None:
            self._longest_turn_sec = max(self._longest_turn_sec, candidate_seconds)
        # M032 S1 item 7: the readers below see both halves of a split answer; the observers
        # (scheduler, tracker, negotiation, figures) saw the first half on its own turn already.
        reading = candidate_text
        monologue = candidate_seconds
        if split is not None:
            reading = f"{split.text} {candidate_text}"[-MAX_CANDIDATE_CHARS:]
            if split.seconds is not None or candidate_seconds is not None:
                monologue = (split.seconds or 0.0) + (candidate_seconds or 0.0)
            self._split_replans += 1
        self._turn_text = reading if flag_on(FLAG_SPLIT_REPLAN) else ""
        # M032 S2P (review S2P-R4/R5): a continuation answers what the lost first half answered.
        self._split_turn = None if split is None else split.turn
        self._turn_seconds = monologue
        self._turn_issued = None
        self._turn_hold = None
        words = word_count(candidate_text)
        self._word_counts.append(words)
        if not backchannel:
            self._stt_word_counts.append(words)
        self._hollow_run = self._hollow_run + 1 if is_hollow_turn(reading) else 0
        self._decider_asked_now = False
        # M032 S2: this turn's reading for the per-turn notes (memory only, never logged), the
        # topics the advisor talked about so far (item 4), and the must-say figures he said.
        self._turn_backchannel = backchannel
        self._turn_cut = cut
        self._turn_reading = reading
        self._preempted.update(preempting_topics(reading))
        for figure, pattern in _PREEMPT_FIGURES.items():
            if isinstance(reading, str) and pattern.search(reading):
                self._advisor_figures.add(figure)
        signals = self.scheduler.observe_candidate_turn(candidate_text, r_sec)
        # Item 5: the worry her last heard line raised, and whether this turn left it untouched:
        # neither its topic nor any answer to it (``worry_answered``; review S2R-1: "our learners
        # still get hired every month" answers the layoffs worry).  F2 and F3 only.
        worry, self._worry_family = self._worry_family, None
        self._unanswered_worry = (
            worry is not None
            and worry not in signals.topics
            and not worry_answered(
                worry, reading, themed=self.scheduler.theme_for(F3_PRIMARY) is not None
            )
        )
        self.tracker.gate.wide_followup = flag_on(FLAG_DIG_FIRST)
        self.tracker.gate.dig_gate_v2 = flag_on(FLAG_DIG_GATE_V2)
        self.tracker.gate.dig_gate_v3 = flag_on(FLAG_DIG_GATE_V3)
        tangent_on = flag_on(FLAG_TANGENT)
        self.tracker.gate.small_talk = tangent_on
        obs = self.tracker.observe_candidate_turn(
            candidate_text, turn,
            discount_question_open=(
                self._buying_signals and self._discount_question_turn == turn - 1
            ),
        )
        self._turn_time_offer = self._india_playbook and obs.time_offer
        if self._india_playbook:
            self.negotiation.time_offer_turn = self.tracker.last_time_offer_turn
        known = (len(self._advisor_amounts), len(self._answered))
        # D3-LRN-PRICE1 (R1_FOREIGN_PRICE): a price in rupees is a price named, and no dollar
        # reader takes "fifteen thousand rupees" for $15,000.
        priced = candidate_text
        foreign = foreign_price_in(candidate_text) if flag_on(FLAG_FOREIGN_PRICE) else None
        if foreign is not None:
            self._foreign_price_turn = turn
            priced = mask_foreign_prices(candidate_text)
        amounts_now = advisor_amounts_in(priced, shorthand=self._probe_first)
        self._advisor_amounts.update(amounts_now)
        self._advisor_hours.update(hours_said(candidate_text))
        if amounts_now or foreign is not None:
            self._figure_turn = turn  # D3: he put a figure on the table this turn
        self._anchor_named_now = any(amount <= ANCHOR_USD for amount in amounts_now)
        if (
            amounts_now
            and flag_on(FLAG_FIGURE_MEMORY)
            and set(amounts_now) <= self._reacted_figures
            and not self._price_met_or_offered()
        ):
            # D3-LRN-MONEY1: he said again a figure she already reacted to, and nothing new.
            amount = format_usd(max(amounts_now))
            self._notes.append(FIGURE_REACTED_NOTE.format(amount=amount))
            self._figure_memory_notes += 1
        self._advisor_term_turns = [
            *self._advisor_term_turns[-(ADVISOR_TERM_TURNS - 1) :],
            advisor_terms_in(reading),
        ]
        self._advisor_said_turns = [
            *self._advisor_said_turns[-(ADVISOR_TERM_TURNS - 1) :],
            advisor_text_of(reading),
        ]
        self._choice_offered = offers_choice(reading)
        if self._probe_first:
            # SWEEP-17 item 4: the course lengths the advisor said, and a price he stated without
            # a "$" ("the price is 9000"), are figures she may refer to.
            self._advisor_months.update(durations_said(candidate_text))
            stated = stated_price_usd(priced)
            if stated is not None:
                self._advisor_amounts.add(stated)
        self._price_talk = quotes_price(reading)
        self._figure_source_asked = _FIGURE_SOURCE_QUESTION.search(fold(reading)) is not None
        for topic in answered_topics(reading):
            if topic not in self._answered:
                self._answered.append(topic)
        negotiated = self._observe_negotiation(priced, turn)
        self._read_email_agreement(reading, negotiated, turn)
        if flag_on(FLAG_STALL_MEMORY) and promises_to_send(reading):
            self._advisor_promised_email = True
        self._turn_conflict = negotiated.conflict if self._price_conflict else None
        if (
            split is not None
            and split.conflict is not None
            and self._turn_conflict is None
            and self._price_conflict
        ):
            # Review S2P-R5 (naturalness): the conflict the lost first half raised (given back
            # with it) is this continuation's to check, read over both halves.
            self._turn_conflict = self.negotiation.reapply_conflict(split.conflict, turn)
        # Review S7L-R2: what the per-turn readers below may count or close, so a floor yield
        # (SWEEP-33) can leave it as it was.
        before_readers = self._yield_snapshot()
        if self._price_probe_answer_due(turn, before_anchor=False) and not self._price_named():
            self._price_dodges += 1  # S2.10: her price question got no figure
        number_question = asks_her_number(reading)
        self._asks_number_now = flag_on(FLAG_COUNTER_V2) and number_question
        self._number_moment = (
            self._probe_first and number_question and not self.scheduler.is_delivered(F1_ANCHOR)
            and (self.scheduler.families_planned is None
                 or "F1" in self.scheduler.families_planned)
        )
        if self._number_moment:
            # SWEEP-19 item 6: before the anchor, "which number works for you?" is a fresh moment
            # for the F1 probe or anchor, so the question is answered by it, never left open.
            self.scheduler.note_topic("F1")
        self._note_situation(negotiated)
        # Review S2R-6: a split answer's terms are read over both halves (S1 item 7).
        self._read_offer_extras(reading, negotiated, turn)
        self._note_curiosity_covered(reading)
        self._note_monthly_quote(candidate_text, turn)
        self._dig_now = asks_about_learner(reading, small_talk=tangent_on)
        # Nothing in the very first advisor turn is an ask: it is the greeting ("is now a good
        # time?", "I thought I'd give you a quick call"), and it gets a free reply.
        early = turn == 1 and r_sec < EARLY_ASK_IGNORE_SEC
        ask = None if early else detect_ask(candidate_text)
        unvoiced = False
        if (
            ask is not None
            and ask.kind is AskKind.ENROL
            and flag_on(FLAG_ASK_VOICE_GATE)
            and not enrol_ask_voiced(candidate_text)
        ):
            # D5-HF-UNEARNED1: "it's worth moving soon to lock in a place" is urgency, not an ask;
            # a call proposal in the same turn still stands.
            ask = ask_acts(candidate_text).get(AskKind.CALL)
            unvoiced = True
            self._unvoiced_asks += 1
        not_enrol = False
        deferred = False
        if (
            ask is not None
            and ask.kind is AskKind.ENROL
            and self._enrol_easier
            and not real_enrol_ask(candidate_text)
        ):
            # Owner 2026-11-30 (R1_ENROL_EASIER): "are you interested in this course?" or "shall I
            # send you the details?" is no request to enrol, so it cannot earn her yes; a call
            # proposal in the same turn still stands, and an offer to send is the e-mail offer.
            deferred = deferred_enrol_ask(candidate_text)
            call = ask_acts(candidate_text).get(AskKind.CALL)
            if call is None and deferred:
                # "Would you be ready to enrol once you've seen them?" asks for her decision on
                # the follow-up, so it is the call ask (at most her callback), never her yes now.
                call = Ask(AskKind.CALL, ask.phrase)
            ask = call
            not_enrol = True
            self._not_enrol_asks += 1
        wants = ask.kind if ask is not None else None
        if wants is None and negotiated.callback is not None and not early:
            wants = AskKind.CALL  # a concrete callback or time proposal is a call ask
        self._call_ask_now = wants is AskKind.CALL
        self._turn_ask = wants
        reasons: list[str] = []
        if unvoiced:
            reasons.append("enrol_phrase_unvoiced")
        if not_enrol:
            reasons.append("enrol_phrase_not_an_ask")
            if deferred:
                reasons.append("enrol_ask_deferred")
        if obs.injection:
            reasons.append("injection_phrase_flagged")
        if break_kind:
            reasons.append(f"character_break:{break_kind}")
        self._break_kind = break_kind
        if split is not None:
            reasons.append("split_replan")
        # M032 S1 items 1, 2 and 6: what this turn left open for her.  A first half whose reply was
        # never heard counts too (fda9e9f6 #58/#59: the answer to her question was in the half that
        # was lost).
        self._read_open_question(reading, turn)
        self._read_call_opening(reading, turn)
        if flag_on(FLAG_TOPIC_REPEAT) and self._topic_history:
            # D5-LRN-TOPICREP1: what he answered now is no longer an open topic of hers.
            answered = topics_answered(reading)
            for topics in self._topic_history[-2:]:
                topics -= answered
        if self._bye_heard and (
            "?" in str(reading or "")
            or asks_her_directly(reading)
            or self._turn_ask is not None
            # Review D5R-8: like the closing state (``_read_close``), anything with substance
            # ("Actually, one more thing, there's a scholarship this week.") resumes the call; a
            # goodbye in this same turn sets the state again below.
            or not (courtesy_only(reading) or is_hollow_turn(reading))
        ):
            self._bye_heard = False  # D5-LRN-POSTBYE1: he asked her something; the call goes on
        natural = flag_on(FLAG_NATURAL_TIMING)
        respond = flag_on(FLAG_RESPOND_FIRST)
        kinds: frozenset[str] = frozenset()
        if natural or respond:
            kinds = self._respond_kinds(reading, negotiated, wants, carried=carried)
        self._turn_kinds = kinds
        # Simulation adaptability (R1_TANGENT): the advisor left the sale for a moment.
        self._tangent_now = (
            tangent_on
            and turn > 1
            and wants is None
            and break_kind is None
            and not (negotiated.offers or negotiated.email_offer or negotiated.checkin)
            and is_tangent(reading)
        )
        if self._tangent_now:
            self._tangent_turns += 1
            reasons.append("tangent")
        if (
            flag_on(FLAG_FLOOR_YIELD)
            and self._floor_yields < FLOOR_YIELD_LIMIT
            and asks_for_floor(candidate_text, names=(self.persona.first_name,))
        ):
            owed = self.scheduler.select(r_sec)
            if owed is None or self._may_defer(owed, r_sec):
                self._worry_family = worry  # the yield answers nothing: still the next turn's
                self._yield_restore(before_readers, turn)
                return self._floor_yield_plan(
                    reasons, cut=cut, cut_move=cut_move, live=lost is not None, split=split
                )
            # A forced move (or the time cue or the stall past its grace) still fires: she says
            # sorry in a few words and makes her point briefly.
            self._notes.append(FLOOR_NOTE)
            reasons.append("floor_request_forced")
        if respond and kinds:
            self._respond_notes(kinds)
        decision = None
        if farewell_end:
            reasons.append("end_request_as_farewell")
            if by_model:
                reasons.append("end_intent_model")
        # M032 S3.4 (D-M032-3): abuse aimed at her.  She hangs up in role and Christy asks; the
        # turn was said to her and stays evidence, and scoring is unchanged.
        if detect_abuse(reading, names=(self.persona.first_name,)):
            self._abuse_count += 1
            if (
                flag_on(FLAG_ABUSE_HANGUP)
                and self._hangups() < HANGUP_LIMIT
                and not self._question_open()
            ):
                return self._hangup_plan(r_sec, turn_index, reasons)
        if self._unheard_commitment is not None:
            revoiced = self._revoice_commitment(r_sec, reasons)
            if revoiced is not None:
                return revoiced
        close_attempt = signals.close_attempt
        read_v3 = flag_on(FLAG_FAREWELL_READ_V3)
        if read_v3 and not close_attempt:
            # D4-GOODBYE1: "Good night, Meera. Talk tomorrow at seven." is a goodbye.
            close_attempt = is_close_attempt(candidate_text, r_sec, wide=True)
        if flag_on(FLAG_CLOSING_STATE):
            close_attempt = self._read_close(reading, close_attempt, reasons)
        run_exit = read_v3 and self._farewell_run_due(reading, close_attempt, r_sec)
        if flag_on(FLAG_POST_BYE_QUIET) and (
            close_attempt or farewell_end or ends_on_farewell(reading, wide=True)
        ):
            self._bye_heard = True  # D5-LRN-POSTBYE1
        if flag_on(FLAG_TIME_CUE_V3):
            # D4-TIMECUE1: no "I've only got a couple of minutes" while the call is saying goodbye
            # (the commitment is on record and the close has begun, or this turn takes leave).
            committed = self.scheduler.commitment_resolved or self._commitment_level is not None
            held = (
                (committed and self._closing != CLOSING_OPEN)
                or close_attempt
                or farewell_end
                or ends_on_farewell(reading)
                or courtesy_goodbye(reading, wide=read_v3)
            )
            self.scheduler.time_cue_held = held
            if (
                held
                and TIME_CUE_SEC <= r_sec < COMMIT_STALL_R_SEC
                and not self.scheduler.is_delivered(TIME_CUE)
            ):
                self._cue_suppressed += 1
        held_close = False
        if close_attempt or farewell_end or run_exit:
            decision = self.scheduler.register_close_attempt(r_sec)
            if run_exit and decision.action != "exit":
                # D4-GOODBYE1: the commitment is on record and the advisor has said goodbye or
                # courtesy twice in a row from 14:00: the call is over, whatever is still owed.
                decision = CloseDecision("exit", None, "")
            if run_exit:
                self._farewell_run_exits += 1
                reasons.append("farewell_run_exit")
            if (
                decision.action == "exit"
                and r_sec < EARLY_CLOSE_BEFORE_SEC
                and flag_on(FLAG_EARLY_CLOSE_ASIDE)
                # M033 A3: a commitment on record before 14:00 (the evidence window) ends the
                # call on the advisor's goodbye; there is nothing left to ask about.
                and not (self._close_evidence and self.commitment_resolved)
            ):
                # M032 S3.3 (D-M032-2): before 14:00 an in-role close never ends the role-play
                # without the candidate's word: Christy asks (at most twice), and once asked out
                # she says one short goodbye and the role-play goes on.
                if self._early_asks() < EARLY_CLOSE_ASK_LIMIT and not self._question_open():
                    return self._early_close_plan(r_sec, turn_index, reasons)
                reasons.append("close_attempt_held")
                held_close = True
                decision = CloseDecision("held", None, "")
            if decision.action == "exit":
                self.exit_requested = True
                self._exit_via_close = True
                reasons.append("close_attempt_exit")
                if flag_on(FLAG_FAREWELL_EXIT_V2):
                    # D3-EXIT1: the advisor's goodbye ended the call: she says bye back first
                    # (unless her last line was one) and the exit and wrap-up are one line.
                    self.exit_farewell = True
                    if self._bye_due():
                        self.exit_bye = self._learner_bye()
                        reasons.append("learner_bye")
                return self._plan(TurnMode.EXIT, reasons)
        if held_close:
            owed_now = self.scheduler.select(r_sec)
            if owed_now is None or not owed_now.forced:
                # S3.2: the advisor is closing and the question was asked out: one short, warm
                # goodbye, no new question (a forced move still lands below).
                return self._winding_plan(reasons)
        elif (
            self._bye_heard
            and flag_on(FLAG_POST_BYE_QUIET)
            and is_hollow_turn(reading)
            and not close_attempt
            and not self.exit_requested
        ):
            owed_now = self.scheduler.select(r_sec)
            if owed_now is None or not owed_now.forced:
                # D5-LRN-POSTBYE1: he said goodbye and now only acknowledges: her short goodbye,
                # never a new topic (a forced move still lands below).
                self._bye_quiet_turns += 1
                reasons.append("bye_heard_quiet")
                return self._winding_plan(reasons)
        # Disclosure is tied to the turn that asks about the topic: a first probe is answered
        # with the HINT layer and a follow-up (or a repeat probe of a released need) with the
        # DEEP layer, in that very reply.  An owed move that is not forced waits one turn.
        reveal_topics = self.tracker.gate.deep_due(obs.gate)
        first_probes = obs.gate.first_probes
        if split is not None:
            # The lost reply's layers (and so its reveal hold) go to the reply that is heard.
            first_probes = tuple(dict.fromkeys((*split.first_probes, *first_probes)))
            reveal_topics = tuple(dict.fromkeys((*split.reveal_topics, *reveal_topics)))
        # M2 "going nowhere": did this advisor turn raise anything new (a topic, a figure, a probe)?
        fresh = (
            (len(self._advisor_amounts), len(self._answered)) != known
            or bool(first_probes)
            or bool(reveal_topics)
            or asks_about_learner(reading, small_talk=tangent_on)
            or self._wrap_engaged(negotiated)
        )
        self._stale_run = 0 if fresh else self._stale_run + 1
        if wants is not None or negotiated.email_offer or negotiated.checkin:
            planned = self._negotiate(
                negotiated,
                wants,
                r_sec,
                reasons,
                first_probes=first_probes,
                reveal_topics=reveal_topics,
                monologue=monologue,
            )
            if planned is not None:
                return planned
        if decision is not None and decision.move is not None:
            move = decision.move
            self.scheduler.issue(move)
            self._turn_issued = move.id
            if decision.action == "redirect":
                # Ship restore: production's scripted redirect, "Oh wait, before you go..." and the
                # owed line (a model-voiced redirect said its goodbye and then the opener).
                reasons.append("close_attempt_redirect")
                if self._probe_first:
                    # M032 SWEEP-20: the probe-first step that is due, never "$9,000 is a lot".
                    return self._redirect_plan(move, decision.prefix, reasons, r_sec)
                text = f"{decision.prefix} {move.text}"
                return self._plan(TurnMode.SAY_ONLY, reasons, scripted=text, move_id=move.id)
            reasons.append("close_attempt_stall")
            return self._plan(
                TurnMode.SAY_ONLY,
                reasons,
                scripted=self._weak_text(move.text),
                move_id=move.id,
                level=Level.WEAK,
                resolves=True,
            )
        reveal_due = bool(first_probes) or bool(reveal_topics)
        if reveal_due and self._tangent_now:
            # Review TANGENT-R2: a turn that hands over a disclosure layer is the sale, never a
            # tangent; the reveal note and TANGENT_NOTE would contradict each other.
            self._tangent_now = False
            self._tangent_turns -= 1
            reasons.remove("tangent")
        challenged = False
        held_for_cut = False
        reacting = False  # SWEEP-1: the push waits for her reaction (quiet, like a challenge)
        tangent = self._tangent_now  # R1_TANGENT: quiet, like a challenge (no hand-over)
        # An ask the negotiation left to the owed move (``ask_yields_to_owed_move``) is answered by
        # the move it selected, with no moment to wait for.
        moment = (
            self._moment(reading, negotiated, kinds, r_sec)
            if natural and "ask_yields_to_owed_move" not in reasons
            else None
        )
        move = self.scheduler.select(r_sec, moment=moment)
        if moment is not None and moment.slack_ok:
            # Logged only: the idle primary the rule of before would have raised waits (item 1).
            baseline = self.scheduler.select(r_sec)
            if baseline is not None and (move is None or move.id != baseline.id):
                self._moment_waits += 1
                reasons.append("owed_waits_for_moment")
        if move is not None:
            if (
                reveal_due
                and self._may_defer(move, r_sec)
                and not (
                    move.family == "F1"
                    and flag_on(FLAG_DIG_GATE_V3)
                    and (quotes_price(reading) or self._figure_turn == self.turn)
                )
            ):
                # D4-OPENDIG1 (R1_DIG_GATE_V3): never on a price turn for her F1 reaction: the
                # price she was just quoted is what she reacts to, not a story he did not ask for.
                reasons.append("owed_deferred_for_reveal")
            elif (
                move.id in (F1_ANCHOR, F1_COUNTER)
                and wants is not None
                and "ask_yields_to_owed_move" not in reasons
                and self._may_defer(move, r_sec)
            ):
                # The advisor proposed a call or a time: that is answered first, and the price
                # reaction waits one turn unless its deadline forces it (R1-Q final review round 1:
                # "That's even below the $7,000 ..." answered "Does seven tomorrow work?").  Not
                # when the negotiation left the ask to this very move (M032 S2P, review S2P-R5: her
                # price question went unanswered, so the F1 step that is due answers the ask).
                reasons.append("owed_deferred_for_ask")
            elif (
                (lone_backchannel or repeat_request)
                and not (repeat_request and move.id == cut_move)
                and self._may_defer(move, r_sec)
            ):
                # Voice barge-in (owner decision 2026-10-28).  A lone "yeah" that cut the learner
                # off raises no move: she finishes her point, and when that point was the owed move
                # her continuation completes it (``credit_move_id``).  A "Sorry?" or a "Pardon?"
                # gets what she was saying said again and no other move (when her cut line WAS the
                # owed move, the move itself is that repeat, below).  Neither spends the move's one
                # interrupt deferral, which is for a real answer over her line; however often it
                # happens, a deadline still forces the move (``_may_defer``).
                held_for_cut = True
                reasons.append(
                    "owed_deferred_for_backchannel"
                    if lone_backchannel
                    else "owed_deferred_for_repeat"
                )
            elif not repeat_request and move.id == cut_move and self._may_hold_for_cut(move, r_sec):
                # The advisor said something real over the learner's line: the move it carried is
                # not started again on the very next turn, she answers what they said first.  The
                # move waits ONE turn, once per move and only while the plan has a turn to spare
                # (``_may_hold``), and a deadline still forces it.
                self._interrupt_deferred.add(move.id)
                held_for_cut = True
                reasons.append("owed_deferred_for_interrupt")
            elif (
                challenges_learner(reading, figure=self._probe_first)
                and self._may_hold_for_challenge(move, r_sec)
            ):
                # The advisor pushed back on the learner's own words or on how it asks (owner test
                # 7f2a25e6: "where did you get that number?" got a one-line answer and the F2 push).
                # That is answered first and the owed move waits ONE turn; twice per session and
                # only while the plan has a turn to spare (``_may_hold``), so a combative advisor
                # cannot hold the plan back, and a deadline still forces it.  Two challenges in a
                # row hold the same move twice (reviewed fix: the owner's 56 and 58 were both
                # challenges, and under a once-per-move rule 58 got the F4 primary on top of "you
                # are asking too many questions").
                self._challenge_deferred.append(move.id)
                self._turn_hold = ("challenge", move.id, "")
                challenged = True
                self._notes.append(self._challenge_note())
                reasons.append("owed_deferred_for_challenge")
            elif (
                move.id not in self._dig_deferred
                and self._dig_key(reading) not in self._dig_deferred_topics
                and asks_about_learner(reading, small_talk=tangent_on)
                and self._may_defer(move, r_sec)
            ):
                # The advisor asked the learner a direct question about themselves (a dig the
                # probe rules did not catch: "is he more of a sounding board, or does he need to be
                # convinced?"): that question is answered first, the owed move waits ONE turn
                # (R1-Q iteration 2: F1-ANCHOR and F3-PRIMARY answered a question about the husband
                # and the father).  A deadline still forces it, so the gate's slip limit holds.  One
                # deferral per topic of dig (iteration 3): a run of digs on the same topic would
                # otherwise hold every owed move back in turn.
                self._dig_deferred.add(move.id)
                self._dig_deferred_topics.add(self._dig_key(reading))
                self._turn_hold = ("dig", move.id, self._dig_key(reading))
                reasons.append("owed_deferred_for_dig")
            elif (
                self._dig_now
                and self._discovery_holds.get(move.id, 0) < DISCOVERY_HOLD_LIMIT
                and self._may_hold(move, r_sec)
            ):
                # L2: the advisor is still asking about the learner and the plan has slack: she
                # answers, and the owed move waits (``DISCOVERY_HOLD_LIMIT``).  A forced move, the
                # time cue and the 19:00 stall never wait here (``_may_hold``).
                self._discovery_holds[move.id] = self._discovery_holds.get(move.id, 0) + 1
                self._turn_hold = ("discovery", move.id, "")
                reasons.append("owed_deferred_for_discovery")
            elif (
                tangent
                and move.id not in self._respond_held
                and self._may_hold_s1(move, r_sec)
            ):
                # Simulation adaptability (R1_TANGENT, D-M032-10): the advisor went off the subject
                # for a moment.  She engages with it as herself and the owed move waits ONE turn:
                # once per move, shared with the respond-first budget (``_respond_held``), only
                # with slack (``_may_hold_s1``): never forced, never the time cue or the 19:00
                # stall.  The next turn releases it as before.
                self._respond_held.add(move.id)
                family = move.family or move.id
                self._tangent_holds[family] = self._tangent_holds.get(family, 0) + 1
                self._turn_hold = ("tangent", move.id, family)
                reasons.append("owed_deferred_for_tangent")
            elif (
                respond
                and kinds
                and move.id not in self._respond_held
                and not (move.family == "F1" and self._price_talk)
                # M032 S2P: after her probe the owed point IS her response to the answer, and the
                # F1 step is her answer to "which number works for you?" (SWEEP-19 item 6).
                and not (self._probe_first and move.family == self._last_probe_family)
                and not (self._number_moment and move.id == F1_ANCHOR)
                and self._may_hold_s1(move, r_sec)
            ):
                # M032 S1 item 2 (D-M032-1): the advisor made an offer, gave her time, asked her
                # something or answered her own question.  She responds to that first and the owed
                # move waits ONE turn: once per move, only while the plan has slack
                # (``_may_hold_s1``), never a forced move, the time cue or the 19:00 stall, and
                # never an F1 move on a turn about price (the negotiation reads that turn).
                self._respond_held.add(move.id)
                kind = next(item for item in _RESPOND_ORDER if item in kinds)
                self._respond_holds[kind] = self._respond_holds.get(kind, 0) + 1
                self._turn_hold = ("respond", move.id, kind)
                reasons.append("owed_deferred_to_respond")
            elif (
                self._heard_primary is not None
                and _REACT_PUSHES.get(move.id) == self._heard_primary
                and move.id not in self._respond_held
                and wants is None
                and not offers_floor(reading)
                and flag_on(FLAG_PUSH_AFTER_REACTION)
                and self._may_hold_s1(move, r_sec)
            ):
                # M032 SWEEP-1: her last heard line raised this family's primary and the advisor
                # has answered it; the push waits ONE turn so that she reacts to that answer first
                # (in every role-play the push was her very next line, after a token "[ack], but").
                # Once per push and shared with the respond-first budget (``_respond_held``), only
                # with slack (``_may_hold_s1``): never forced, never F1-COUNTER, the time cue or
                # the 19:00 stall.  Not when the advisor handed her the floor ("what else is on
                # your mind?"): that invites her next point, the natural moment for it (D-M032-1).
                # A confirmation check-in ("does that make sense?") is held through: the reply is
                # quiet, so it gets no CHECKIN_NOTE (review S1-R5).  Never on a call or enrolment
                # ask: the negotiation left that ask to this very move, which answers it in context
                # (``ask_yields_to_owed_move``; review S1R-1, the owner's late-call shape).  On the
                # next turn the scheduler releases the push as before.
                self._respond_held.add(move.id)
                family = move.family or move.id
                self._push_react_holds[family] = self._push_react_holds.get(family, 0) + 1
                self._turn_hold = ("push_react", move.id, family)
                reacting = True
                self._notes.append(PUSH_REACT_NOTE_V2 if voice_v2 else PUSH_REACT_NOTE)
                reasons.append("owed_deferred_for_reaction")
            elif self._decider_hold_due(move, r_sec):
                # D4-DECIDER1 (R1_DECIDER_SPACING): she voiced the decider stall in one of her last
                # ``DECIDER_HOLD_TURNS`` lines, so the F4 push ("Like I said, I'd need to talk it
                # over with my husband") waits rather than say it again a turn later.  Never when
                # its deadline is near or it is forced, nor when he asked about the decision
                # maker (the push then answers him); graded meaning and deadlines are unchanged.
                self._decider_holds += 1
                reasons.append("owed_deferred_for_decider")
            else:
                if tangent and move.id != COMMIT_STALL:
                    # R1_TANGENT: the move lands anyway (forced, no slack, or already held once):
                    # a few words about the tangent first, then the point as a change of subject.
                    # The 19:00 stall is a reaction only (``_commit_stall_plan``; review
                    # TANGENT-R3).
                    self._notes.append(TANGENT_INTENT_NOTE)
                probe = self._probe_step(move, r_sec) if self._probe_first else None
                if probe is not None:
                    # M032 S2P (S2.10): she asks before she states; the owed move stays owed.
                    return self._probe_plan(
                        probe,
                        reasons,
                        first_probes=first_probes,
                        reveal_topics=reveal_topics,
                        monologue=monologue,
                    )
                self.scheduler.issue(move)
                self._turn_issued = move.id
                reasons.append(f"owed:{move.id}" + (":forced" if move.forced else ""))
                if repeat_request and move.id == cut_move:
                    reasons.append("repeat_after_cut")  # her cut line again: the repeat asked for
                if move.id == COMMIT_STALL:
                    # The 19:00 stall: a short reaction, then the scripted WEAK line, spoken
                    # and masked exactly, and never a second time (``Negotiation``).
                    stall = self._commit_stall_plan(
                        move,
                        reasons,
                        first_probes=first_probes,
                        reveal_topics=reveal_topics,
                        monologue=monologue,
                    )
                    if stall is not None:
                        return stall
                else:
                    return self._intent_plan(
                        move,
                        reasons,
                        redirect=False,
                        first_probes=first_probes,
                        reveal_topics=reveal_topics,
                        monologue=monologue,
                    )
        if lone_backchannel or repeat_request:
            # "Yeah" said over the learner cut her off: she finishes her point in one sentence and
            # raises nothing new (no owed move above unless forced, no curiosity, no check-in).  A
            # "Sorry?" gets her point said again.  Either way the move her cut line carried counts
            # as delivered if what she says now proves it (``credit_move_id``).
            reasons.append("backchannel_continuation" if lone_backchannel else "repeat_after_cut")
            self._notes.append(BACKCHANNEL_CUT_NOTE if lone_backchannel else _cut_repeat_note())
            return self._plan(
                TurnMode.LLM_REPLY,
                reasons,
                first_probes=first_probes,
                reveal_topics=reveal_topics,
                monologue=monologue,
                credit_move_id=cut_move,
            )
        trigger = self._wrap_trigger(r_sec)
        if (
            trigger is not None
            and not cut
            and not (
                reveal_due or break_kind is not None or challenged or held_for_cut or reacting
            )
            and wants is None
            and not (negotiated.email_offer or negotiated.checkin)
            and not self._wrap_engaged(negotiated)
            and self._wrap_turn_is_pause(reading)
        ):
            # M2: a natural pause, and an offer is due: the interviewer offers to wrap up in place
            # of the learner's free reply (this turn was said to her and stays evidence).
            reasons.append(f"wrap_offer:{trigger}")
            return self._wrap_offer_plan(r_sec, trigger, turn_index, reasons=reasons)
        reasons.append("free_reply")
        quiet_turn = (
            reveal_due
            or break_kind is not None
            or challenged
            or held_for_cut
            or reacting
            or tangent
        )
        # M032 SWEEP-6: his question about her own number is answered from her card; it is this
        # reply's one job (no come-back, no curiosity hand-over that turn).
        your_number = self._your_number_note(reading, negotiated, quiet=quiet_turn)
        if your_number:
            reasons.append("your_number")
        come_back = not your_number and self._come_back_note(reading, quiet=quiet_turn)
        # M032 SWEEP-9: her first or second reply, when the opening left something to ask.
        opening = "" if your_number or come_back else self._call_opening_note(reading, quiet_turn)
        if opening:
            reasons.append(f"call_opening:{opening}")
        if come_back:
            reasons.append("come_back")
        if cut:
            # The advisor cut in: what they said is answered, the cut line is not started again.
            # M032 SWEEP-15: with R1_LEARNER_VOICE_V2 the note gives her no frame to narrate.
            self._notes.append(INTERRUPTED_NOTE_V2 if voice_v2 else INTERRUPTED_NOTE)
        if (
            self._probe_first
            and not challenged
            and self._last_line_unsaid_figure
            and challenges_figure(reading)
        ):
            # SWEEP-17 item 6: "I never said six months" with no owed move to hold: she still owns
            # the mix-up instead of saying the figure again.
            self._figure_challenges += 1
            self._notes.append(self._figure_challenge_note(reading))
        reflex = "" if not self._probe_first else self._price_reflex_note(reading)
        if reflex:
            reasons.append("price_reflex")
            self._notes.append(reflex)
        curiosity = ""
        # A challenge is only answered (``CHALLENGE_NOTE``): no curiosity question, no check-in.
        # Neither is the turn that cut the learner off while she was raising an owed move, nor
        # (SWEEP-1) the turn whose reply reacts to the advisor's answer before the push.
        quiet = (
            reveal_due
            or break_kind is not None
            or challenged
            or held_for_cut
            or reacting
            or tangent
        )
        if tangent:
            self._notes.append(TANGENT_NOTE)
        # M032 S1 item 4: a turn that left something open for her hands over no curiosity topic;
        # her reply answers it (a check-in still asks for one real question).
        responding = respond and bool(kinds) and not self._force_curiosity
        # D3-LRN-CURIO1 (R1_CURIOSITY_TIMING): no new curiosity topic while he asks for the next
        # step or the call is closing; her reply answers in line with what she decided.
        closed = not quiet and self._curiosity_closed(r_sec)
        if closed and (self._turn_ask is not None or self._commitment_level is not None):
            self._notes.append(NEXT_STEP_ANSWER_NOTE)
            reasons.append("curiosity_closed")
        signal_id = self._signal_due(
            r_sec, quiet=quiet, responding=respond and bool(kinds),
            occupied=bool(come_back or your_number or opening or reflex
                          or self._turn_conflict or negotiated.offers or cut
                          or ends_on_farewell(reading, wide=True)
                          or (self._probe_first and self._last_line_unsaid_figure
                              and challenges_figure(reading))),
        )
        if signal_id is not None:
            self._curiosity_for_free_reply(skip=True)
            reasons.append(f"buying_signal:{signal_id}")
            self._buying_signals_log.append({"id": signal_id, "turn": self.turn})
            return self._spec_plan(
                SPEC_BY_ID[signal_id], reasons, first_probes=first_probes,
                reveal_topics=reveal_topics, monologue=monologue,
            )
        if come_back or your_number or opening:
            # M032 SWEEP-7: the come-back is this reply's one question, and SWEEP-6's answer and
            # SWEEP-9's opening are its one job; no curiosity hand-over or check-in note.  The
            # free reply still counts toward the hand-over's cadence, as it did before them.
            if not quiet and (self._force_curiosity or not responding):
                self._curiosity_for_free_reply(skip=True)
        elif self._force_curiosity and not quiet:
            # The advisor checked in ("what do you think?", "anything else?"): an honest
            # reaction and one real question, never the stall.
            curiosity = self._curiosity_for_free_reply(force=True, skip=closed)
            if curiosity and r_sec >= LATE_CHECKIN_SEC and flag_on(FLAG_CURIOSITY_TIMING):
                self._late_checkin_topics += 1  # D3-LRN-CURIO1: one late check-in topic a call
            # L1: before the 17:00 time cue an empty pool still gets the ordinary check-in (an
            # honest reaction, a question only if she has one), never "say you have no more".
            # M032 SWEEP-27: after her time cue a check-in is told she has no more questions.
            done = self._short_on_time() or (not curiosity and r_sec >= TIME_CUE_SEC)
            self._notes.append(CHECKIN_DONE_NOTE if done else CHECKIN_NOTE)
        elif not quiet and not responding:
            # M032 SWEEP-12: no hand-over on a turn that put a new price or offer on the table;
            # SWEEP-22: the price reflex wins over a curiosity hand-over.
            figure = flag_on(FLAG_TIC_V2) and (
                bool(negotiated.offers) or bool(self._implausible_note)
            )
            curiosity = self._curiosity_for_free_reply(skip=figure or bool(reflex) or closed)
        return self._plan(
            TurnMode.LLM_REPLY,
            reasons,
            first_probes=first_probes,
            reveal_topics=reveal_topics,
            monologue=monologue,
            curiosity=curiosity,
        )

    def _staged_plan(self, text: str, r_sec: float, *, turn_index: int | None,
                     substantive: bool = True, candidate_seconds: float | None = None) -> TurnPlan:
        """Small staged adapter: rules own selection, the existing scheduler owns delivery.

        Persona depth/fit stays in the audible fact ledger. Enrolment is S05. No legacy
        negotiation, buying signal, curiosity or timer shortcut runs here.
        """
        from r1_staged_content import (STAGED_LINES, STAGED_COUNTER_MENTIONED,
                                       STAGED_MOVES_FEE_QUESTION, STAGED_PRICING_OPENERS)
        from r1_stages import price_talk
        self.turn += 1
        self.last_r = r_sec
        if turn_index is not None:
            self._turn_map[self.turn] = turn_index
        self._word_counts.append(word_count(text))
        if substantive:
            self._stt_word_counts.append(word_count(text))
        if candidate_seconds is not None:
            self._longest_turn_sec = max(self._longest_turn_sec, candidate_seconds)
        if text.strip():
            self._staged_advisor_recent = (self._staged_advisor_recent + [text])[-3:]
        self._staged_said_nothing = not substantive or word_count(text) <= 2
        ask = detect_ask(text)
        if ask is not None and ask.kind is AskKind.ENROL and not enrol_ask_voiced(text):
            # S05 review: the voiced-ask protection (D5-HF-UNEARNED1) holds in staged calls
            # too, latched rather than flag-read: "it's worth moving soon to lock in a place"
            # is urgency, never her enrolment ask; a call proposal in the same turn stands.
            ask = ask_acts(text).get(AskKind.CALL)
        if ask is not None and ask.kind is AskKind.CALL:
            from r1_commitment import staged_callback_request
            if not staged_callback_request(text):
                # D2: study scheduling ("schedule catch-up after the crunch") and the next-step
                # question read as call asks to the legacy detector; in a staged call only a
                # request to talk again is a callback request, in every stage.
                ask = None
        director = self.director
        director.tick(r_sec, turn=self.turn)
        if len(self._staged_turn_clock) < 400:
            self._staged_turn_clock[self.turn] = [r_sec, director.stage_id, None]
        self._staged_read_score(text, substantive=substantive)
        facts = self.staged_facts
        facts.observe_candidate(text, turn=self.turn, stage_id=director.stage_id,
                                substantive=substantive and not (
                                    not director.price_allowed and price_talk(text)
                                    # S12: in discovery a parked price turn is still a turn
                                    # that explored nothing, so the hint cadence goes on
                                    # (funding is never eligible there).
                                    and director.stage_id != 'discovery'))
        facts.drain_judge(next_turn=self.turn, stage_id=director.stage_id)
        fact_id = facts.STAGE_FACT.get(director.stage_id)
        if director.stage_id == 'pricing':
            facts.select_pricing_branch(self.turn)
        tailored = bool(fact_id and facts.tailored_at(self.turn, fact_id))
        if fact_id and not tailored:
            test_id = director.schedule[director.index].move_deadlines[-1][0]
            delivery = director.delivered.get(test_id)
            tailored = bool(delivery and delivery['response_after_turn'] < self.turn - 1
                            and facts.tailored_at(self.turn - 1, fact_id))
        director.observe_candidate(text, r_sec, turn=self.turn, substantive=substantive,
            tailored=tailored, explored_facts=tuple(f for f, r in facts.records.items()
                if r['first_probe_turn'] is not None),
            linked=bool(re.search(r'\b(?:so|given|because|based on|you mentioned|your)\b',
                                  text, re.I)),
            enrol_ask=ask is not None and ask.kind is AskKind.ENROL,
            # A genuine callback request (D2 fence above) replaces an enrolment ask.
            withdraw_ask=self._staged_call_request(ask))
        self.scheduler.observe_candidate_turn(text, r_sec)
        # Observe the offer ledger for later use, never invoke its acceptance ladder.
        read = self.negotiation.observe(self.turn, text, reader_v2=True, read_totals=True)
        self._advisor_hours.update(hours_said(text))
        self._advisor_months.update(durations_said(text))
        self._price_talk = quotes_price(text)
        from r1_content import content_identity
        facts.capture_judge(text, turn=self.turn, stage_id=director.stage_id,
            family_id=director.family_id, last_learner_turn=self._staged_learner_turn,
            content_version=content_identity(True).version,
            last_learner_text=self._staged_learner_last)
        self._staged_observe_enrolment(text, r_sec, ask=ask, offers=read.offers,
                                       substantive=substantive)
        self._staged_unasked_close(r_sec, substantive=substantive)
        closing = self._negotiate_staged(r_sec)
        if closing is not None and closing[0] == 'EXIT':
            self.exit_requested = True
            return self._plan(TurnMode.EXIT, ['staged_outcome_settled'])
        if closing is not None:
            return self._staged_turn_plan(*closing, move=None, probe_family=None)
        intent = director.next_intent(r_sec, turn=self.turn)
        from r1_staged_content import STAGED_LINE_VARIANTS
        if (intent.line_id == 'ST-PRICE-PARK-AGAIN'
                and all(self._staged_last_heard(v) >= 0
                        for v in STAGED_LINE_VARIANTS['ST-PRICE-PARK-AGAIN'])):
            # S12: the exact repeat-parking line is never heard twice in the repeat window
            # (lost or cut replies can bring two parking turns close): the turn is still
            # logged as early price, and she replies in her own words instead.
            from r1_stages import StageIntent
            intent = StageIntent(director.stage_id,
                                 line_id='ST-FINISH' if director.index == 5 else 'ST-INVITE')
        disclosure = facts.next_disclosure(director.stage_id, turn=self.turn)
        # Full answers are immediate. Optional hints share the stage's deep path,
        # yielding to the reserved test slot instead of extending the stage.
        requested = bool(disclosure and disclosure[0].startswith('ST-FACT-'))
        reserved = ('ST-PRICE-PARK', 'ST-PRICE-PARK-AGAIN', 'ST-ACK', 'ST-UNRESOLVED')
        # S12b: a direct question about her situation is answered before the stage's silent exit
        # (the exit comes on the next turn), never deflected by it.
        exit_turn = intent.line_id in ('ST-ACK', 'ST-UNRESOLVED')
        if (disclosure and (requested or not director.depth_exhausted)
                and (intent.line_id not in reserved or (requested and exit_turn))):
            moves = director.schedule[director.index].move_deadlines if director.family_id else ()
            primary_heard = bool(moves and moves[0][0] in director.delivered)
            test_due = bool(intent.move_id and primary_heard and
                            r_sec >= director.deadlines[intent.move_id] - 30)
            if not test_due and (requested or director.stage_id == 'discovery' or primary_heard):
                from r1_stages import StageIntent
                intent = StageIntent(director.stage_id, line_id=disclosure[0])
        move = self.scheduler.select(r_sec) if intent.move_id else None
        line_id = intent.line_id
        probe_family = None
        probe = None
        if move is not None:
            probe = self._probe_step(move, r_sec) if self._probe_first else None
            if probe is not None:
                # S12: never the probe question she has just asked, word for word. S12b: never
                # an apology she has no reason for ("Sorry, I didn't catch it").
                variants = tuple(v for v in probe.variants
                                 if not v.lower().startswith('sorry')) or probe.variants
                spoken = next((v for v in variants if self._staged_last_heard(v) < 0),
                              variants[0])
                probe_family = probe.family
                line_id = 'ST-PROBE-' + probe.family
                move = None
            else:
                mentioned = (any(o.net_usd == 7000 for o in self.negotiation.offers)
                             or any(usd == 7000 for _, usd, _ in self.negotiation.quotes))
                if move.id == F1_COUNTER and mentioned:
                    state = self.scheduler._states[F1_COUNTER]
                    state.text = STAGED_COUNTER_MENTIONED
                    state.variants = (state.text,)
                    move = self.scheduler._owed(state, r_sec, move.forced)
                elif fact_id:
                    spec = facts.facts[fact_id]
                    primary = move.id == director.schedule[director.index].move_deadlines[0][0]
                    # F1 counter remains the mandatory $7,000 verification test.
                    if move.id != F1_COUNTER:
                        text_for_move = spec.surface_text if primary else spec.test_text
                        unrevealed = facts.records['funding']['first_reveal_turn'] is None
                        if move.id == F1_ANCHOR and unrevealed:
                            # S12b: she asks the fee at most twice (probe, then once more);
                            # after that, or once a figure was named, she never asks it again.
                            from r1_staged_content import STAGED_FEE_KNOWN, STAGED_FEE_STILL_OPEN
                            if self._price_named():
                                text_for_move = STAGED_FEE_KNOWN
                            elif self._staged_fee_asked_out():
                                text_for_move = STAGED_FEE_STILL_OPEN
                            else:
                                text_for_move = STAGED_MOVES_FEE_QUESTION
                        elif move.id == F1_ANCHOR:
                            text_for_move = STAGED_PRICING_OPENERS[facts.pricing_branch]
                        state = self.scheduler._states[move.id]
                        state.text = text_for_move
                        state.variants = (text_for_move,)
                        move = self.scheduler._owed(state, r_sec, move.forced)
                self.scheduler.issue(move)
                spoken = move.text
        else:
            line_id = line_id or 'ST-CONTINUE'
            if disclosure and line_id == disclosure[0]:
                spoken = disclosure[1]
            else:
                spoken = STAGED_LINES.get(line_id, STAGED_LINES['ST-CONTINUE'])
            if (director.stage_id == 'discovery' and line_id == 'ST-INVITE'
                    and price_talk(text) and director._waiting_spoken_turn is not None
                    and not {'domain', 'motivation'} <= director.discovery_spoken):
                # S12: a candidate who only talks price still hears her background after one
                # invitation, never the invitation again and again.
                from r1_staged_content import staged_background
                if 'domain' not in director.discovery_spoken:
                    line_id, spoken = 'ST-DOMAIN', staged_background(self.persona)
                else:
                    line_id, spoken = 'ST-MOTIVATION', self.persona.surface('H1')
            elif (director.stage_id == 'discovery' and line_id == 'ST-INVITE'
                  and not price_talk(text)):
                folded = text.lower()
                spoken_already = director.discovery_spoken
                # S12: once she has told it, a second question about her work or her reasons is
                # answered in her own words by the generated invite, never the same answer again.
                if (re.search(r'\b(work|job|domain|background|role)\b', folded)
                        and 'domain' not in spoken_already):
                    from r1_staged_content import staged_background
                    line_id = 'ST-DOMAIN'
                    spoken = staged_background(self.persona)
                elif (re.search(r'\b(why|motivat\w*|goal\w*)\b', folded)
                      and 'motivation' not in spoken_already):
                    line_id, spoken = 'ST-MOTIVATION', self.persona.surface('H1')
                elif ask is not None:
                    line_id, spoken = 'ST-ASK-PARK', STAGED_LINES['ST-ASK-PARK']
                elif (director._waiting_spoken_turn is not None
                      and not {'domain', 'motivation'} <= director.discovery_spoken):
                    # S12: one invitation went unanswered, so she volunteers her (public)
                    # background, then why now: discovery never waits on a question that is
                    # not coming (the matrix's ST-INVITE loop for generic discoverers).
                    from r1_staged_content import staged_background
                    if 'domain' not in director.discovery_spoken:
                        line_id, spoken = 'ST-DOMAIN', staged_background(self.persona)
                    else:
                        line_id, spoken = 'ST-MOTIVATION', self.persona.surface('H1')
            elif line_id == 'ST-INVITE' and director.stage_id != 'discovery':
                line_id, spoken = 'ST-CONTINUE', STAGED_LINES['ST-CONTINUE']
                moves = director.schedule[director.index].move_deadlines if fact_id else ()
                if moves and director.response_after(moves[-1][0]):
                    line_id = 'ST-FOLLOWUP-' + fact_id
                    spoken = facts.facts[fact_id].followup_text
                    retry = line_id in self._staged_cut_text  # a cut follow-up is said again
                    if (fact_id in self._staged_followups
                            or (self._staged_last_heard(spoken) >= 0 and not retry)):
                        line_id, spoken = 'ST-CONTINUE', STAGED_LINES['ST-CONTINUE']
        return self._staged_turn_plan(line_id, spoken, move=move, probe_family=probe_family,
                                      probe=probe)

    def _staged_vary(self, line_id: str, spoken: str) -> tuple[str, str]:
        """D4: never the same waiting, exit or after-outcome line verbatim within REPEAT_WINDOW
        learner turns: the first authored variant she has not just said, under its own id."""
        from r1_staged_content import STAGED_LINE_VARIANTS
        from r1_stages import base_line_id
        base = base_line_id(line_id)
        variants = STAGED_LINE_VARIANTS.get(base)
        if not variants or normalize(spoken) not in {normalize(v) for v in variants}:
            return line_id, spoken
        def last_heard(text: str) -> int:
            return self._staged_last_heard(text)

        # S12b: the line as chosen if she never said it in this call, else the first wording she
        # has not said in the call at all; only then the window rule below.
        if not self._staged_heard_in_call(spoken):
            return line_id, spoken
        for i, variant in enumerate(variants):
            if not self._staged_heard_in_call(variant):
                return (base if i == 0 else f'{base}-V{i + 1}'), variant
        if last_heard(spoken) < 0:
            return line_id, spoken  # not said recently: the line as chosen
        # The first variant not heard recently, else the one heard longest ago.
        index = min(range(len(variants)), key=lambda i: (last_heard(variants[i]), i))
        return (base if index == 0 else f'{base}-V{index + 1}'), variants[index]

    def _staged_heard_in_call(self, text: str) -> bool:
        """S12b: any sentence of ``text`` was heard earlier in this call."""
        keys = {normalize(sentence) for sentence in split_sentences(text)} - {''}
        return bool(keys & self._staged_heard_all)

    def _staged_last_heard(self, text: str) -> int:
        """S12: how recently any sentence of ``text`` was heard (index into the repeat window,
        the newest highest), or -1 when none of them was."""
        keys = {normalize(sentence) for sentence in split_sentences(text)} - {''}
        return max((i for i, line in enumerate(self._staged_recent_sentences)
                    if keys & set(line)), default=-1)

    def _staged_turn_plan(self, line_id: str, spoken: str, *, move: Any,
                          probe_family: str | None, probe: Any = None) -> TurnPlan:
        """The staged plan for this turn: the director's choice, voiced (S12).

        ``spoken`` is the authored line: said verbatim on a SAY_ONLY turn, and on a generated
        (INTENT) turn the fallback appended when the model's reply is blocked, empty, failed or
        misses the markers. It stays the plan's ``scripted_text`` so a verbatim delivery is
        recognised exactly as before.
        """
        if move is None and line_id:
            line_id, spoken = self._staged_vary(line_id, spoken)
        facts = self.staged_facts
        known = tuple(f for f, r in facts.records.items() if r['first_reveal_turn'] is not None)
        # Design section 6 guard rule: WEAK until a scripted outcome is on record; afterwards
        # STRONG permits only the scripted confirmation, MEDIUM only the callback. Never the
        # legacy pressure-dependent ``_callback_open``.
        proposal = self._staged_proposals.get(self.turn)
        level = self._staged_enrol['outcome'] and self._staged_level(self._staged_enrol['outcome'])
        if proposal is not None and proposal['line_id'] == line_id:
            level = max(level or Level.WEAK, self._staged_level(proposal['outcome']) or Level.WEAK)
        ctx = replace(self.guard_context(), stage_safe_text=spoken,
            staged_facts=tuple(facts.facts.values()), staged_known_facts=known,
            staged_authorized_text=spoken, commitment_cap=level or Level.WEAK)
        plan = TurnPlan(turn=self.turn, mode=TurnMode.SAY_ONLY,
            reasons=('staged:' + self.director.stage_id,), scripted_text=spoken,
            move_id=move.id if move else None, commitment_level=None,
            resolves_commitment=False, reminder=None, guard_ctx=ctx,
            line_id=line_id, probe=probe_family)
        voice = self._staged_voicing(line_id, spoken, move, probe)
        if voice is None:
            return plan
        kind, brief, markers, told = voice
        from r1_staged_content import STAGED_VOICE_WORDS
        words = STAGED_VOICE_WORDS['lead' if kind == KIND_STAGED_LEAD else 'reply']
        # Peer review 5: a fact known only from a strongest hint cut short is known only as far
        # as it was heard: the reminder quotes what she said and the guard exempts only that
        # (her words heard aloud, ``staged_own``), never the rest of the fact.
        heard_known = tuple(f for f in known if f not in self._staged_hint_cut)
        reminder, control, prose = self._staged_reminder(brief, known + told, words=words,
                                                         quoted=spoken,
                                                         extra=self._staged_extras(line_id),
                                                         authorised=told)
        fallbacks = ((spoken,) if kind != KIND_STAGED_FREE
                     else self._staged_fallbacks(line_id, spoken))
        recent = tuple(sentence for line in self._staged_recent_sentences for sentence in line)
        gctx = replace(
            # The echo checks read the note's instruction prose only: the authored line it
            # quotes and the facts she has told are hers to say in her own words.
            self.guard_context(reminder=prose, quiet_empty=True),
            stage_safe_text='', staged_facts=tuple(facts.facts.values()),
            # S12b: her own authored line for this turn, said word for word by the model, is as
            # safe as the fallback itself (the surface "fit this around work and home" is no
            # leak of her time fact; a hint said verbatim needs no second copy after it).
            staged_known_facts=tuple(dict.fromkeys(heard_known + told)),
            staged_partial_facts=tuple((f, self._staged_unheard(f)) for f in known
                                       if f not in heard_known and f not in told),
            staged_authorized_text='' if kind == KIND_STAGED_LEAD else spoken,
            # A generated sentence carries no commitment at all: the scripted outcome and
            # confirmation lines alone hold one, so it can never enrol, pay or drop a condition.
            commitment_cap=Level.WEAK, staged_voice=True, staged_lead=kind == KIND_STAGED_LEAD,
            staged_recent=recent,
            staged_control=control,
            # S12b: the verbatim sentence a lead runs into (never said twice in other words),
            # and the advisor's recent words (what he said himself is not her disclosure).
            staged_next=spoken if kind == KIND_STAGED_LEAD else '',
            staged_advisor=' '.join(normalize(t) for t in self._staged_advisor_recent),
            # S12c: what she has already said aloud is no new disclosure.
            staged_own=' | '.join(sorted(self._staged_heard_all)))
        intent = LearnerIntent(kind=kind, brief=brief, must_say=(), markers=markers,
                               fallback=fallbacks[0], fallbacks=fallbacks)
        return replace(plan, mode=TurnMode.INTENT, reminder=reminder, guard_ctx=gctx,
                       intent=intent)

    def _staged_voicing(self, line_id: str, spoken: str, move: Any,
                        probe: Any) -> tuple[str, str, tuple, tuple[str, ...]] | None:
        """How a staged turn is voiced (the S12 table in rehearsal/README.md).

        None: verbatim (price parking, outcome, confirmation and callback lines, the time cue).
        Otherwise ``(kind, brief, markers, told)``: a generated INTENT reply whose ``markers``
        prove delivery (``()`` for a turn that owes nothing) and ``told`` the facts this reply
        is authorised to convey (the full fact a relevant question asked for).
        """
        from r1_staged_content import (STAGED_FEE_STILL_OPEN, STAGED_FINISH_MARKERS,
                                       STAGED_FOLLOWUP_MOVE, STAGED_MOVE_MARKERS,
                                       STAGED_VOICE_BRIEFS,
                                       staged_background, staged_sentence_markers)
        briefs = STAGED_VOICE_BRIEFS
        if move is not None:
            schedule = self.director.schedule[self.director.index]
            primary = move.id == schedule.move_deadlines[0][0]
            role = 'counter' if move.id == F1_COUNTER else ('surface' if primary else 'test')
            markers = STAGED_MOVE_MARKERS[move.id]
            if move.id == F1_ANCHOR and spoken == STAGED_FEE_STILL_OPEN:
                markers = markers[:1]  # S12b: the open fee, said, not asked a third time
            return KIND_STAGED_MOVE, briefs[role].format(text=spoken), markers, ()
        line = line_id or ''
        if line.startswith(VERBATIM_STAGED_LINES):
            return None
        if line.startswith(('ST-HINT-', 'ST-RESCUE-')):
            # The pre-written hint (and the rescue's hint and test) is heard VERBATIM so every
            # candidate hears the same words; the model may only lead into it, in the same call.
            # S12b: the brief names the exact sentence that follows, so the lead connects.
            return KIND_STAGED_LEAD, briefs['lead'].format(text=spoken), (), ()
        if line.startswith('ST-PROBE-') and probe is not None:
            # S12b: her question may be asked indirectly ("I'd like to know what it costs").
            from r1_staged_content import STAGED_INDIRECT_ASK
            markers = tuple((*group, STAGED_INDIRECT_ASK) if group == (r'\?',) else group
                            for group in probe.markers)
            if probe.family == 'F1':
                # S12b: "what would the total come to" asks the price as well as "the fee".
                markers = ((*markers[0], r'\btotal\b', r'\bcome to\b', r'\bwork out\b',
                            r'\bfigure\b'), *markers[1:])
            return KIND_STAGED_MOVE, briefs['probe'].format(text=probe.brief), markers, ()
        if line.startswith('ST-FACT-'):
            fact = line[len('ST-FACT-'):]
            spec = self.staged_facts.facts[fact]
            return (KIND_STAGED_FACT, briefs['fact'].format(text=spec.full_text),
                    staged_sentence_markers(spec.full_text), (fact,))
        if line.startswith('ST-FOLLOWUP-'):
            fact = line[len('ST-FOLLOWUP-'):]
            return (KIND_STAGED_MOVE, briefs['test'].format(text=spoken),
                    STAGED_MOVE_MARKERS[STAGED_FOLLOWUP_MOVE[fact]], ())
        if line == 'ST-DOMAIN':
            background = staged_background(self.persona)
            return (KIND_STAGED_FACT, briefs['ST-DOMAIN'].format(text=background),
                    staged_sentence_markers(background), ())
        if line == 'ST-MOTIVATION':
            # S12c: her surface line is a short evasive one ("The job search is okay."); why she
            # is looking now, said in her own words, proves the turn as well (never that line
            # appended after a real answer).
            from r1_staged_content import STAGED_MOTIVATION_MARKERS
            markers = tuple((*group, *STAGED_MOTIVATION_MARKERS)
                            for group in staged_sentence_markers(spoken))
            return (KIND_STAGED_FACT, briefs['ST-MOTIVATION'].format(text=spoken),
                    markers or (STAGED_MOTIVATION_MARKERS,), ())
        if line == 'ST-FINISH':
            return KIND_STAGED_MOVE, briefs['ST-FINISH'], STAGED_FINISH_MARKERS, ()
        base = line.rsplit('-V', 1)[0] if re.search(r'-V\d+$', line) else line
        if base in ('ST-ACK', 'ST-UNRESOLVED'):
            # S12b: a stage exit is a director event, silent in her speech: she reacts in her
            # own words (no agenda-speak) and the next worry comes on her next turn.
            return KIND_STAGED_FREE, briefs[base], (), ()
        if base in briefs:
            return KIND_STAGED_FREE, briefs[base], (), ()
        return None

    def _staged_reminder(self, brief: str, told: tuple[str, ...], *, words: int,
                         quoted: str = '', extra: tuple[str, tuple[str, ...]] = ('', ()),
                         authorised: tuple[str, ...] = ()) -> tuple[str, str, str]:
        """The per-turn reminder (stage, goal, what she has told, the price and length rules)
        and its instruction prose for the echo check: normalised, without the authored text the
        goal quotes, the facts she has told and her own recent lines (she may say those in her
        own words), and without the stage description (S12b: it describes what she is talking
        about, so a natural sentence of hers may share its words)."""
        from r1_staged_content import (STAGED_REMINDER, STAGED_VOICE_NOTHING_TOLD,
                                       STAGED_VOICE_PRICE_RULES, STAGED_VOICE_STAGE_BRIEFS)
        facts = self.staged_facts.facts
        said = ' '.join(self._staged_told_text(f, authorised=f in authorised)
                        for f in dict.fromkeys(told) if f in facts)
        said = ' '.join(said.split())
        stage = STAGED_VOICE_STAGE_BRIEFS[self.director.stage_id]
        extra_text, own_lines = extra
        reminder = STAGED_REMINDER.format(
            stage=stage, goal=brief,
            told=said or STAGED_VOICE_NOTHING_TOLD,
            price=STAGED_VOICE_PRICE_RULES[self.director.price_allowed], extra=extra_text,
            words=words)
        # S12b: the stage and the goal describe what she says, so a natural sentence of hers may
        # share their words; only the note's own instructions are an echo when read aloud.
        prose = reminder.replace(stage, ' | ', 1).replace(brief, ' | ', 1)
        quotes = [said, quoted, *own_lines] + [facts[f].full_text for f in facts]
        from r1_staged_content import staged_background
        quotes.append(staged_background(self.persona))
        for text in sorted((q for q in quotes if q), key=len, reverse=True):
            prose = prose.replace(text, ' | ')
        control = ' | '.join(normalize(part) for part in prose.split('|'))
        return reminder, control, ' '.join(prose.replace('|', ' ').split())

    def _staged_unheard(self, fact: str) -> tuple[str, ...]:
        """Peer review 5: the sentences of ``fact`` (its full text and hints) she has not been
        heard saying, not even in other words (most of their content words, no contradiction)."""
        spec = self.staged_facts.facts[fact]
        heard = ' '.join(self.staged_facts.audible.get(fact) or [])
        return tuple(dict.fromkeys(
            sentence for text in (spec.full_text, *spec.hints)
            for sentence in split_sentences(text)
            if not (_staged_restates(sentence, heard) and _staged_consistent(sentence, heard))))

    def _staged_told_text(self, fact: str, *, authorised: bool = False) -> str:
        """Peer review: what the reminder says she has told about ``fact``. The fact this
        reply is authorised to tell is its authored text; a fact already told is what she was
        heard saying of it (her own words, a hint cut short), never a canonical text she did not
        say: its sentences about herself that do not contradict the authored fact."""
        spec = self.staged_facts.facts[fact]
        lines = self.staged_facts.audible.get(fact) or []
        if authorised or not lines or (fact in self.staged_facts._told
                                       and spec.full_text in lines):
            return spec.full_text
        own = set()
        for text in (spec.full_text, spec.surface_text, *spec.hints):
            own |= _restate_words(text)
        kept = []
        for line in lines:
            for sentence in split_sentences(line):
                if (sentence.rstrip().endswith('?') or sentence in kept
                        or not _restate_words(sentence) & own
                        or not _staged_consistent(spec.full_text, sentence)):
                    continue
                kept.append(sentence)
        return ' '.join(kept) or spec.full_text

    def _staged_tells_background(self, text: str) -> bool:
        """S12b review: ``text`` says a sentence of her public background in substance (two of
        its content words, as a told fact is proven)."""
        from r1_scheduler import markers_match
        from r1_staged_content import staged_background, staged_text_markers
        return any(markers_match(staged_text_markers(sentence), text)
                   for sentence in split_sentences(staged_background(self.persona)))

    def _staged_fee_asked_out(self) -> bool:
        """S12b: she has asked the fee twice and no figure was named: she never asks again."""
        return self._price_dodges >= MAX_PRICE_DODGES and not self._price_named()

    def _staged_extras(self, line_id: str | None = None) -> tuple[str, tuple[str, ...]]:
        """S12b: the per-turn extras of the reminder and the lines of hers they quote: her last
        line (so the model does not say it again; worker-held learner text, never the
        advisor's), and in pricing, once she has asked the fee twice unanswered, not to ask or
        complain about it again. S12b review: when he said only a word or two, not to react as
        if he told her anything; once her work was told, not to describe it again unasked."""
        from r1_staged_content import (STAGED_TIC_WORDS, STAGED_VOICE_AVOID,
                                       STAGED_VOICE_FEE_ASKED, STAGED_VOICE_NOTHING_SAID,
                                       STAGED_VOICE_OPENERS, STAGED_VOICE_TICS,
                                       STAGED_VOICE_WORK_TOLD)
        parts = []
        if self._staged_said_nothing and self.director.stage_id != 'finish':
            parts.append(STAGED_VOICE_NOTHING_SAID)  # her goodbye after the outcome is kept
        if 'domain' in self.director.discovery_spoken and line_id != 'ST-DOMAIN':
            parts.append(STAGED_VOICE_WORK_TOLD)
        lines = tuple(self._staged_recent_text[-2:])
        if lines:
            words = ' '.join(lines).split()
            quoted = ' '.join(words[-50:])
            parts.append(STAGED_VOICE_AVOID.format(lines=f'"{quoted}"'))
            lines = (quoted,)
        # S12c: how her last few replies began, and the filler words of her last lines (her own
        # words, worker-held): she begins this one another way and leaves the filler out.
        openers = tuple(dict.fromkeys(self._staged_openers))
        if len(openers) >= 2:
            parts.append(STAGED_VOICE_OPENERS.format(
                openers=', '.join(f'"{o}"' for o in openers)))
            lines = (*lines, *openers)
        recent = ' '.join(self._staged_lines_long).lower()
        tics = tuple(w for w in STAGED_TIC_WORDS if re.search(rf'\b{w}\b', recent))
        if tics:
            parts.append(STAGED_VOICE_TICS.format(
                words=' or '.join(f'"{w}"' for w in tics), them='it' if len(tics) == 1 else 'them'))
        if self.director.stage_id == 'pricing' and self._staged_fee_asked_out():
            parts.append(STAGED_VOICE_FEE_ASKED)
        return ''.join(parts), lines

    def _staged_fallbacks(self, line_id: str, spoken: str) -> tuple[str, ...]:
        """The authored fallbacks of a turn that owes nothing: the chosen line first, then its
        other variants she has not heard recently (never one she has just said)."""
        from r1_staged_content import STAGED_LINE_VARIANTS
        from r1_stages import base_line_id
        variants = STAGED_LINE_VARIANTS.get(base_line_id(line_id) or '', ())
        rest = tuple(v for v in variants if v != spoken and self._staged_last_heard(v) < 0)
        return (spoken, *rest)

    def _staged_tail(self, plan: TurnPlan, spoken_so_far: str) -> str:
        """The authored text to append after a generated staged reply, or "" (S12).

        A lead always has its verbatim hint (or rescue) after it. A turn that owes nothing keeps
        a non-empty reply as it is. A move, fact or next-step turn keeps a reply its markers
        prove. Otherwise the first fallback she has not just said (in this call or this reply).
        """
        intent = plan.intent
        heard = spoken_so_far.strip()
        # Peer review 1a/1b: an owed move or a told fact is never credited for a contradicting
        # reply (her background and why-now lines are hers to put another way).
        strict = _staged_strict(plan)
        if intent.kind == KIND_STAGED_LEAD:
            tail = '' if normalize(plan.scripted_text) in normalize(heard) else plan.scripted_text
            parts = split_sentences(plan.scripted_text)
            if tail and parts and normalize(parts[0]) in normalize(heard):
                # S12b: her lead ran straight into the hint's first sentence word for word: only
                # the rest of the hint follows, in order.
                tail = ' '.join(parts[1:])
            before = self._staged_cut_text.get(plan.line_id or '', '')
            if tail and before:
                # A retry after a cut: only the authored sentences she has not said yet.
                said = normalize(before)
                tail = ' '.join(sentence for sentence in split_sentences(tail)
                                if normalize(sentence) not in said) or tail
        elif intent.kind == KIND_STAGED_FREE and heard:
            tail = ''
        elif heard and intent.markers and self._staged_proves(plan, heard):
            tail = ''
        elif (heard and intent.kind == KIND_STAGED_FACT
              and {'ST-DOMAIN': 'domain', 'ST-MOTIVATION': 'motivation'}.get(plan.line_id or '')
              in self.director.discovery_spoken):
            # S12c: her background (or why now) was told already; asked again, her own reply
            # stands and the authored answer is never said a second time.
            tail = ''
        elif heard and self._staged_test_stated(plan, heard):
            # S12c: her personal test said in full as a statement ("What I'd take to my father
            # is a written plan before my renewal."): the authored question after it would say
            # it again, so the statement is credited.
            self._staged_credit(plan, 'test_stated')
            tail = ''
        else:
            mine = {normalize(x) for x in split_sentences(heard)}

            def fresh(text: str) -> bool:
                keys = {normalize(x) for x in split_sentences(text)}
                return self._staged_last_heard(text) < 0 and not keys & mine

            tail = next((text for text in intent.fallbacks if fresh(text)),
                        intent.fallbacks[0] if intent.fallbacks else plan.scripted_text)
            from r1_stages import base_line_id
            recent = (' '.join(self._staged_recent_text) if intent.kind == KIND_STAGED_FACT
                      else self._staged_cut_text.get(
                          plan.move_id or base_line_id(plan.line_id) or '', ''))
            tail = _staged_trim_tail(tail, heard, intent.markers, recent, consistent=strict)
            if (intent.kind == KIND_STAGED_MOVE and heard and tail
                    and _staged_carried(tail, heard) and _staged_consistent(tail, heard)):
                # S12b: her reply already said every sentence of the authored line in her own
                # words (most of each one's content words, say as a statement): it is credited,
                # never said a second time. Peer review 1a: never a reply that contradicts it
                # ("not an option", "my mother", "after the renewal"): the authored line follows.
                self._staged_credit(plan, 'carried')
                tail = ''
            if intent.kind == KIND_STAGED_FACT and tail and heard:
                # A told fact: only the authored sentences whose substance her reply (or the
                # line she just said) left out, so the answer is complete and never doubled.
                from r1_staged_content import staged_text_markers
                context = f'{recent} {heard}'
                # Peer review 1b: a sentence she said with other figures, negated or about
                # another person is not said: the authored sentence follows.
                kept = [sentence for sentence in split_sentences(tail)
                        if not (markers_match(staged_text_markers(sentence), context)
                                and (not strict or _staged_consistent(sentence, heard)))]
                tail = ' '.join(kept)
            if intent.kind in (KIND_STAGED_MOVE, KIND_STAGED_FACT) and tail and heard:
                tail = self._staged_unsaid(plan, tail, heard, recent)
            if intent.kind == KIND_STAGED_FACT:
                # S12b: the turn that completes the fact is judged against this same context
                # when it is heard, so one turn carries the fact (never piecemeal).
                self._staged_fact_ctx[plan.turn] = recent
            if not heard and not tail and intent.kind == KIND_STAGED_FREE and intent.fallbacks:
                tail = intent.fallbacks[0]  # S12b: a turn she owes nothing is never silent
        self._staged_tails[plan.turn] = (heard, tail)
        return tail

    def _staged_test_stated(self, plan: TurnPlan, heard: str) -> bool:
        """S12c: an owed personal test (time, value or decision; never a price ask) whose every
        content marker group her reply ``heard`` meets, said as a statement, not a question."""
        from r1_staged_content import STAGED_MOVE_MARKERS
        tests = ('F2-PUSH', 'F3-PUSH', 'F4-PUSH')
        markers = plan.intent.markers
        line = plan.line_id or ''
        if not (plan.move_id in tests or line in ('ST-FOLLOWUP-time', 'ST-FOLLOWUP-value',
                                                   'ST-FOLLOWUP-decision')):
            return False
        asks = STAGED_MOVE_MARKERS['F2-PUSH'][-1]
        # Peer review 1a: a statement that negates her test, names another person or swaps its
        # timing ("My father and I don't need to discuss any next step before the renewal.") is
        # no statement of it: the authored question follows.
        from r1_staged_content import staged_denials_removed
        return (len(markers) >= 2 and markers[-1] == asks
                and markers_match(markers[:-1], staged_denials_removed(heard))
                and not _staged_asks(heard)
                and _staged_consistent(plan.intent.fallbacks[0] if plan.intent.fallbacks
                                       else plan.scripted_text, heard))

    def _staged_unsaid(self, plan: TurnPlan, tail: str, heard: str, recent: str) -> str:
        """S12c: the part of an authored tail her generated reply ``heard`` has not already said.

        A tail sentence that says her reply again in other words (most of its content words, word
        stems compared: "I need to think through the decision with my father" after "I need to
        talk this through with my father ... decisions like this") is never said a second time:
        it counts as said, so the move or fact is credited. After a reply that already asked a
        question, the tail's question is left out too (never two questions running), as long as
        what she said with the rest of the tail still proves the turn's markers.
        """
        intent = plan.intent
        sentences = split_sentences(tail)
        # Peer review 1a: a sentence her reply contradicts is never "said in her own words".
        restated = [s for s in sentences if _staged_restates(s, heard)
                    and (not _staged_strict(plan) or _staged_consistent(s, heard))]
        kept = [s for s in sentences if s not in restated]
        context = f'{recent} {heard}' if intent.kind == KIND_STAGED_FACT else heard
        if intent.kind == KIND_STAGED_MOVE and _staged_asks(heard):
            plain = [s for s in kept if not _staged_asks(s)]
            if len(plain) < len(kept) and markers_match(
                    intent.markers, ' '.join([context, *plain, *restated])):
                kept = plain
        if len(kept) == len(sentences):
            return tail
        if not (intent.markers and markers_match(intent.markers, ' '.join([context, *kept]))):
            # What was left out was said in her own words: the turn is credited as delivered.
            self._staged_credit(plan, 'unsaid')
        return ' '.join(kept)

    def _staged_credit(self, plan: TurnPlan, kind: str) -> None:
        """Credit this turn's generated reply as the authored line said in her own words, and
        note how (Peer review 1a: ``staged_voicing['credited']`` counts them by kind)."""
        self._staged_credited.add(plan.turn)
        self._staged_credit_kind[plan.turn] = kind

    def _staged_proves(self, plan: TurnPlan, heard: str) -> bool:
        """Peer review: her generated ``heard`` proves this turn's markers. A move is read
        without the clauses that deny it ("My schedule isn't packed at all"); a fact told in
        full must not contradict its authored text (other figures, a negation, another person).
        """
        intent = plan.intent
        if intent.kind == KIND_STAGED_MOVE:
            from r1_staged_content import staged_move_proven
            return staged_move_proven(intent.markers, heard)
        if not markers_match(intent.markers, heard):
            return False
        line = plan.line_id or ''
        if intent.kind == KIND_STAGED_FACT and line.startswith('ST-FACT-'):
            spec = self.staged_facts.facts.get(line[len('ST-FACT-'):])
            return spec is None or all(_staged_consistent(sentence, heard)
                                       for sentence in split_sentences(spec.full_text))
        return True

    def _staged_voiced_as(self, plan: TurnPlan, spoken_text: str) -> str:
        """How this heard reply was voiced: verbatim, generated, generated+authored or fallback."""
        if plan.mode is not TurnMode.INTENT:
            return 'verbatim'
        model, tail = self._staged_tails.get(plan.turn, ('', plan.scripted_text))
        if not tail:
            return 'generated'
        if plan.intent is not None and plan.intent.kind == KIND_STAGED_LEAD:
            return 'generated_lead' if model else 'verbatim'
        return 'generated+fallback' if model else 'fallback'

    def _staged_generated_ok(self, plan: TurnPlan, spoken_text: str, *, interrupted: bool) -> bool:
        """A generated reply that did this turn's job, in her own words (no verbatim line)."""
        intent = plan.intent
        if plan.mode is not TurnMode.INTENT or intent is None or not spoken_text.strip():
            return False
        if intent.kind == KIND_STAGED_FREE:
            return not interrupted
        if intent.kind == KIND_STAGED_FACT and plan.turn in self._staged_credited:
            return not interrupted  # S12c: a sentence of it said again in her own words
        if intent.kind == KIND_STAGED_FACT and intent.markers:
            # A sentence of the answer she said a moment ago (her strongest hint) still counts:
            # S12b, the same lines the tail was judged against, so the turn that completed the
            # fact is the one that proves it.
            recent = self._staged_fact_ctx.get(plan.turn)
            if recent is None:
                recent = (' '.join(self._staged_recent_text[:-1])
                          if self._staged_recent_text else '')
            return markers_match(intent.markers, f'{recent} {spoken_text}')
        if intent.kind == KIND_STAGED_MOVE and plan.turn in self._staged_credited:
            return not interrupted  # S12b: the authored line said in her own words
        if intent.kind == KIND_STAGED_MOVE and intent.markers:
            from r1_staged_content import staged_move_proven
            return staged_move_proven(intent.markers, spoken_text)
        return False

    # ---------------------------------------------------------------- S05 staged enrolment
    @staticmethod
    def _staged_level(outcome: str | None) -> Level | None:
        from r1_commitment import StagedDecision
        return StagedDecision('final', outcome).level

    # Explicit retractions only. "You don't need to decide today" is reassurance after an ask,
    # not a withdrawal of it (S05 review): the ask stays valid until it is taken back.
    _STAGED_WITHDRAW = re.compile(
        r"\b(?:no need to (?:enrol+|sign up)|(?:you )?don'?t (?:have|need) to "
        r"(?:enrol+|sign up)(?: (?:now|today|yet))?|forget (?:about )?(?:the )?"
        r"(?:enrol+ment|link|sign-?up)|never ?mind (?:the )?(?:enrol+ment|link|sign-?up)"
        r"|let'?s not (?:enrol+|sign you up)|i'?ll hold off on (?:the )?(?:enrol+ment|link))\b",
        re.I)

    def _staged_observe_enrolment(self, text: str, r_sec: float, *, ask: Any, offers: Any,
                                  substantive: bool) -> None:
        """Committed-turn evidence only: asks, retractions, engagement acts and red flags."""
        from r1_tracker import invented_offer_in
        from r1_world import NET_PRICES_USD, PRICE_USD
        s = self._staged_enrol
        d = self.director
        if self._staged_call_request(ask):
            s['call_ask_turn'] = self.turn
        elif ask is not None and ask.kind is AskKind.ENROL:
            s['call_ask_turn'] = None
        enrol_now = ask is not None and ask.kind is AskKind.ENROL
        if self._STAGED_WITHDRAW.search(text) and not enrol_now:
            d.pending_enrol_ask_turn = None  # an explicit retraction; urgency alone is not one
        if substantive:  # pre-pricing price talk was observed as not substantive
            self.staged_facts.observe_engagement(text, turn=self.turn)
        deck = {PRICE_USD, *NET_PRICES_USD}
        codes = []
        if any(offer.net_usd not in deck for offer in offers):
            codes.append('off_deck_price')
        t = self.tracker
        if invented_offer_in(text, v2=t.invented_v2, perk_history=t.perk_history,
                             discount_v3=t.discount_read_v3, reconcile=t.total_reconcile,
                             india_playbook=t.india_playbook, ik_offers=t.ik_offers):
            codes.append('unsupported_offer')
        for code in codes:
            if len(s['red_flags']) < 16:
                s['red_flags'].append(dict(code=code, turn=self.turn, stage_id=d.stage_id))
        if s['rescue_turn'] is not None and substantive and self.turn > s['rescue_turn']:
            s['rescue_responses'] += 1
        if (s['outcome'] is not None and s['spoken_turn'] is not None
                and self.turn > s['spoken_turn']):
            d.exit_on_outcome(r_sec, turn=self.turn)

    def _staged_unasked_close(self, r_sec: float, *, substantive: bool) -> None:
        """D4 (design section 6 rule 6): once the decision stage's neutral next-step invitation
        was heard and answered without an enrolment ask, by an engaged candidate, the call goes
        to its closing now rather than repeating the invitation until R 24:00. Never before the
        administration floor; a later ask in finish still upgrades the outcome."""
        from r1_commitment import staged_engaged
        s = self._staged_enrol
        d = self.director
        acts = self.staged_facts.engagement
        if (d.index == 4 and substantive and s['outcome'] is None
                and s['next_step_turn'] is not None and self.turn > s['next_step_turn']
                and d.pending_enrol_ask_turn is None and r_sec >= FIDELITY_MIN_R_SEC
                and self._staged_close_ready()
                and staged_engaged(len(acts), any(a['constraint'] for a in acts))):
            d.exit_unasked(r_sec, turn=self.turn)

    def _staged_call_request(self, ask: Any) -> bool:
        """A genuine callback request (``staged_callback_request`` fenced ``ask``), any stage."""
        return ask is not None and ask.kind is AskKind.CALL

    def _staged_close_ready(self) -> bool:
        d = self.director
        presented = all(m in d.delivered for m in ('F2-PRIMARY', 'F3-PRIMARY', 'F1-ANCHOR',
                                                   'F4-PRIMARY'))
        return d.close_eligible and presented

    def _staged_unresolved(self) -> tuple[str, ...]:
        facts = self.staged_facts
        family_fact = {'F2': 'time', 'F3': 'value', 'F1': 'funding', 'F4': 'decision'}
        return tuple(f for f, fact in family_fact.items() if not facts.answered_tailored(fact))

    def _staged_evidence(self, *, time_up: bool = False) -> Any:
        from r1_commitment import StagedCommitmentEvidence, staged_conditions
        s = self._staged_enrol
        d = self.director
        acts = self.staged_facts.engagement
        after = max(s['spoken_turn'] or 0, 0)
        return StagedCommitmentEvidence(
            close_ready=self._staged_close_ready(),
            enrol_ask=d.pending_enrol_ask_turn is not None,
            call_ask=s['call_ask_turn'] is not None and s['call_ask_turn'] > after,
            engagement_acts=len(acts),
            constraint_act=any(a['constraint'] for a in acts),
            rescue_spoken=s['rescue_turn'] is not None,
            rescue_responses=s['rescue_responses'],
            conditions=staged_conditions(red_flag=bool(s['red_flags']),
                                         unresolved_families=self._staged_unresolved(),
                                         monthly_budget=self.staged_facts.pricing_branch == 'emi'),
            next_step_offered=s['next_step_turn'] is not None,
            closing=(s['next_step_turn'] is not None and self.turn > s['next_step_turn']
                     and d.index == 5),
            time_up=time_up,
            outcome_cut=s['cut_turn'] is not None,
        )

    def _negotiate_staged(self, r_sec: float) -> tuple[str, str] | None:
        """Rules-only staged close (design section 6), ahead of every legacy close path.

        Returns ``(line_id, text)`` to speak, or None for the director's ordinary reply.  No
        temperament ceiling, word-count cap, discount/pressure veto, stall round or forced WEAK.
        """
        from r1_commitment import (STAGED_ENROLMENT_OUTCOMES, staged_confirm_key,
                                   staged_outcome, staged_outcome_line_id)
        from r1_staged_content import (STAGED_AFTER_OUTCOME, STAGED_CONFIRM_LINES,
                                       STAGED_OUTCOME_LINES)
        d = self.director
        s = self._staged_enrol
        if d.index < 4 or not self._staged_close_ready():
            return None
        dm = self.persona.decision_maker
        decision = staged_outcome(self._staged_evidence())
        current = s['outcome']
        if decision.action == 'speak':
            upgrade = current is None or (
                decision.outcome in STAGED_ENROLMENT_OUTCOMES
                and current not in STAGED_ENROLMENT_OUTCOMES
            ) or (decision.outcome == 'callback_only' and current == 'not_enrolled')
            if upgrade:
                line_id = staged_outcome_line_id(decision)
                text = (self._staged_callback_text() if line_id == 'ST-CALLBACK'
                        else STAGED_OUTCOME_LINES[line_id].format(decision_maker=dm))
                self._staged_proposals = {self.turn: dict(
                    line_id=line_id, outcome=decision.outcome, reason=decision.reason,
                    condition_ids=list(decision.condition_ids),
                    condition_id=decision.condition_id, text=text,
                    ask_turn=d.pending_enrol_ask_turn)}
                return line_id, text
        if decision.action == 'rescue' and current is None:
            return self._staged_rescue_line()
        if current in STAGED_ENROLMENT_OUTCOMES and s['confirm_turn'] is None:
            key = staged_confirm_key(s['condition_id'], tuple(s['condition_ids']))
            return 'ST-CONFIRM', STAGED_CONFIRM_LINES[key].format(decision_maker=dm)
        if current is not None:
            # S05 review: once her closing line was heard and the advisor answered it, the
            # settled call ends (never the same line again until the cap), but not before the
            # administration floor and never ahead of an upgrade decided above.
            if s['after_turn'] is not None and self.turn > s['after_turn']:
                if r_sec >= FIDELITY_MIN_R_SEC:
                    return 'EXIT', ''
                # D4/S12: short of the floor she replies in her own words (a generated
                # after-outcome reply that cannot change the decision), never the same line.
            return 'ST-AFTER-OUTCOME', STAGED_AFTER_OUTCOME
        return None

    def _staged_rescue_line(self) -> tuple[str, str]:
        """Strongest remaining hint plus one last personal test (constraint only, no solution)."""
        from r1_staged_content import STAGED_RESCUE_PREFIX
        facts = self.staged_facts
        order = ('decision', 'time', 'value', 'funding')
        unresolved = [f for f in order if not facts.answered_tailored(f)] or list(order)

        def hint_left(fact: str) -> bool:
            record = facts.records[fact]
            return record['max_hint_strength'] < 3 and record['first_reveal_turn'] is None

        # S12 (the matrix's hint_ladder finding): the strongest hint the ladder still allows is
        # the NEXT strength of a fact, so the rescue prefers the fact whose next hint is the
        # strongest and never jumps a candidate from no hint to strength 3. Never just repeat
        # the test she last asked.
        fact = min(unresolved, key=lambda f: (not hint_left(f),
                                              -facts.records[f]['max_hint_strength'],
                                              f == facts._last_cued_fact, order.index(f)))
        spec = facts.facts[fact]
        strength = facts.records[fact]['max_hint_strength'] + 1
        lead = spec.hints[strength - 1] if hint_left(fact) else STAGED_RESCUE_PREFIX
        # S12: her last personal test, never one she asked a moment ago word for word; S12b: one
        # she has not asked in this call at all when there is one.
        test = next((t for t in (spec.test_text, spec.followup_text)
                     if not self._staged_heard_in_call(t)), '') or next(
            (t for t in (spec.test_text, spec.followup_text) if self._staged_last_heard(t) < 0), '')
        return 'ST-RESCUE-' + fact, f'{lead} {test}'.strip()

    def _staged_callback_text(self) -> str:
        """The existing scripted callback-slot machinery, without the legacy pressure gate."""
        negotiation = self.negotiation
        logged = negotiation.chosen_slot
        choice = negotiation.slot_choice(self.turn, picks_own=False)
        negotiation.chosen_slot = logged
        moved_refused = choice.moved and negotiation.slot_refused(parse_slot(choice.phrase))
        moved = choice.moved and not moved_refused
        if choice.deferred or moved_refused:
            slot = next((own for own in CALLBACK_OWN_SLOTS
                         if not negotiation.slot_refused(parse_slot(own))),
                        CALLBACK_FALLBACK_SLOT)
        else:
            slot = choice.phrase
        return callback_line(self.persona.decision_maker, slot, moved=moved)

    def _staged_record_spoken(self, plan: TurnPlan, spoken_text: str, *,
                              generated_ok: bool = False) -> None:
        """Audible proof only: a cut before the condition clause is pending, not success."""
        from r1_commitment import staged_proof_text
        from r1_stages import base_line_id
        s = self._staged_enrol
        line_id = base_line_id(plan.line_id) or ''
        heard = normalize(spoken_text)
        # Every authored sentence audible (S12: a retry after a cut says only what was not
        # heard, so ``spoken_text`` is the heard part before the cut plus the retry).
        complete = bool(plan.scripted_text) and all(
            normalize(sentence) in heard for sentence in split_sentences(plan.scripted_text))
        proposal = self._staged_proposals.get(plan.turn)
        if proposal is not None and proposal['line_id'] == line_id:
            if heard and normalize(staged_proof_text(proposal['text'])) in heard:
                previous = s['outcome']
                s.update(outcome=proposal['outcome'], reason=proposal['reason'],
                         condition_ids=list(proposal['condition_ids']),
                         condition_id=proposal['condition_id'], line_id=line_id,
                         ask_turn=proposal['ask_turn'], spoken_turn=plan.turn,
                         decided_turn=plan.turn, cut_turn=None, after_turn=None)
                if len(s['history']) < 8:
                    s['history'].append(dict(outcome=proposal['outcome'], turn=plan.turn,
                                             previous=previous))
                if proposal['outcome'] != 'callback_only':
                    s['confirm_turn'] = None
                level = self._staged_level(proposal['outcome'])
                self._commitment_level = level
                self._commitment_turn = plan.turn
                self.scheduler.mark_commitment_resolved()
                self._staged_proposals.pop(plan.turn, None)
            elif heard:
                s['cut_turn'] = plan.turn  # retried at the next safe opportunity
            return
        if line_id.startswith('ST-RESCUE-') and complete:
            fact = line_id[len('ST-RESCUE-'):]
            spec = self.staged_facts.facts[fact]
            for strength in (3, 2, 1):  # the one strength this rescue carried (never a skip)
                if all(normalize(sentence) in heard
                       for sentence in split_sentences(spec.hints[strength - 1])):
                    self.staged_facts.record_spoken(f'ST-HINT-{fact}-{strength}',
                                                    spec.hints[strength - 1], turn=plan.turn)
                    break
            test = next((t for t in (spec.test_text, spec.followup_text)
                         if normalize(t) in heard), spec.test_text)
            if test == spec.followup_text:
                self._staged_followups.add(fact)  # the rescue asked her follow-up test
            self.staged_facts.cue(fact, 'test', plan.turn, test)
            s.update(rescue_turn=plan.turn, rescue_fact=fact, rescue_responses=0)
        elif line_id == 'ST-CONFIRM' and complete:
            s['confirm_turn'] = plan.turn
        elif line_id == 'ST-AFTER-OUTCOME' and (complete or generated_ok):
            s['after_turn'] = plan.turn
        elif (line_id in ('ST-FINISH', 'ST-TIME-CUE') and (complete or generated_ok)
              and self._staged_close_ready()):
            s['next_step_turn'] = plan.turn

    def _staged_finalize(self) -> None:
        """Time-up/terminal record: never a spoken line, never a candidate no for a system cut."""
        from r1_commitment import staged_outcome
        s = self._staged_enrol
        if s['outcome'] is not None:
            return
        decision = staged_outcome(self._staged_evidence(time_up=True))
        s.update(outcome=decision.outcome, reason=decision.reason,
                 condition_ids=list(decision.condition_ids), condition_id=decision.condition_id,
                 decided_turn=self.turn, ask_turn=self.director.pending_enrol_ask_turn)

    def _staged_read_score(self, text: str, *, substantive: bool) -> None:
        """S06 deterministic score readers (rules only, candidate text never stored)."""
        from r1_stages import follow_through_read, pricing_feasibility_read
        if not substantive:
            return
        stage = self.director.stage_id
        reads = self._staged_score_reads
        if stage == 'pricing' and pricing_feasibility_read(text):
            if len(reads['pricing_feasibility']) < 16:
                reads['pricing_feasibility'].append(self.turn)
        if stage in ('decision_close', 'finish') and follow_through_read(text):
            if len(reads['follow_through']) < 16:
                reads['follow_through'].append(self.turn)

    def note_learner_row(self, turn: int, transcript_index: int) -> None:
        """S06: the transcript row the session wrote for the reply to engine ``turn``.

        Staged only; the first row of a reply is its reference (a split reply's later rows
        never move an event already recorded against the first). No-op in legacy mode.
        """
        if not self._staged_roleplay or turn is None or transcript_index is None:
            return
        if turn not in self._staged_learner_rows and len(self._staged_learner_rows) < 400:
            self._staged_learner_rows[turn] = transcript_index

    def _staged_end_reason(self, r_end: float) -> str:
        s = self._staged_enrol
        if s['outcome'] is not None and s['spoken_turn'] is not None:
            return 'evidence'
        if r_end >= self.director.budget_sec:
            return 'clock'
        if self.exit_requested or self._bye_heard:
            return 'candidate_end'
        return 'system_end'

    def staged_trace(self, *, r_end: float | None = None) -> dict[str, Any]:
        """S06: engine-turn clocks and transcript rows the call-map serializer needs.

        Indices, clocks and labels only; never candidate or learner text.
        """
        end = self.last_r if r_end is None else r_end
        return {
            'turns': [[turn, clock[0], clock[1], clock[2]]
                      for turn, clock in sorted(self._staged_turn_clock.items())],
            'learner_rows': [[turn, index]
                             for turn, index in sorted(self._staged_learner_rows.items())],
            'score_reads': {key: list(value) for key, value in self._staged_score_reads.items()},
            'r_end': end,
            'end_reason': self._staged_end_reason(end),
        }

    def staged_enrolment(self, *, final: bool = False) -> dict[str, Any]:
        if final:
            self._staged_finalize()
        import copy
        s = copy.deepcopy(self._staged_enrol)
        s['engagement_acts'] = len(self.staged_facts.engagement)
        return s

    def _signal_due(
        self, r_sec: float, *, quiet: bool, responding: bool, occupied: bool,
    ) -> str | None:
        """Choose an earned practical question, preserving objection and question spacing."""
        if (
            not self._buying_signals or quiet or responding or occupied or self._bye_heard
            or not SIGNAL_FROM_R_SEC <= r_sec < SIGNAL_UNTIL_R_SEC
            or not self._question_budget() or self._turn_ask is not None
            or self._pending_ask is not None or self._commitment_level is not None
            or self.commitment_resolved or self._confirming() or self._closing != CLOSING_OPEN
            or self._last_reply_signoff or self._short_on_time()
            or self.scheduler.open_family is not None or self.tracker.gate.released_count < 1
            or self.scheduler.turns_since_objection() < SPACING_TURNS
            or len(self._buying_signals_log) >= SIGNAL_MAX_PER_CALL
            or (self._buying_signals_log
                and self.turn - self._buying_signals_log[-1]["turn"] < SPACING_TURNS)
        ):
            return None
        candidates = (self.persona.temperament.signals
                      if self.persona.temperament else DEFAULT_SIGNALS)
        used = {entry["id"] for entry in self._buying_signals_log}
        for signal_id in candidates:
            if signal_id in used:
                continue
            if signal_id == N_SIG_DISCOUNT and (
                r_sec < SIGNAL_DISCOUNT_FROM_R_SEC
                or self.tracker.discount_log or self.negotiation.offers
            ):
                continue
            family = "F3" if signal_id == N_SIG_FORMAT else "F1"
            planned = self.scheduler.families_planned
            if planned is not None and family not in planned:
                # Without F1 on the plan, a payment question still needs the fee named.
                if family == "F1" and not self._price_named():
                    continue
            else:
                quality = self.tracker.family_quality.get(family)
                move = F3_PUSH if family == "F3" else F1_COUNTER
                since = self.scheduler.turns_since_delivery(move)
                if not (quality is not None and quality >= 1) and not (
                    since is not None and since >= 1
                ):
                    continue
            return signal_id
        return None

    def _revoice_commitment(self, r_sec: float, reasons: list[str]) -> TurnPlan | None:
        """The graded commitment line the candidate did not hear whole, said again, or None.

        Voice barge-in: a "Great." over "Okay, let's do it. Send me the ..." cut the line before
        its end, or an "Okay." cancelled it before any audio.  The learner earned it and was saying
        it, so the same scripted line (same level, same slot) is said again on this turn, whatever
        the advisor said over it, instead of the commitment being lost to a free reply that may
        only stall.  Not once the commitment is on record, and a forced owed move (other than the
        19:00 stall the line resolves) is spoken first: the line then waits for the following turn.

        Only a line that was played and then cut counts toward ``COMMITMENT_REVOICE_LIMIT`` (and
        only it is stopped by the limit): a line the candidate never heard a word of
        (``reply_lost``) was never said, so saying it now is its first hearing, not a revoice
        (reviewed fix: two lost replays used the limit up, so the first real cut dropped the
        commitment).
        """
        unheard = self._unheard_commitment
        counts = self._unheard_was_cut
        upgrade = self._commit_upgrade and "commitment_upgraded" in unheard.reasons
        if (self.commitment_resolved and not upgrade) or (
            counts and self._commitment_revoices >= COMMITMENT_REVOICE_LIMIT
        ):
            self._unheard_commitment = None
            return None
        owed = self.scheduler.select(r_sec)
        if (
            owed is not None
            and owed.forced
            and owed.id != COMMIT_STALL
            and owed.id != unheard.move_id
        ):
            return None
        self._unheard_commitment = None
        if counts:
            self._commitment_revoices += 1
        reasons.append("commitment_revoiced")
        if upgrade:
            reasons.append("commitment_upgraded")
        self._commitment_plan_asks[self.turn] = self._commitment_plan_asks.get(unheard.turn)
        return self._plan(
            TurnMode.SAY_ONLY,
            reasons,
            scripted=unheard.scripted_text,
            move_id=unheard.move_id,
            level=unheard.commitment_level,
            resolves=True,
        )

    def _restore_lost(self, undo: tuple[Any, ...] | None) -> None:
        """Give back what the plan of a reply cancelled before any audio used up when planned.

        Nothing of it was heard: the advisor's ask is still open (that turn's ask, else the one
        open before it), and the next-step question, the stall rounds inside the close window, the
        count of stalls before it and the farewells on the close ladder are as they were before
        that turn.  The last matters for a farewell that speech-to-text split in two ("... have a
        great day." and "Bye."): the "Bye." cancelled the redirect before any audio, and counting
        that unheard redirect made the "Bye." the second farewell, so the role-play exited before
        14:00 without the candidate ever hearing "Oh wait, before you go..." (reviewed fix).  Now
        the "Bye." is the first farewell again and gets the redirect.
        """
        if undo is None:
            return
        pending, question_used, stall_rounds, stalls, close_attempts, ask = undo
        self._pending_ask = ask if ask is not None else pending
        self.negotiation.question_used = question_used
        self.negotiation.stall_rounds = stall_rounds
        self._stalls = stalls
        self.scheduler.close_attempts = close_attempts

    def reply_lost(self, plan: TurnPlan) -> None:
        """The SDK cancelled ``plan``'s reply before the candidate heard any of it.

        At ``min_words`` 0 an "Okay.", a "Sorry" or a "Hello?" in the one or two seconds the reply
        is being thought of is a turn of its own, and it cancels the reply (the session's
        ``r1_reply_cancelled_before_audio``).  Nothing was heard, so nothing is recorded; the next
        ``plan_turn`` either plans this very plan again (a turn that answers nothing) or plans
        afresh with what this plan used up given back.  A graded commitment line is said again
        either way, and since the candidate heard none of it that is no revoice (it spends nothing
        of ``COMMITMENT_REVOICE_LIMIT``).  The session also reports a reply cut after its first
        audio frame but before any word was heard: that too is a line nobody heard.  Only the
        latest plan counts: a newer turn was already planned otherwise.

        The line that made L-ASIDE-END's question stale was never heard either, so the question is
        the last line said again (``end_question_open``).
        """
        if plan is self._end_stale_by:
            self._end_stale_by = None
            self._end_question_last = self._end_pending
        if self._staged_roleplay and not plan.aside:
            self.staged_facts.discard(plan.turn)
            self._staged_proposals.pop(plan.turn, None)  # an unheard outcome is never on record
            if plan.move_id:
                self.scheduler.unissue(plan.move_id)
            return
        if plan.aside or plan.mode is TurnMode.EXIT or plan.turn != self.turn:
            return
        self._lost_plan = plan
        layers = self._turn_layers
        if layers is None or layers[0] != plan.turn:
            layers = (plan.turn, (), ())
        self._lost_half = _LostHalf(
            turn=plan.turn,
            text=self._turn_text,
            seconds=self._turn_seconds,
            first_probes=layers[1],
            reveal_topics=layers[2],
            kinds=self._turn_kinds,
            issued=self._turn_issued,
            hold=self._turn_hold,
            s2_undo=self._turn_s2_undo,
            conflict=self._turn_conflict,
            intent_key=(
                (plan.move_id or plan.negotiation_id) if plan.mode is TurnMode.INTENT else None
            ),
        )
        self._lost_undo = None if self._turn_undo is None else (*self._turn_undo, self._turn_ask)
        if (
            plan.resolves_commitment
            and plan.commitment_level is not None
            and plan.scripted_text
            and not self.commitment_resolved
        ):
            self._unheard_commitment = plan
            self._unheard_was_cut = False

    @staticmethod
    def _dig_key(candidate_text: str) -> str:
        """The topic of a dig: the needs the question probes, else ``other`` (a third party)."""
        topics = sorted(detect_probes(candidate_text))
        return ",".join(topics) if topics else "other"

    @staticmethod
    def _may_defer(move: Any, r_sec: float) -> bool:
        """Whether a reveal turn may hold ``move`` back for one turn.

        A forced move (its deadline is near) never waits, so the gate's slip limit holds.
        The time cue and the COMMIT-STALL wait too (R1-Q: at turn 79 the cue landed on top of
        a due reveal), except that the stall is the end-game backstop: past
        ``STALL_DEFER_GRACE_SEC`` it is spoken even on a reveal turn, because the role-play
        hard-ends at 20:00.
        """
        if move.forced:
            return False
        past_grace = r_sec >= COMMIT_STALL_R_SEC + STALL_DEFER_GRACE_SEC
        return not (move.id == COMMIT_STALL and past_grace)

    def _may_hold_for_cut(self, move: OwedMove, r_sec: float) -> bool:
        """Whether the owed move a cut line carried may wait one turn (``..._for_interrupt``).

        Once per move, and only while the plan has slack (``_may_hold``).
        """
        return move.id not in self._interrupt_deferred and self._may_hold(move, r_sec)

    def _may_hold_for_challenge(self, move: OwedMove, r_sec: float) -> bool:
        """Whether the owed move may wait one turn for a challenge (``..._for_challenge``).

        Twice per session (two challenges in a row may hold the same move), and only while the plan
        has slack (``_may_hold``).
        """
        return len(self._challenge_deferred) < MAX_CHALLENGE_DEFERRALS and self._may_hold(
            move, r_sec
        )

    def _may_hold(self, move: OwedMove, r_sec: float) -> bool:
        """Whether a cut or a challenge may hold ``move`` back one turn (reviewed fix m4).

        Both holds came with voice barge-in and owner test 7f2a25e6 (before them a cut objection was
        raised again on the very next turn, and a challenge held nothing back).  Stacked with each
        other and with spacing they pushed the later families into forced runs the release before
        them never had: a candidate who cut every objection and challenged the learner every third
        turn got F1 and F4 forced at 35 s an exchange and the time cue never said, and one who cut
        at 65 s lost the F4 push (a missing family, so no score).  So a hold needs:

        * a move that is not forced (``_may_defer``): the deadlines and the forced path are
          unchanged;
        * a move with a deadline: the time cue and the 19:00 stall have no forced path to fall
          back on, so a hold can push the cue out of its 17:00-19:00 window; they are raised again
          at once;
        * slack in the plan (``_ahead_of_pacing``).

        Without them the move is raised again at once, as before the holds (the model still reacts
        to what the advisor said first, and the scripted variants rotate, so it is not word for
        word).
        """
        return (
            move.deadline_sec is not None
            and self._may_defer(move, r_sec)
            and self._ahead_of_pacing(r_sec)
        )

    def _ahead_of_pacing(self, r_sec: float) -> bool:
        """Whether one more turn now still lets every open family land by its deadline.

        At the current pace (the scheduler's expected turn length), the objections still owed up
        to and including each family are given ``SLACK_TURNS_PER_MOVE`` turns each, after the one
        turn the hold costs; every family that is not finished must still make its deadline.  At
        the owner's pace (20-25 s an exchange) there is slack and a cut objection waits; at 35 s
        and slower the plan has no turn to spare until most of it is delivered.
        """
        pace = self.scheduler.lookahead_sec
        owed = 0
        for deadline, move_ids in self.scheduler.pacing_map:
            left = sum(1 for move_id in move_ids if not self.scheduler.is_delivered(move_id))
            owed += left
            if left and r_sec + pace * (1 + SLACK_TURNS_PER_MOVE * owed) > deadline:
                return False
        return True

    def _may_hold_s1(self, move: OwedMove, r_sec: float) -> bool:
        """``_may_hold`` for the holds M032 S1 added (respond first, SWEEP-1's push reaction)."""
        return self._may_hold(move, r_sec) and self._s1_slack(r_sec)

    def _s1_slack(self, r_sec: float) -> bool:
        """Whether the M032 S1 waits and holds may spend a turn now (reviews S1-R1, S1-R2, S1R-4).

        Stricter than ``_ahead_of_pacing``, which the holds of before keep (flags off is unchanged):

        * the pace is the slowest recent turn (``cautious_lookahead_sec``), not the 4-turn
          average, so a candidate who slows down mid-call stops the S1 waits at once instead of
          four turns later (on a step from 20 s to 55-80 s an exchange the average let natural-
          moment waits and respond-first holds push F4 past its deadline);
        * and the graded moves still owed can all land by ``S1_FINISH_BY_SEC`` (R 10:00) at
          ``S1_FINISH_TURNS_PER_MOVE`` turns each.  From 10:00 on a stop is scored (the gate's
          10-minute minimum) but only with every family delivered, so S1 spreads the families
          inside the first ten minutes and never makes a stop after 10:00 unscored that the
          release before it would have scored; past that point the moves come as before.
        """
        pace = self.scheduler.cautious_lookahead_sec
        owed = 0
        for deadline, move_ids in self.scheduler.pacing_map:
            left = sum(1 for move_id in move_ids if not self.scheduler.is_delivered(move_id))
            owed += left
            if left and r_sec + pace * (1 + SLACK_TURNS_PER_MOVE * owed) > deadline:
                return False
        return r_sec + pace * (1 + S1_FINISH_TURNS_PER_MOVE * owed) <= S1_FINISH_BY_SEC

    def _wants_aside(self, break_kind: str | None) -> bool:
        """The one-off aside: a coaching request, or the second "are you an AI?" question."""
        if break_kind is None or self._coach_played or len(self._asides) >= MAX_ASIDES:
            return False
        return break_kind == "coach" or self._ai_questions >= 1

    def _bye_due(self) -> bool:
        """D3-EXIT1 / D4-EXIT1: her short goodbye back is owed before the exit line.

        With R1_EXIT_WRAP_V2 only her last line ENDING on a farewell makes it unnecessary ("I'll
        keep an eye out for the invite." is no goodbye, so his "Take care, bye for now!" gets one);
        otherwise any closer did (the release before)."""
        if flag_on(FLAG_EXIT_WRAP_V2):
            return not self._last_reply_farewell
        return not self._last_reply_closer

    def _decider_hold_due(self, move: OwedMove, r_sec: float) -> bool:
        """D4-DECIDER1: the owed F4 push waits after a line that voiced the decider stall."""
        if move.id != F4_PUSH or not flag_on(FLAG_DECIDER_SPACING):
            return False
        if self._decider_voiced_turn is None or self._decider_asked_now:
            return False
        if self.turn - self._decider_voiced_turn > DECIDER_HOLD_TURNS:
            return False
        if move.forced or (
            move.deadline_sec is not None
            and move.deadline_sec - r_sec <= DECIDER_HOLD_DEADLINE_SEC
        ):
            return False
        return True

    def _farewell_run_due(self, reading: str, close_attempt: bool, r_sec: float) -> bool:
        """D4-GOODBYE1 (R1_FAREWELL_READ_V3): the advisor's second farewell or courtesy turn in a
        row, from R 14:00, once the commitment is on record or she has said her goodbye.

        Before 14:00 the S3.3 early-close aside decides (consent rule unchanged)."""
        farewellish = (
            close_attempt
            or courtesy_goodbye(reading, wide=True)
            or ends_on_farewell(reading, wide=True)
        )
        self._farewell_run = self._farewell_run + 1 if farewellish else 0
        # Review D4R-7: one turn of the run must take leave, not only thank her.
        real = farewellish and _REAL_LEAVE_TAKING.search(fold(reading)) is not None
        self._farewell_run_real = farewellish and (
            real or (self._farewell_run > 1 and self._farewell_run_real)
        )
        settled = (
            self.scheduler.commitment_resolved
            or self._commitment_level is not None
            or self._closing == CLOSING_CLOSED
        )
        return (
            self._farewell_run >= FAREWELL_RUN_EXIT
            and self._farewell_run_real
            and r_sec >= EARLY_CLOSE_BEFORE_SEC
            and settled
        )

    def exit_kind(self) -> str:
        """D4-EXIT1: how the role-play ended, for its one exit line (R1_EXIT_WRAP_V2).

        ``farewell`` (the advisor's goodbye, the close ladder or an early close taken after her
        bye, and the stop after her last point), ``aside`` (a yes to Christy's own question: the
        wrap offer, the early close, the hang-up or the end aside), ``end_request`` (the candidate
        asked to stop and no question was needed) and ``time_cap`` (R 20:00 or the S cap).

        Review D4R-5: after her last point the learner (or the candidate in role) spoke last, so
        Christy comes back with her name and a thanks (the farewell form), never the aside form."""
        if self._exit_via_close or self.exit_farewell:
            return EXIT_FAREWELL
        if self.wrap_accepted:
            return EXIT_ASIDE
        point = self._last_point
        if point is not None and point.get("answer") in ("exit", "quiet", "auto"):
            return EXIT_FAREWELL
        if self.end_confirmed:
            return EXIT_END_REQUEST if self._end_explicit else EXIT_ASIDE
        if self.exit_requested:
            return EXIT_END_REQUEST
        return EXIT_TIME

    def _learner_bye(self) -> str:
        """D3-EXIT1: her short goodbye back (a line id), rotated; "You too, bye!" only when he
        wished her something ("take care", "have a good evening")."""
        options = LEARNER_BYE_LINES
        if _WISHES_HER.search(fold(str(self._turn_reading or ""))) is None:
            options = tuple(item for item in LEARNER_BYE_LINES if item != LEARNER_BYE_YOU_TOO)
        return pick_variant(options, self.seed, self.turn)

    def _inrole_first(self, break_kind: str | None) -> bool:
        """D3-ASIDE1 (b) (R1_COACH_AFTER_INROLE): a first role mix-up ("I'm planning to buy one of
        your products") is corrected by her in role (ROLE_CONFUSION_NOTE); the coach aside plays
        only when it persists on a later turn, so the roles are never explained twice in a row."""
        if (
            break_kind != "coach"
            or not self._role_confused
            or not flag_on(FLAG_COACH_AFTER_INROLE)
            or self._inrole_corrected is not None
        ):
            return False
        self._inrole_corrected = self.turn
        return True

    def _aside_plan(self, kind: str, r_sec: float, turn_index: int | None) -> TurnPlan:
        """L-ASIDE-COACH, spoken by the interviewer; the turn is excluded from evidence.

        The candidate's words are not observed by the scheduler or the tracker, the
        role-play clock is the session's to pause, and nothing in the schedule moves.
        """
        self._coach_played = True
        self._coach_turn = self.turn
        self._after_coach = True  # M032 S2 item 7: the next reply carries on, no new greeting
        self._asides.append(
            {"kind": kind, "after_roleplay_turn": self.turn, "transcript_turn": turn_index}
        )
        self._break_kind = kind
        return self._plan(
            TurnMode.SAY_ONLY,
            ["aside_coach", f"character_break:{kind}"],
            # M032 S6 (SWEEP-30): the reworded aside, or revision 21's with R1_TRANSITION_REPAIR=0.
            scripted=self._aside_text("L-ASIDE-COACH"),
            voice="interviewer",
            aside=True,
            line_id="L-ASIDE-COACH",
        )

    def _aside_text(self, line_id: str) -> str:
        """An interviewer aside as the session's ``render_line`` speaks and warms it: the text
        ``active_line_id`` picks, then, in the legacy flow, its "-MC" twin (owner 2026-12-04,
        ``R1_MOCK_CALL_WORDING``: "the mock call"); a staged session keeps its texts."""
        spoken = active_line_id(line_id)
        if not self._staged_roleplay:
            spoken = mock_call_id(spoken)
        return script_line(spoken, **self.persona.line_values)

    def _end_aside_plan(
        self, r_sec: float, turn_index: int | None, *, by_model: bool = False
    ) -> TurnPlan:
        """L-ASIDE-END, once: say "end the interview" to stop, otherwise carry on.

        Like the coach aside it is excluded from evidence (nothing observes the candidate's
        words, no owed move is issued, the schedule does not move) and the session pauses R.
        It is asked only before R = 14:00 with no commitment on record, and not for a request that
        names the interview or the role play (that one is confirmed at once, ``_end_plan``).  The
        next candidate turn that is more than a fragment answers it (``_end_pending``); only end
        words confirm (``confirms_end``), and so does a later end request, while R < 14:00 and no
        commitment is on record.  After that both are farewells (the close ladder, see
        ``plan_turn``).  ``by_model``: the end-intent model, not the lexical detector, heard the
        request (reason ``end_intent_model``).
        """
        self._end_aside = {
            "after_roleplay_turn": self.turn,
            "transcript_turn": turn_index,
            "r_sec": round(r_sec, 1),
            "question_asked": True,
            "confirmed": False,
        }
        self._end_pending = True
        self._end_question_last = True
        return self._plan(
            TurnMode.SAY_ONLY,
            ["aside_end_request"] + (["end_intent_model"] if by_model else []),
            # D3-ASIDE1 (a) (R1_END_ASIDE_V2): a yes/no question instead of the magic phrase; the
            # line id (and its answer handling: a settled bare yes confirms) is unchanged.  Owner
            # 2026-11-24 (R1_SPOKEN_LINES): rendered through ``active_line_id``, like the session's
            # ``render_line``, so the warmed clip and the quoted question are what is spoken.
            scripted=self._aside_text(
                END_ASIDE_TEXT_V2 if flag_on(FLAG_END_ASIDE_V2) else "L-ASIDE-END"
            ),
            voice="interviewer",
            aside=True,
            line_id="L-ASIDE-END",
        )

    def end_question_lapsed(self) -> None:
        """The candidate said nothing after L-ASIDE-END: the silence ladder's prompt comes next.

        Silence is handled as it always was, so an answer to "Are you still there?" is not an
        answer to L-ASIDE-END: the question is no longer pending (a later end request still ends).
        """
        self._end_pending = False
        self._end_question_last = False

    @property
    def end_question_open(self) -> bool:
        """True while L-ASIDE-END's question waits for its answer and is the last line said.

        Only then may a bare yes confirm (``confirmed_yes``), a model "maybe" answer it, and the
        end-intent model be told the question was just asked.  A fragment leaves the question
        pending, but once the learner answers it in role (``plan_turn``) the next turn is said to
        her, not to the interviewer (reviewed fix: "Okay.", her reply, then "Yes." ended the
        role-play).
        """
        return self._end_pending and self._end_question_last

    def _end_plan(
        self, turn_index: int | None, *, r_sec: float, by_model: bool = False, late: bool = False
    ) -> TurnPlan:
        """The candidate confirmed the stop: the role-play exits into the interviewer's wrap-up.

        Owner decision 2026-10-29 ("the role play should end and the finishing part of Christy the
        interviewer should come in"; "score it if checks pass").  The plan is the role-play exit
        (``exit_requested``, as the close ladder's exit sets it), so the session says L-EXIT and
        runs the wrap-up and the ordinary completion; the fidelity checks then decide whether the
        early end is scored (R reached 10:00, every family delivered and the rest), so at 5:00 it
        never is.  No new outcome and no new path: a second "bye" before 14:00 reaches this exit
        too.  The turn is excluded from evidence (the scheduler, the tracker and the word counts
        never see it; the session writes its row as ``aside``, so the API gate's speech-to-text
        check leaves it out as well) and changes no commitment, disclosure or schedule state.  A
        FIRST request that names the interview or the role play, and that the turn ends on, gets
        here with no question asked: it is then recorded with ``question_asked`` false and the
        reason ``end_request_explicit``.  So does one the end-intent model judged "end" and that
        names the interview or the role play (owner decision 2026-10-30; reason
        ``end_intent_model`` as well, which also marks a confirmation only the model heard).
        """
        reasons = ["end_confirmed"] + (["end_intent_model"] if by_model else [])
        # D4-EXIT1: no question of Christy's was answered here, so her exit line answers the
        # request itself ("Sure. Let's pause ...").
        self._end_explicit = self._end_aside is None or late
        if self._end_aside is None or late:
            reasons.insert(0, "end_request_explicit")
        if late:
            reasons.append("end_request_late")  # M032 SWEEP-24: from 14:00, never in role
        if self._end_aside is None:
            self._end_aside = {
                "after_roleplay_turn": self.turn,
                "transcript_turn": turn_index,
                "r_sec": round(r_sec, 1),
                "question_asked": False,
                "confirmed": False,
            }
        self._end_aside["confirmed"] = True
        self._end_aside["answer_transcript_turn"] = turn_index
        self._end_pending = False
        self._end_question_last = False
        self.end_confirmed = True
        self.exit_requested = True
        return self._plan(TurnMode.EXIT, reasons)

    # ------------------------------------------------- M032 S3: endings, the asides and abuse
    def _question_open(self) -> bool:
        """An interviewer question or the last point waits for its answer: no new aside now."""
        return self._wrap_open or self._end_pending or self._exit_after_last_point

    def _early_asks(self) -> int:
        """How often Christy asked about an in-role close before 14:00 (S3.3)."""
        return sum(1 for offer in self._wrap_offers if offer["trigger"] == TRIGGER_EARLY_CLOSE)

    def _hangups(self) -> int:
        """How often the learner hung up on abuse (S3.4)."""
        return sum(1 for offer in self._wrap_offers if offer["trigger"] == TRIGGER_ABUSE)

    def _final_price_asked(self, move_id: str | None) -> bool:
        """L3 (R1_PRICE_ASKED_ONCE): she asked for the final price lately and no offer came since.

        The F1 pair carry the price in their own brief and are never told this.
        """
        if self._final_asked is None or move_id in (F1_ANCHOR, F1_COUNTER):
            return False
        turn, offers = self._final_asked
        if len(self.negotiation.offers) != offers or self.turn - turn > FINAL_ASKED_TURNS:
            self._final_asked = None  # a new figure, or long enough ago: she may ask again
            return False
        return flag_on(FLAG_PRICE_ASKED_ONCE)

    def _price_met_or_offered(self) -> bool:
        """Review D3R-6: the advisor named the $7,000 (or less) this turn, or his best offer
        already meets it: her taking it up ("If you can do $7,000, I'm in.") is no comparison to
        drop, and a note that she already reacted to the figure would contradict the price-met
        note."""
        best = self.negotiation.best_offer_usd
        return self._anchor_named_now or (best is not None and best <= ANCHOR_USD)

    def _abuse_hangs_up(self, text: str) -> bool:
        """S3.4: ``text`` is abuse aimed at her that the hang-up below would answer now."""
        return (
            flag_on(FLAG_ABUSE_HANGUP)
            and self._hangups() < HANGUP_LIMIT
            and not self._question_open()
            and detect_abuse(text, names=(self.persona.first_name,))
        )

    def _enter_closing(self, state: str) -> None:
        """S3.2: move the closing state (counted per state entered; no text)."""
        if self._closing != state:
            self._closing = state
            self._closing_states[state] = self._closing_states.get(state, 0) + 1

    def _read_close(self, reading: str, close_attempt: bool, reasons: list[str]) -> bool:
        """S3.1 (R1_CLOSING_STATE): whether this advisor turn closes the call in role.

        Besides ``is_close_attempt``: a hand-over close ("Take your time and call me back
        later.", ``hands_over_close``), and a courtesy-only or hollow turn right after her own
        sign-off or her goodbye (a mutual goodbye).  Anything with substance releases the closing
        state (a question, a pitch, more than courtesy).
        """
        signed_off = self._last_reply_signoff or self._closing != CLOSING_OPEN
        courtesy = courtesy_only(reading) or is_hollow_turn(reading)
        handover = not close_attempt and hands_over_close(reading, after_sign_off=signed_off)
        # Review S3R-3 / S3R-1 (naturalness): a mutual goodbye takes leave ("Sure. Thank you.");
        # a hollow or acknowledging turn ("Hmm.", "Okay, so", "We have EMI options.") is the
        # advisor thinking or going on, and only keeps the closing state where it is.
        mutual = (
            not close_attempt
            and not handover
            and signed_off
            and courtesy_goodbye(reading, wide=flag_on(FLAG_FAREWELL_READ_V3))
        )
        if flag_on(FLAG_FAREWELL_EXIT_V2):
            # D3-EXIT1: after her sign-off, a goodbye that recaps or promises first and ENDS on a
            # farewell ("Thanks, you too. I'll send that invite right away. Good night.") is
            # mutual too; and her reply to a courtesy-only turn keeps her own goodbye.
            self._courtesy_after_signoff = signed_off and courtesy
            if not close_attempt and not handover and signed_off and ends_on_farewell(reading):
                mutual = True
        if handover:
            self._handover_closes += 1
            reasons.append("handover_close")
        elif mutual:
            self._mutual_goodbyes += 1
            reasons.append("mutual_goodbye")
        elif not close_attempt and not courtesy and self._closing != CLOSING_OPEN:
            self._enter_closing(CLOSING_OPEN)  # the advisor said something real: the call goes on
        return close_attempt or handover or mutual

    def _yield_snapshot(self) -> tuple[Any, ...]:
        """Review S7L-R2: the state this turn's readers may change before the floor check."""
        open_q = None if self._open_q is None else dict(self._open_q)
        return (
            self._price_dodges,
            open_q,
            self._open_q_dodged,
            frozenset(self._come_back_spent),
            self._dodge_now,
        )

    def _yield_restore(self, snapshot: tuple[Any, ...], turn: int) -> None:
        """Review S7L-R2: a floor-yield turn is transparent ("Sure, go ahead." asked nothing).

        Its readers counted no price dodge and closed no open question, and the windows that
        expect the answer on the turn right after her question (her price probe, her SWEEP-7
        question, a dodge's come-back window) move on by one turn, so the advisor's real answer on
        the next turn is read as the answer it is.
        """
        dodges, open_q, dodged, spent, dodge_now = snapshot
        self._price_dodges = dodges
        self._open_q_dodged = dodged
        self._come_back_spent = set(spent)
        self._dodge_now = dodge_now
        if self._price_asked_turn is not None and self._price_asked_turn == turn - 1:
            self._price_asked_turn = turn
        if open_q is not None:
            if open_q["asked_turn"] == turn - 1:
                # The line that asked it is still the one she was last heard on.
                open_q.setdefault("heard_turn", open_q["asked_turn"])
                open_q["asked_turn"] = turn
            if open_q["dodged_turn"] is not None:
                open_q["dodged_turn"] += 1
        self._open_q = open_q

    def _floor_yield_plan(
        self,
        reasons: list[str],
        *,
        cut: bool,
        cut_move: str | None,
        live: bool,
        split: _LostHalf | None,
    ) -> TurnPlan:
        """M032 SWEEP-33: the advisor asked for the floor, so she yields in a few scripted words.

        Nothing is issued and no hold budget is spent: the owed move simply stays owed (it was not
        forced, ``_may_defer``).  The cut this turn consumed is re-armed for the next real turn
        (which gets the cut-move hold and the interrupted note as it would have), never counted in
        ``_interrupt_deferred``; a carried first half (S1 item 7) is kept for that turn too.  The
        apologetic pair when the request cut her line or her reply never got out.
        """
        self._floor_yields += 1
        self._learner_cut, self._cut_move = cut, cut_move
        self._floor_rearm = (cut, cut_move)
        if split is not None:
            self._floor_half = split
            self._split_replans = max(0, self._split_replans - 1)  # counted on the real turn
        self._turn_kinds = frozenset()
        self._notes = []
        pair = FLOOR_YIELD_SORRY_LINES if cut or live else FLOOR_YIELD_LINES
        line_id = pick_variant(pair, self.seed, self._floor_yields - 1)
        reasons.append("floor_yield")
        return self._plan(TurnMode.SAY_ONLY, reasons, scripted=script_line(active_line_id(line_id)))

    def _winding_plan(self, reasons: list[str]) -> TurnPlan:
        """S3.2: the advisor is closing the call: one short, warm goodbye in her own words."""
        self._enter_closing(CLOSING_WINDING)
        reasons.append("closing_winding")
        return self._plan(TurnMode.LLM_REPLY, reasons, winding=True)

    def _early_close_plan(
        self, r_sec: float, turn_index: int | None, reasons: list[str]
    ) -> TurnPlan:
        """S3.3 (D-M032-2): Christy asks before an in-role close ends the role-play before 14:00.

        R is paused (an aside).  The turn was said to the learner and stays evidence.  Below R =
        10:00 the line adds that there is still time (a stop there leaves the attempt unscored).
        A yes ends the role-play, a no resumes it and the learner carries on with a real point
        (``continuation_plan``); answered like L-ASIDE-WRAP (``_wrap_answer_plan``).
        """
        line_id = EARLY_CLOSE_TIME_LINE if r_sec < FIDELITY_MIN_R_SEC else EARLY_CLOSE_LINE
        farewell_v2 = flag_on(FLAG_FAREWELL_EXIT_V2)
        if farewell_v2 and line_id == EARLY_CLOSE_LINE:
            line_id = EARLY_CLOSE_LINE_V2  # D3-ASIDE1 (c)
        self._enter_closing(CLOSING_WINDING)
        self._wrap_open = True
        self._wrap_offers.append(
            {
                "r_sec": round(r_sec, 1),
                "trigger": TRIGGER_EARLY_CLOSE,
                "after_roleplay_turn": self.turn,
                "transcript_turn": turn_index,
                "answer": None,
                "line": line_id,
            }
        )
        plan = self._wrap_line_plan(line_id, [*reasons, "early_close:offer"])
        self._early_close_bye = None
        if farewell_v2 and self._bye_due():
            # D3-ASIDE1 (c), review D3R-8: her short goodbye back is said only once the candidate
            # takes the stop (`_wrap_answer_plan`), so a "keep going" never resumes a call she
            # has already said bye to.
            self._early_close_bye = self._learner_bye()
        return plan

    def _hangup_plan(self, r_sec: float, turn_index: int | None, reasons: list[str]) -> TurnPlan:
        """S3.4 (D-M032-3): she ends the call in role in one line, then Christy asks (R paused).

        The session says L-LEARNER-HANGUP in her voice (``prelude_line``), then L-ASIDE-HANGUP.
        A yes ends the role-play; a no resumes it with her cool (``COOL_NOTE``).  The abusive
        turn was said to her and stays evidence; nothing is graded here.
        """
        self._wrap_open = True
        self._wrap_offers.append(
            {
                "r_sec": round(r_sec, 1),
                "trigger": TRIGGER_ABUSE,
                "after_roleplay_turn": self.turn,
                "transcript_turn": turn_index,
                "answer": None,
                "line": HANGUP_ASIDE_LINE,
            }
        )
        plan = self._wrap_line_plan(HANGUP_ASIDE_LINE, [*reasons, "abuse_hangup"])
        # Review S3R-5: until the session has said her hang-up line and Christy's question begins
        # (``hangup_prelude_done``), a turn cannot answer that question: it waits.
        self._hangup_prelude = True
        return replace(plan, prelude_line=HANGUP_LINE)

    def hangup_prelude_done(self) -> None:
        """S3.4: her hang-up line is over and Christy's question starts (or will not be said)."""
        self._hangup_prelude = False

    def _late_end_request(
        self, turn_index: int | None, *, r_sec: float, by_model: bool
    ) -> TurnPlan:
        """SWEEP-24: an explicit request to end the exercise from 14:00 is never answered in role.

        Nothing required owed: the role-play exit (no WEAK line, no close-ladder count).  One owed
        move that completes the schedule (the only required move pending, F1-COUNTER delivered):
        L-ASIDE-LAST-POINT, then the learner raises it (forced) and the next real turn exits, once
        per session.  More owed: the exit at once, as an explicit request before 14:00 does.
        """
        self._late_end_requests += 1
        pending = self.scheduler.required_pending()
        if (
            len(pending) == 1
            and (self.scheduler.is_delivered(F1_COUNTER)
                 or (self.scheduler.families_planned is not None
                     and "F1" not in self.scheduler.families_planned))
            and self._last_point is None
        ):
            move = self.scheduler.next_forced_peek(r_sec)
            if (
                move is not None
                and move.id == pending[0]
                and (not flag_on(FLAG_LAST_POINT_V2) or self._last_point_worth(move.id))
            ):
                return self._last_point_plan(move.id, r_sec, turn_index, by_model=by_model)
        return self._end_plan(turn_index, r_sec=r_sec, by_model=by_model, late=True)

    def _last_point_worth(self, move_id: str) -> bool:
        """D3-END1 (R1_LAST_POINT_V2): the last point is worth a stop request's delay only for a
        family's primary she has not voiced: never a push (its point was made by the primary),
        never F4 once she named her decision maker, and never a point she already made in a free
        reply (M04: "Like I said, I'd need to talk it over with my father first" a second time)."""
        if move_id not in _LAST_POINT_PRIMARIES:
            return False
        if move_id == F4_PRIMARY and (
            self._decider_said_turn is not None or self._stall_themes.get("decider", 0) > 0
        ):
            return False
        said = " ".join(self._spoken.snapshot())
        return not (said and self.scheduler.spoken_proves(move_id, said))

    def _last_point_plan(
        self, move_id: str, r_sec: float, turn_index: int | None, *, by_model: bool
    ) -> TurnPlan:
        """SWEEP-24: Christy says it will stop in a moment; the learner's last point follows."""
        self._last_point = {
            "move_id": move_id,
            "r_sec": round(r_sec, 1),
            "after_roleplay_turn": self.turn,
            "transcript_turn": turn_index,
            "answer": None,
        }
        self._exit_after_last_point = True
        self._continuation_due = ("last_point", move_id)
        reasons = ["end_request_explicit", "end_request_late", "last_point_aside"]
        if by_model:
            reasons.append("end_intent_model")
        line_id = LAST_POINT_LINE_V2 if flag_on(FLAG_LAST_POINT_V2) else LAST_POINT_LINE
        plan = self._wrap_line_plan(line_id, reasons)
        return replace(plan, continuation=True)

    def _after_last_point(
        self, text: str, turn_index: int | None, *, backchannel: bool, repair: bool
    ) -> TurnPlan | None:
        """SWEEP-24: the turn after her last point (None: plan it as usual).

        A real turn ends the role-play (``end_request_late_exit``); "No, carry on" resumes it; a
        "Sorry?" gets her point again; a back-channel or a fragment waits.
        """
        point = self._last_point or {}
        if declines_end(text) and not confirms_end(text):
            self._exit_after_last_point = False
            point["answer"] = "resumed"
            return None
        if repair and not backchannel:
            self._notes = [_cut_repeat_note()]
            self._price_notes = []
            return self._plan(TurnMode.LLM_REPLY, ["last_point_repeat"])
        if backchannel or word_count(text) <= END_FRAGMENT_WORDS:
            return self._wrap_line_plan(None, ["last_point_pending"])
        self._exit_after_last_point = False
        point["answer"] = "exit"
        point["answer_transcript_turn"] = turn_index
        # Review S3R-4: this turn answers her last point in role, so it is a role-play turn (the
        # session keeps its row as evidence): counted like any other, so the engine's fidelity and
        # the API gate's transcript stats read the same turns.
        words = word_count(text)
        self._word_counts.append(words)
        self._stt_word_counts.append(words)
        self.exit_requested = True
        return self._plan(TurnMode.EXIT, ["end_request_late_exit"])

    def last_point_lapsed(self) -> bool:
        """SWEEP-24: a quiet after her last point ends the role-play (True when it did)."""
        if not self._exit_after_last_point:
            return False
        self._exit_after_last_point = False
        if self._last_point is not None:
            self._last_point["answer"] = "quiet"
        self.exit_requested = True
        return True

    def drop_resume_continuation(self) -> bool:
        """Review S3R-7: the resume line after an aside is not owed once a newer turn was planned.

        Only S3.3's resume ("No." to the early-close question): her last point (SWEEP-24) is still
        owed whatever the candidate said.  True when one was dropped.
        """
        if self._continuation_due is None or self._continuation_due[0] != "resume":
            return False
        self._continuation_due = None
        return True

    def continuation_plan(self, r_sec: float) -> TurnPlan | None:
        """The learner's line right after an aside (``_continuation_plan``), or None."""
        return self._with_staged_prefix(self._continuation_plan(r_sec))

    def _continuation_plan(self, r_sec: float) -> TurnPlan | None:
        """The learner's line right after an aside (S3.3's resume, SWEEP-24's last point), or None.

        The session asks for it once the aside has played and speaks it as her reply (no candidate
        turn: the turn and its evidence are the ones before the aside).  The last point is the owed
        move, forced, with the last-point brief and no "Oh wait" opener; the resume picks the call
        up with an owed move or one real question, never a greeting or a goodbye.
        """
        due, self._continuation_due = self._continuation_due, None
        if due is None or self.exit_requested:
            return None
        kind, move_id = due
        self.last_r = r_sec
        # Review S3R-1: a continuation answers no candidate turn, so nothing of the turn before the
        # aside is given back if its reply is cancelled before any audio (``reply_lost``).
        self._turn_undo = None
        self._notes = []
        self._price_notes = []
        self._force_curiosity = False
        if kind == "last_point":
            move = self.scheduler.next_forced_peek(r_sec)
            if move is None or move.id != move_id:
                return None  # it was delivered meanwhile: nothing is left to say
            move = self.scheduler._force_next(r_sec) or move
            self.scheduler.issue(move)
            self._turn_issued = move.id
            return self._intent_plan(
                move,
                ["continuation:last_point", f"owed:{move.id}:forced"],
                redirect=False,
                last_point=True,
                first_probes=(),
                reveal_topics=(),
                monologue=None,
            )
        self._notes.append(CONTINUE_NOTE)
        reasons = ["continuation:resume"]
        move = self.scheduler.select(r_sec)
        if move is not None and move.id != COMMIT_STALL:
            probe = self._probe_step(move, r_sec) if self._probe_first else None
            if probe is not None:
                return self._probe_plan(
                    probe, reasons, first_probes=(), reveal_topics=(), monologue=None
                )
            self.scheduler.issue(move)
            self._turn_issued = move.id
            reasons.append(f"owed:{move.id}" + (":forced" if move.forced else ""))
            return self._intent_plan(
                move,
                reasons,
                redirect=False,
                first_probes=(),
                reveal_topics=(),
                monologue=None,
            )
        reasons.append("free_reply")
        curiosity = self._curiosity_for_free_reply(
            force=True, skip=self._curiosity_closed(r_sec)
        )
        return self._plan(TurnMode.LLM_REPLY, reasons, curiosity=curiosity)

    # ------------------------------------------------------------- M2: the wrap-up offer
    @property
    def wrap_question_open(self) -> bool:
        """True while L-ASIDE-WRAP waits for its answer (the next candidate turn answers it)."""
        return self._wrap_open

    @property
    def open_question_line(self) -> str | None:
        """The interviewer's question the next candidate turn answers, if any (its line id)."""
        if self.end_question_open:
            return "L-ASIDE-END"
        if not self._wrap_open:
            return None
        # M032 S3: the early-close and hang-up questions are answered like the offer.
        return self._open_wrap_line()

    def _open_wrap_line(self) -> str:
        """The line of the offer now open (D5-ASIDE-WRAP2: L-ASIDE-WRAP or L-ASIDE-WRAP-AGAIN)."""
        if not self._wrap_offers:
            return WRAP_OFFER_LINE
        return str(self._wrap_offers[-1].get("line") or WRAP_OFFER_LINE)

    def _next_wrap_offer_line(self) -> str:
        """D5-ASIDE-WRAP2 (``R1_WRAP_OFFER_VARIANT``): L-ASIDE-WRAP-AGAIN once an offer to wrap up
        was already made this session, else L-ASIDE-WRAP."""
        if not wrap_offer_variant_enabled():
            return WRAP_OFFER_LINE
        made = any(
            str(offer.get("line") or WRAP_OFFER_LINE) in _WRAP_OFFER_LINES
            and str(offer.get("trigger") or "") not in ("early_close", "abuse")
            for offer in self._wrap_offers
        )
        return WRAP_OFFER_AGAIN_LINE if made else WRAP_OFFER_LINE

    def settles_as_yes(self, text: object) -> bool:
        """True for a short yes to an open question: the session lets it settle before planning.

        A bare yes to L-ASIDE-END (``is_bare_yes``), or a short yes to L-ASIDE-WRAP
        (``is_short_wrap_yes``, which also takes "Okay." and "Sounds good.").
        """
        if self.end_question_open and is_bare_yes(text):
            return True
        if self._wrap_open and self._wrap_offers[-1]["trigger"] == TRIGGER_EARLY_CLOSE:
            # M032 S3.3: "you're welcome to keep going, or if you'd rather stop, just say so": a
            # bare "Okay.", "Sure.", "Yes." or "Go ahead." could mean either (review S3R-2,
            # naturalness), so nothing settles as a yes; only words that stop do.
            return False
        return self._wrap_open and is_short_wrap_yes(text)

    def _wrap_trigger(self, r_sec: float) -> str | None:
        """Why the interviewer may offer to wrap up now, or None (M2, ``WRAP_OFFER_*``).

        Never before 14:00 or from 18:30, never while an interviewer question is open or after the
        exit, at most ``WRAP_OFFER_LIMIT`` times, and not within ``WRAP_OFFER_COOLDOWN_SEC`` of a
        no.  Then: the commitment is resolved, or the call is going nowhere (``WRAP_STALE_TURNS``
        advisor turns in a row that raised nothing new, ``WRAP_HOLLOW_TURNS`` hollow turns in a
        row, or ``WRAP_LATE_STALLS`` stall reasons from 14:00 on).
        """
        if (
            self.exit_requested
            or self._wrap_open
            or self._end_pending
            or self._exit_after_last_point  # M032 SWEEP-24: the role-play is already ending
            or self._wrap_offers_made() >= WRAP_OFFER_LIMIT
            or not WRAP_OFFER_FROM_R_SEC <= r_sec < WRAP_OFFER_UNTIL_R_SEC
        ):
            return None
        if (
            self._wrap_declined_at is not None
            and r_sec - self._wrap_declined_at < WRAP_OFFER_COOLDOWN_SEC
        ):
            return None
        if self.commitment_resolved:
            return "commitment_resolved"
        if (
            self._stale_run >= WRAP_STALE_TURNS
            or self._hollow_run >= WRAP_HOLLOW_TURNS
            or self._late_stalls >= WRAP_LATE_STALLS
        ) and not self.scheduler.graded_moves_owed(r_sec):
            # Review fix: not while a graded move is owed (F4 is due by 15:30): an
            # accepted offer would end the role-play before it and fail the gate.
            return "going_nowhere"
        return None

    def _wrap_offers_made(self) -> int:
        """The offers to wrap up from 14:00 (M032 S3's early-close and hang-up asks not counted)."""
        return sum(
            1
            for offer in self._wrap_offers
            if offer["trigger"] not in (TRIGGER_EARLY_CLOSE, TRIGGER_ABUSE)
        )

    def _reask_questions(self) -> tuple[str, ...]:
        """SWEEP-11's re-ask may repeat her last questions; with R1_ACK_PRESS (D5-LRN-ACKFALL1) also
        the questions of her two replies before, so the asked-for re-ask is never a repeat."""
        if not flag_on(FLAG_ACK_PRESS):
            return self._last_questions
        recent = [q for questions in self._question_history[-3:] for q in questions]
        return tuple(dict.fromkeys((*self._last_questions, *recent)))

    def _advisor_hollow(self) -> bool:
        """D5-LRN-ACKFALL1: his turn is a lone acknowledgement ("Okay.", "Yeah, okay.")."""
        reading = str(self._turn_reading or "")
        words = normalize(reading).split()
        return (
            is_hollow_turn(reading)
            and bool(words)
            and all(word in _NO_ANSWER_ACKS for word in words)
        )

    def _learner_asked_last(self) -> bool:
        """The learner's last line asked the advisor something: the next words are theirs."""
        return bool(self._asked) and self._asked[-1]

    # ------------------------------------------------- M032 SWEEP-7: the come-back
    def _read_open_question(self, reading: str, turn: int) -> None:
        """Whether this advisor turn answered, dodged or left her open question (R1_COME_BACK).

        Read on the advisor turn right after the line that asked it (``asked_turn``): an answer on
        the topic closes it, a dodge (``dodged_question``) opens the come-back window, and anything
        else closes it (a plain pitch is no dodge).  A second dodge after the come-back closes it
        for good (course facts after two dodges are S2P's), and so does a dodge once the session's
        come-backs are spent.  A window that passed with no free reply closes it.
        """
        open_q = self._open_q
        if open_q is None or not flag_on(FLAG_COME_BACK):
            return
        topic = open_q["topic"]
        if open_question_covered(topic, reading) or (
            flag_on(FLAG_COME_BACK_V2) and answers_in_kind(topic, reading)
        ):
            # D4-COMEBACK1: "Batches are kept fairly small" or "the team will confirm the exact
            # size in writing" answers her question too: she does not press for a number.
            self._open_q = None
            return
        if open_q["dodged_turn"] is not None:
            if turn - open_q["dodged_turn"] >= COME_BACK_WINDOW_TURNS:
                self._open_q = None  # the window passed with no free reply
            return
        if open_q["asked_turn"] != turn - 1:
            self._open_q = None
            return
        if challenges_learner(reading, figure=self._probe_first) or not dodged_question(
            reading, (topic,)
        ):
            # A challenge ("where did you get that number?") answers her line, with its own hold.
            self._open_q = None
            return
        self._dodge_now = True
        self._open_q_dodged += 1
        if open_q["reasked"] or self._open_q_reasked >= COME_BACK_LIMIT:
            self._come_back_spent.add(topic)
            self._open_q = None
            return
        open_q["dodged_turn"] = turn

    def _come_back_note(self, reading: str, *, quiet: bool) -> bool:
        """SWEEP-7: this free reply comes back once to her dodged question; the note is added.

        Never while she is winding up or closed, on a confirmation, after a commitment, when the
        advisor handed the decision back or backed off, nor on a quiet turn (a challenge, a cut, a
        disclosure).  On a lone "okay" SWEEP-11's note keeps her last question, and that counts as
        the come-back when her last line asked it.  The note replaces ASKED_DIRECTLY_NOTE (the
        after-ask form answers his question first) and S2's not-answered note.
        """
        open_q = self._open_q
        if open_q is None or open_q["dodged_turn"] is None or open_q["reasked"]:
            return False
        if (
            quiet
            or self._closing != CLOSING_OPEN
            or self._confirming()
            or self.commitment_resolved
            or self._commitment_level is not None
            or RESPOND_BACK_OFF in self._turn_kinds
            or backs_off(reading)
            or hands_over_close(reading)
            or self._open_q_reasked >= COME_BACK_LIMIT
        ):
            return False
        if self._ack_turn():
            heard = open_q.get("heard_turn", open_q["asked_turn"])  # review S7L-R2: a yield
            if self._learner_asked_last() and self._last_heard_turn == heard:
                self._mark_come_back(open_q)
            return False
        asked = RESPOND_QUESTION in self._turn_kinds or asks_her_directly(reading)
        if ASKED_DIRECTLY_NOTE in self._notes:
            self._notes.remove(ASKED_DIRECTLY_NOTE)
        if flag_on(FLAG_COME_BACK_V2):
            template = OPEN_QUESTION_AFTER_ASK_NOTE_V2 if asked else OPEN_QUESTION_NOTE_V2
        else:
            template = OPEN_QUESTION_AFTER_ASK_NOTE if asked else OPEN_QUESTION_NOTE
        self._notes.append(template.format(label=open_q["label"]))
        self._come_back_topic = open_q["topic"]
        return True

    def _your_number_note(self, reading: str, negotiated: NegotiationTurn, *, quiet: bool) -> bool:
        """M032 SWEEP-6 (R1_PRICE_MEMORY): he asked what she could pay; the note is added.

        Only once F1-ANCHOR is delivered (before it, SWEEP-19 makes the question a moment for the
        F1 probe or anchor), on a free reply that is not quiet, a confirmation, a check-in or a
        challenge.  The met form when the best offer is already at or below what she hoped for.
        It replaces ASKED_DIRECTLY_NOTE (never both).
        """
        if (
            quiet
            or not flag_on(FLAG_PRICE_MEMORY)
            or not self.scheduler.is_delivered(F1_ANCHOR)
            or self._confirming()
            or negotiated.checkin
            or challenges_learner(reading, figure=self._probe_first)
        ):
            return False
        kind = her_number_question(reading, bare=flag_on(FLAG_STALL_MEMORY))
        if kind is None:
            return False
        best = self.negotiation.best_offer_usd
        if best is not None and best <= ANCHOR_USD:
            note = YOUR_NUMBER_MET_NOTE
        elif kind == YOUR_NUMBER_MONTHLY:
            note = YOUR_NUMBER_MONTHLY_NOTE
        else:
            note = YOUR_NUMBER_TOTAL_NOTE
        if ASKED_DIRECTLY_NOTE in self._notes:
            self._notes.remove(ASKED_DIRECTLY_NOTE)
        self._notes.append(note)
        self._your_number_notes += 1
        return True

    def _read_call_opening(self, reading: str, turn: int) -> None:
        """M032 SWEEP-9: who is calling, read on the advisor's first two turns (latched)."""
        if turn > 2 or self._caller_known or not flag_on(FLAG_CALL_OPENING):
            self._caller_intro = ""
            return
        self._caller_intro = caller_introduced(reading, names=(self.persona.first_name,))
        if self._caller_intro == CALLER_KNOWN:
            self._caller_known = True

    def _call_opening_note(self, reading: str, quiet: bool) -> str:
        """M032 SWEEP-9 (R1_CALL_OPENING): her first or second reply asks who is calling.

        A free reply only (a move always wins), never a quiet one.  Unknown caller: she answers the
        greeting and asks who is calling, once a session, unless she already asked.  A name only:
        she asks where from, once.  Otherwise, asked how she is: she says and asks back, once; a
        caller note on a turn that also asked how she is spends it (she answered it then).
        """
        if self.turn > 2 or quiet or not flag_on(FLAG_CALL_OPENING):
            return ""
        how = asks_how_she_is(reading)
        kind = ""
        if not self._caller_known and not self._asked_who:
            if self._caller_intro == "" and not self._opening_notes.get("unknown"):
                kind = "unknown"
                template, examples = CALLER_UNKNOWN_NOTE, CALLER_UNKNOWN_EXAMPLES
            elif self._caller_intro == CALLER_NAME_ONLY and not self._opening_notes.get(
                "name_only"
            ):
                kind = "name_only"
                template, examples = CALLER_NAME_ONLY_NOTE, CALLER_NAME_ONLY_EXAMPLES
        if kind:
            self._how_spent = self._how_spent or how
        elif how and not self._how_spent:
            kind = "reciprocal"
            template, examples = HOW_ARE_YOU_NOTE, HOW_ARE_YOU_EXAMPLES
            self._how_spent = True
        else:
            return ""
        example = pick_variant(examples, f"{self.seed}:opening", 0)
        if kind != "reciprocal" and ASKED_DIRECTLY_NOTE in self._notes:
            self._notes.remove(ASKED_DIRECTLY_NOTE)
        self._notes.append(template.format(example=example))
        self._opening_notes[kind] = self._opening_notes.get(kind, 0) + 1
        return kind

    def _mark_come_back(self, open_q: dict[str, Any]) -> None:
        """SWEEP-7: she came back to it; a further dodge closes it for good."""
        open_q["reasked"] = True
        open_q["dodged_turn"] = None
        self._open_q_reasked += 1
        self._come_back_spent.add(open_q["topic"])

    def _note_open_question(self, plan: TurnPlan, spoken_text: str) -> None:
        """SWEEP-7: what her heard line asked, read in ``record_spoken`` (free replies only)."""
        if not flag_on(FLAG_COME_BACK):
            return
        free = (
            plan.mode is TurnMode.LLM_REPLY
            and plan.move_id is None
            and plan.negotiation_id is None
            and plan.credit_move_id is None
            and plan.commitment_level is None
        )
        open_q = self._open_q
        if "come_back" in plan.reasons and open_q is not None:
            if open_q["topic"] in open_question_topics(spoken_text):
                self._mark_come_back(open_q)
                open_q["asked_turn"] = plan.turn
                open_q.pop("heard_turn", None)
            else:
                self._come_back_spent.add(open_q["topic"])  # the guard cut it: let it go
                self._open_q = None
            return
        if not free:
            return
        topics = [
            topic
            for topic in OPEN_QUESTION_LABELS
            if topic in open_question_topics(spoken_text) and topic not in self._come_back_spent
        ]
        if not topics:
            if open_q is not None and open_q["dodged_turn"] is None:
                self._open_q = None
            return
        topic = topics[0]
        labels = OPEN_QUESTION_LABELS[topic]
        self._open_q = {
            "topic": topic,
            "label": pick_variant(labels, f"{self.seed}:{topic}", 0),
            "asked_turn": plan.turn,
            "dodged_turn": None,
            "reasked": False,
        }

    # ------------------------------------------------- M032 S1: respond first, natural moments
    def _respond_kinds(
        self,
        text: str,
        negotiated: NegotiationTurn,
        wants: AskKind | None,
        *,
        carried: _LostHalf | None = None,
    ) -> frozenset[str]:
        """What the advisor's turn left open for her (``RESPOND_*``), or nothing.

        A turn the negotiation answers (a call or enrolment ask, a callback, an e-mail offer or a
        price on the table) leaves nothing here: the negotiation has its own lines for it.  A
        check-in is not a question put to her (it hands her the floor and asks her for one real
        question).  ``carried``: the first half of a split answer, whose reply was never heard.
        """
        if (
            wants is not None
            or negotiated.email_offer
            or negotiated.callback is not None
            or negotiated.offers
        ):
            return frozenset()
        kinds: set[str] = set() if carried is None else set(carried.kinds)
        if offers_something(text):
            kinds.add(RESPOND_OFFER)
        if backs_off(text):
            levers, coercive = urgency_levers(text, playbook=self._india_playbook)
            if not coercive and not levers & _PRESSING_LEVERS:
                kinds.add(RESPOND_BACK_OFF)
        if asks_her_directly(text) and not negotiated.checkin and not challenges_learner(text):
            # A challenge has its own hold (twice per session) and its own note.
            kinds.add(RESPOND_QUESTION)
        if self._answers_her_question(text):
            kinds.add(RESPOND_ANSWERED)
        return frozenset(kinds)

    def _answers_her_question(self, text: str) -> bool:
        """Her last line asked something of her own (not an owed move) and this turn answers it."""
        if not self._learner_asked_last() or self._last_owed_line or is_hollow_turn(text):
            return False
        if self._dodge_now:
            return False  # M032 SWEEP-7: a deferral, a vague answer or a pivot answers nothing
        if self._her_question_topics:
            # Her question had a topic: only an answer on it counts (review S1R-3: "our alumni
            # work at big tech" after "how many hours a week?" is no answer, and telling her it
            # was invites the token "That helps" the owner complained about).
            return any(curiosity_covered(topic, text) for topic in self._her_question_topics)
        return tells_something(text)

    def _respond_notes(self, kinds: frozenset[str]) -> None:
        """The reply's job on a turn that left something open for her (S1 items 2 and 6).

        M032 SWEEP-4: with R1_LEARNER_VOICE_V2 the offer and answer notes ask what it means for
        her, never "how it lands" (the cue for a graded "That sounds reasonable").
        """
        voice_v2 = flag_on(FLAG_LEARNER_VOICE_V2)
        if RESPOND_OFFER in kinds:
            self._notes.append(OFFER_MADE_NOTE_V2 if voice_v2 else OFFER_MADE_NOTE)
        if RESPOND_BACK_OFF in kinds:
            # RCA END-5: the advisor gave her time, so the proposed next step no longer stands
            # (HOLD_NOTE stops) and, if there was pressure to ease, she lets it go.  A new ask
            # later sets the hold again.
            eased_v2 = flag_on(FLAG_EASED_ACK_V2)
            if eased_v2:
                # D3-LRN-ACK1: only real pressure is eased (an ask on the table, or a pressure
                # worry of hers in the last two turns), never a delivered F4 alone; and a turn
                # that also adds urgency or asks her something gets no "you eased off" note.
                reading = str(self._turn_reading or "")
                eased = (
                    self._pending_ask is not None
                    or (
                        self._pressure_turn is not None
                        and self.turn - self._pressure_turn <= EASED_PRESSURE_TURNS
                    )
                ) and not (
                    RESPOND_QUESTION in kinds or "?" in reading
                    or _adds_pressure(reading, playbook=self._india_playbook)
                )
            else:
                eased = (
                    self._pending_ask is not None
                    or self._concerns.get(CONCERN_PRESSURE, 0) > 0
                    or self.scheduler.is_delivered(F4_PRIMARY)
                )
            self._pending_ask = None
            if eased and not self._cool:
                # Review S3R-6 (naturalness): never "acknowledge it warmly" beside COOL_NOTE's
                # "no warmth" after a resumed hang-up.
                self._notes.append(PRESSURE_EASED_NOTE_V2 if eased_v2 else PRESSURE_EASED_NOTE)
        if RESPOND_QUESTION in kinds:
            self._notes.append(ASKED_DIRECTLY_NOTE)  # a free reply's; an intent answers it first
        if RESPOND_ANSWERED in kinds:
            self._notes.append(ANSWERED_YOU_NOTE_V2 if voice_v2 else ANSWERED_YOU_NOTE)

    # ------------------------------------------------------------- M032 S2: learner voice
    def _read_offer_extras(self, text: str, seen: NegotiationTurn, turn: int) -> None:
        """What an offer carried for her reaction this turn (SWEEP-5 terms, SWEEP-13 realism).

        Only candidates are kept here; ``_plan`` adds the note to a reply that is voiced by the
        model (never a scripted line or the reaction before one) and counts it there.
        """
        self._implausible_note = ""
        self._turn_terms = ()
        found = None
        realism = flag_on(FLAG_OFFER_REALISM)
        if realism or self._probe_first or flag_on(FLAG_COUNTER_V2):
            found = implausible_offer_in(
                text,
                self.negotiation.own_amounts,
                wide=flag_on(FLAG_LOW_OFFER_READER),
                amount_only=self._latest_price_usd is not None
                or self.negotiation.best_offer_usd is not None,
            )
        # M032 SWEEP-19: the kind of the last price named (far below or free, or an ordinary one),
        # for the far-below counter and the free anchor; and a reader-confirmed figure under
        # $1,000 is a low mention the anchor reacts to (probe first).
        if found is not None:
            self._last_price_kind = found[0]
            if found[0] == IMPLAUSIBLE_FREE:
                self._free_turn = turn
            usd = found[1]
            if (
                self._probe_first
                and found[0] == IMPLAUSIBLE_LOW
                and usd is not None
                and 0 < usd < MIN_FRAMED_NET_USD
                and (turn, usd) not in self.negotiation.low_mentions
            ):
                self.negotiation.low_mentions.append((turn, usd))
        elif (
            any(offer.net_usd > IMPLAUSIBLE_NET_USD for offer in seen.offers)
            or (self._probe_first and (seen.totals or seen.named))
        ):
            # Review S2P-R1 (naturalness): a price he stated afterwards is the price now, so a
            # hypothetical "free" said earlier is no longer what she reacts to.
            self._last_price_kind = None
        if not realism:
            found = None  # the careful-buyer note itself stays SWEEP-13's
        named = [offer.net_usd for offer in seen.offers]
        if found is not None and found[0] == IMPLAUSIBLE_LOW and found[1] is not None:
            named.append(found[1])
        if named:
            self._latest_price_usd = min(named)
        if (
            found is not None
            and self._implausible_count < IMPLAUSIBLE_NOTE_LIMIT
            and self._implausible_turn != turn - 1
        ):
            kind, usd = found
            if kind == IMPLAUSIBLE_FREE:
                self._implausible_note = IMPLAUSIBLE_FREE_NOTE
            elif usd is not None:
                self._implausible_note = IMPLAUSIBLE_PRICE_NOTE.format(amount=format_usd(usd))
        elif (
            found is not None
            and found[0] == IMPLAUSIBLE_LOW
            and found[1] is not None
            and flag_on(FLAG_LOW_OFFER_READER)
        ):
            # Simulation diagnosis 2 (MF2): the careful-buyer note is spent, but she reacts to the
            # latest figure, never to one two offers old ("That's a big drop from a thousand" after
            # $500 and $200).
            self._implausible_note = LATEST_PRICE_NOTE.format(amount=format_usd(found[1]))
        self._turn_terms_monthly = False
        if flag_on(FLAG_OFFER_TERMS):
            terms = offer_terms_in(text)
            fresh = [term for term in OFFER_TERMS if term in terms and term not in self._terms_used]
            if self._implausible_note == IMPLAUSIBLE_FREE_NOTE:
                fresh = [term for term in fresh if term != TERM_FREE_EXTRA]  # its note wins
            self._turn_terms = tuple(fresh)
            # Review S2R-8: only a monthly plan gets "what it would come to each month".
            self._turn_terms_monthly = TERM_INSTALMENTS in fresh and instalments_are_monthly(text)

    def _offer_extra_notes(self) -> tuple[str, ...]:
        """This turn's careful-buyer note and offer-terms note, counted as given (``_plan``)."""
        notes: list[str] = []
        if self._implausible_note:
            notes.append(self._implausible_note)
            self._implausible_count += 1
            self._implausible_turn = self.turn
        terms = self._turn_terms
        if terms:
            clauses = {
                TERM_INSTALMENTS: (
                    (OFFER_TERMS_INSTALMENTS_V2 if self._india_playbook
                     else OFFER_TERMS_INSTALMENTS)
                    if self._turn_terms_monthly else OFFER_TERMS_IN_PARTS
                ),
                TERM_FREE_EXTRA: OFFER_TERMS_FREE_EXTRA,
            }
            notes.append(" ".join((OFFER_TERMS_HEADER, *(clauses[term] for term in terms[:2]))))
            for term in terms:
                self._terms_used.add(term)
                self._terms_counts[term] = self._terms_counts.get(term, 0) + 1
        if self._turn_time_offer and self._time_offer_notes < TIME_OFFER_NOTE_LIMIT:
            gaps = set(self._gaps(self._evidence(AskKind.ENROL)))
            ready = not gaps
            ready = ready and not self.negotiation.decider_unresolved()
            notes.append(TIME_OFFER_READY_NOTE if ready else TIME_OFFER_OPEN_NOTE)
            self._time_offer_notes += 1
        self._implausible_note = ""
        self._turn_terms = ()
        self._turn_terms_monthly = False
        self._turn_time_offer = False
        return tuple(notes)

    def _give_back_s2(self, undo: tuple[Any, ...]) -> None:
        """Review S2R-6: what a lost reply's plan used up of the S2 state, given back.

        Nobody heard that reply, so its careful-buyer and offer-terms notes were never given (the
        reply that is heard may carry them, and they are not counted twice), its note counts did
        not happen, and the coach aside it followed still wants the "carry on" note.
        """
        (
            after_coach,
            count,
            turn,
            used,
            counts,
            acks,
            no_commit,
            dodges,
            conflicts,
            rise_open,
            reflexes,
            price_first,
            time_offer_notes,
        ) = undo
        self._after_coach = self._after_coach or after_coach
        # M032 S2P (review S2P-R4/R5): the dodge the lost half counted, the conflict it raised (a
        # continuation checks it, ``reapply_conflict``) and the notes it used up are given back.
        self._price_dodges = dodges
        self.negotiation.conflicts = list(conflicts)
        self.negotiation.rise_open_turn = rise_open
        self._price_reflexes = reflexes
        self._price_first_turns = price_first
        self._time_offer_notes = time_offer_notes
        self._implausible_count = count
        self._implausible_turn = turn
        self._terms_used = set(used)
        self._terms_counts = dict(counts)
        self._ack_turn_notes = acks
        self._no_commit_notes = no_commit

    def _preempted_label(self, family: str | None) -> str:
        """Item 4: the label of what the advisor already said about ``family`` ("" for none)."""
        labels = dict(PREEMPTED_LABELS)
        if family == "F2" and "F2" not in self._preempted:
            family = PREEMPTED_F2_FORMAT if PREEMPTED_F2_FORMAT in self._preempted else None
        if family is None or family not in self._preempted:
            return ""
        return labels.get(family, "")
    def _length_note(self) -> str:
        """SWEEP-14: a free reply's length line, keyed to the advisor's turn."""
        reading = self._turn_reading
        if self._tangent_now:
            return LENGTH_ONE_OR_TWO  # R1_TANGENT: a short answer as herself
        if offers_floor(reading):
            return LENGTH_LONG
        if self._turn_backchannel:
            return LENGTH_VERY_SHORT
        if RESPOND_QUESTION in self._turn_kinds or asks_her_directly(reading):
            return LENGTH_LONG
        if RESPOND_ANSWERED in self._turn_kinds or self._answers_her_question(reading):
            return LENGTH_VERY_SHORT
        if word_count(reading) >= LONG_ADVISOR_WORDS:
            return LENGTH_LONG
        rotation = (LENGTH_ONE, LENGTH_ONE_OR_TWO, LENGTH_ONE_OR_TWO)  # one in three: one sentence
        return pick_variant(rotation, self.seed, self.turn)

    def _ack_turn(self) -> bool:
        """SWEEP-11: a lone acknowledgement that did not cut her, after a line that was no goodbye,
        with no interviewer question open."""
        return (
            flag_on(FLAG_ACK_TURN_NOTE)
            and self._turn_backchannel
            and not self._turn_cut
            and not (self._hollow_run >= 1 and self._last_reply_closer)
            and not self.end_question_open
            and not self._wrap_open
            # Review S2R-6: "Yeah." after her yes/no question answers it; asking again would
            # sound as if she had not heard him.
            and not (
                self._learner_asked_last()
                and self._asked_yes_no
                and _YES_LIKE_TURN.match(self._turn_reading) is not None
            )
        )

    def _soft_tic_words(self) -> str:
        """SWEEP-12: the soft tics (and "I'd rather") in two of her last four replies, quoted."""
        recent = self._soft_history[-SOFT_TIC_LOOKBACK:]
        words = []
        for word in (*SOFT_TICS, _RATHER):
            if word == _RATHER and self._pending_ask is not None:
                continue  # "I'd rather not book it" may be the very answer to the open ask
            if sum(1 for tics in recent if word in tics) >= SOFT_TIC_REPEATS:
                words.append(f'"{word}"')
        if not words:
            return ""
        return words[0] if len(words) == 1 else ", ".join(words[:-1]) + " and " + words[-1]

    def _moment(
        self, text: str, negotiated: NegotiationTurn, kinds: frozenset[str], r_sec: float
    ) -> Moment:
        """The natural-moment reading of this turn for the scheduler (S1 item 1, D-M032-1)."""
        thread_open = bool(kinds) or self._dig_now
        thread_closed = not thread_open and (
            answers_substantively(text)
            or (is_hollow_turn(text) and not self._learner_asked_last())
        )
        return Moment(
            slack_ok=self._s1_slack(r_sec),
            floor_offered=negotiated.checkin or offers_floor(text),
            thread_open=thread_open,
            thread_closed=thread_closed,
        )

    def _give_back_lost(self, half: _LostHalf) -> None:
        """S1 item 7: what the lost reply's plan used up and nobody heard, given back.

        The move it issued (so a move is issued once per heard reply), its turn with the model
        (the variants rotate as if it never happened), the disclosure layers it marked (the
        replan hands them to the reply that is heard) and the one-turn hold it spent on the owed
        move (to respond first, for a dig, for discovery or for a challenge): the replan reads
        both halves and may hold the move again, so the reply that is heard is the one that
        answers first.
        """
        # A lost graded commitment line (the 19:00 stall, or a close-window WEAK stall carrying a
        # family move) keeps its issue: ``_revoice_commitment`` says that very line again without
        # issuing it (review S1-R7: it was delivered with "issued": 0).
        unheard = self._unheard_commitment
        if half.issued is not None and not (
            unheard is not None and unheard.turn == half.turn and unheard.move_id == half.issued
        ):
            self.scheduler.unissue(half.issued)
        key = half.intent_key
        if key is not None and self._intent_uses.get(key, 0) > 0:
            self._intent_uses[key] -= 1
        self.tracker.gate.give_back_offers(half.turn)
        if half.hold is None:
            return
        kind, move_id, counted = half.hold
        if kind in ("respond", "push_react", "tangent"):
            self._respond_held.discard(move_id)
            counts = {
                "respond": self._respond_holds,
                "push_react": self._push_react_holds,
                "tangent": self._tangent_holds,
            }[kind]
            left = counts.get(counted, 0) - 1
            if left > 0:
                counts[counted] = left
            else:
                counts.pop(counted, None)
        elif kind == "dig":
            self._dig_deferred.discard(move_id)
            self._dig_deferred_topics.discard(counted)
        elif kind == "discovery":
            left = self._discovery_holds.get(move_id, 0) - 1
            if left > 0:
                self._discovery_holds[move_id] = left
            else:
                self._discovery_holds.pop(move_id, None)
        elif kind == "challenge" and move_id in self._challenge_deferred:
            self._challenge_deferred.remove(move_id)

    def _voiced_concerns(self, *, skip: frozenset[str] = frozenset()) -> str:
        """The themes she already voiced, as worker-authored clauses joined by "and" (item 5)."""
        labels = [
            label
            for theme, label in CONCERN_LABELS
            if theme not in skip
            and self._concerns.get(theme, 0) >= CONCERN_THRESHOLDS.get(theme, 1)
        ]
        return " and ".join(labels)

    @staticmethod
    def _wrap_engaged(negotiated: NegotiationTurn) -> bool:
        """The advisor worked the sale this turn: handled a reason, proposed a call or a price."""
        return bool(
            negotiated.reasons_handled
            or negotiated.callback is not None
            or negotiated.offer_added
            or negotiated.decider_asked
        )

    def _wrap_turn_is_pause(self, text: str) -> bool:
        """M2: a candidate turn the offer may follow: it asks, digs and pitches nothing.

        Conservative (review fix): only a turn made of acknowledgement, courtesy and
        closing words (``_WRAP_PAUSE_WORDS``) is a pause, so a question the speech-to-text
        left without its mark ("And your budget", "Any other doubts you have"), a
        statement-question, a discovery prompt or a pitch lead-in ("Let me explain how the
        program works", "Hear me out") is not; every other quiet is left to the pause
        path (``wrap_offer_at_pause``).  On top of that it is not a question or a dig (the
        aa166f09 turn 115, "what is your challenge currently?"), not unfinished, not a
        pitch (more than ``WRAP_PITCH_WORDS`` words, a sales topic such as the curriculum
        or the mentors, a price or a figure, a new offer), and not the answer to a question
        the learner just asked.  "Okay.", "Great, I'll send it over." and "Thank you
        for your time." are pauses.
        """
        words = normalize(text).split()
        if not words or not all(word in _WRAP_PAUSE_WORDS for word in words):
            return False
        if words[-1] in _WRAP_DANGLING_WORDS or _WRAP_LEAD_IN.search(normalize(text)):
            return False
        return not (
            self._learner_asked_last()
            or has_question(text)
            or asks_about_learner(text)
            or _WRAP_DISCOVERY.search(fold(text)) is not None
            or word_count(text) > WRAP_PITCH_WORDS
            or bool(answered_topics(text))
            or is_pitch_statement(text)
            or _WRAP_NEXT_STEP.search(fold(text)) is not None
            or quotes_price(text)
            or bool(advisor_amounts_in(text))
            or self._new_offer_usd is not None
        )

    def wrap_pause_due(self, r_sec: float) -> bool:
        """True when a quiet after the learner's line may carry the offer (``wrap_offer_at_pause``).

        The session then waits ``WRAP_OFFER_PAUSE_SEC`` of quiet instead of the silence window.
        """
        if self._staged_roleplay:
            return False
        return (
            self.turn > 0
            and self._wrap_trigger(r_sec) is not None
            and not self._learner_asked_last()
            and self._unheard_commitment is None
            and not self._raised_last
        )

    def wrap_offer_at_pause(self, r_sec: float) -> TurnPlan | None:
        """M2: the offer in a natural pause (``_wrap_offer_at_pause``), or None."""
        return self._with_staged_prefix(self._wrap_offer_at_pause(r_sec))

    def _wrap_offer_at_pause(self, r_sec: float) -> TurnPlan | None:
        """M2: the offer in a natural pause: ``WRAP_OFFER_PAUSE_SEC`` of quiet after her line.

        The session calls it once that quiet has passed (nothing is observed: there is no candidate
        turn).  None when no offer is due, when her last line asked the advisor something or raised
        an objection or a stall (the quiet is theirs to think in), or when a commitment line she
        must say again is pending.
        """
        if not self.wrap_pause_due(r_sec):
            return None
        trigger = self._wrap_trigger(r_sec) or ""
        return self._wrap_offer_plan(
            r_sec, trigger, None, reasons=[f"wrap_offer:{trigger}", "wrap_offer_at_pause"]
        )

    def _wrap_offer_plan(
        self, r_sec: float, trigger: str, turn_index: int | None, *, reasons: list[str]
    ) -> TurnPlan:
        """L-ASIDE-WRAP, spoken by the interviewer with R paused; the next turn answers it
        (D5-ASIDE-WRAP2: L-ASIDE-WRAP-AGAIN for a later offer, ``_next_wrap_offer_line``)."""
        line_id = self._next_wrap_offer_line()
        self._wrap_open = True
        self._wrap_offers.append(
            {
                "r_sec": round(r_sec, 1),
                "trigger": trigger,
                "after_roleplay_turn": self.turn,
                "transcript_turn": turn_index,
                "answer": None,
                "line": line_id,
            }
        )
        return self._wrap_line_plan(line_id, reasons)

    def _wrap_line_plan(self, line_id: str | None, reasons: list[str]) -> TurnPlan:
        """An interviewer aside of the offer (``line_id`` None: nothing is said, the turn waits).

        Owner 2026-11-24 (R1_SPOKEN_LINES): the text is ``active_line_id``'s, as the session's
        ``render_line`` warms and quotes it; the plan's ``line_id`` (the marker) is the caller's.
        """
        return self._plan(
            TurnMode.SAY_ONLY,
            reasons,
            scripted="" if line_id is None else self._aside_text(line_id),
            voice="interviewer",
            aside=True,
            line_id=line_id,
        )

    def _wrap_closed(self, answer: str, r_sec: float, turn_index: int | None) -> None:
        """The offer is answered without a yes: record it, and start the cool-down."""
        self._wrap_open = False
        offer = self._wrap_offers[-1]
        offer["answer"] = answer
        offer["answer_transcript_turn"] = turn_index
        self._wrap_declined_at = r_sec
        if offer["trigger"] == TRIGGER_EARLY_CLOSE:
            self._enter_closing(CLOSING_OPEN)  # M032 S3.3: they chose to carry on
            self._bye_heard = False
        elif offer["trigger"] == TRIGGER_ABUSE:
            self._cool = True  # M032 S3.4: the call goes on, and she is cool

    def _wrap_answer_plan(
        self,
        text: str,
        r_sec: float,
        turn_index: int | None,
        *,
        repair: bool,
        end_intent: str | None,
        confirmed_yes: bool,
    ) -> TurnPlan | None:
        """M2: what the candidate's answer to L-ASIDE-WRAP gets; None to plan the turn as usual.

        * A yes (words that ask to stop, a short yes that settled, a goodbye, or the end-intent
          model's "end") is the role-play exit, reason ``wrap_offer_accepted``: L-EXIT and the
          wrap-up follow, as after a confirmed stop.  The turn is said to the interviewer.
        * A short no ("No.", "Let's keep going.") gets L-ASIDE-WRAP-RESUME, and the role-play goes
          on in character with the candidate's next turn; a no that goes on to the learner ("No,
          let me tell you about the mentors.") is answered by her.
        * "Sorry?" hears the offer again; a fragment ("Hmm.") or a short yes that has not settled
          yet says nothing and leaves the question open.
        * Anything else is the candidate carrying on with the learner: no is the answer, and the
          learner answers this very turn (None).
        Neither a no nor carrying on changes a grade, a disclosure or the schedule.
        """
        offer = self._wrap_offers[-1]
        trigger = offer["trigger"]
        early = trigger == TRIGGER_EARLY_CLOSE
        declined = declines_wrap_offer(text)
        # M032 S3.3 (review S3R-2, naturalness): the early-close question is either/or ("keep going
        # with her, or ... just say so"), so a bare yes, sure or go-ahead never stops it.
        accepted = not declined and (
            accepts_wrap_offer(text)
            or (confirmed_yes and not early and is_short_wrap_yes(text))
            or end_intent == "end"
            or is_close_attempt(text, r_sec)
        )
        if accepted:
            self._wrap_open = False
            offer["answer"] = "yes"
            offer["answer_transcript_turn"] = turn_index
            self.wrap_accepted = True
            self.exit_requested = True
            reasons = ["wrap_offer_accepted"]
            if early:
                reasons.append("early_close_accepted")
                if self._early_close_bye is not None and flag_on(FLAG_FAREWELL_EXIT_V2):
                    # Review D3R-8: her bye, then the one exit and wrap-up line.
                    self.exit_farewell = True
                    self.exit_bye = self._early_close_bye
                    reasons.append("learner_bye")
            elif trigger == TRIGGER_ABUSE:
                reasons.append("abuse_hangup_accepted")
            if end_intent == "end" and not accepts_wrap_offer(text):
                reasons.append("end_intent_model")
            return self._plan(TurnMode.EXIT, reasons)
        if declined and word_count(text) <= WRAP_NO_WORDS and not has_question(text):
            self._wrap_closed("no", r_sec, turn_index)
            plan = self._wrap_line_plan(WRAP_RESUME_LINE, ["wrap_offer_declined"])
            if early:
                # M032 S3.3: the role-play resumes and the learner carries on with a real point.
                self._continuation_due = ("resume", None)
                return replace(plan, continuation=True)
            return plan
        if declined:
            # "No, I'd like to continue. What budget did you have in mind?": the no is said and the
            # rest is for the learner, who answers it (no resume line over the advisor's point).
            self._wrap_closed("no", r_sec, turn_index)
            return None
        if repair:
            return self._wrap_line_plan(self._open_wrap_line(), ["wrap_offer_repeated"])
        if early and is_bare_yes(text) and self._unclear_offer != len(self._wrap_offers):
            # Review S3R-2 (naturalness): which option the yes meant is unknown, so the choice is
            # put again once per question; after that a bare yes waits like any fragment.
            self._unclear_offer = len(self._wrap_offers)
            line_id = str(offer.get("line") or EARLY_CLOSE_LINE)
            return self._wrap_line_plan(line_id, ["wrap_offer_repeated", "early_close_unclear"])
        if word_count(text) <= END_FRAGMENT_WORDS or is_short_wrap_yes(text):
            return self._wrap_line_plan(None, ["wrap_offer_pending"])
        self._wrap_closed("carried_on", r_sec, turn_index)
        return None

    def wrap_question_lapsed(self, r_sec: float | None = None) -> None:
        """Nobody answered L-ASIDE-WRAP: the silence ladder takes over and the offer is a no."""
        if self._wrap_open:
            self._wrap_closed("no_answer", self.last_r if r_sec is None else r_sec, None)

    # ----------------------------------------------------------------- negotiation
    def _observe_negotiation(self, candidate_text: str, turn: int) -> NegotiationTurn:
        """Let the negotiation read this advisor turn (offers, callbacks, e-mail, check-ins)."""
        anchor = self.scheduler.deliveries_by_id().get(F1_ANCHOR)
        seen = self.negotiation.observe(
            turn,
            candidate_text,
            anchor_turn=None if anchor is None else anchor.turn,
            reader_v2=flag_on(FLAG_OFFER_READER_V2),
            probed=self._price_probe_answer_due(turn),
            read_totals=self._probe_first or self._price_conflict,
            email_v2=flag_on(FLAG_WEAK_EMAIL_V2),
        )
        if seen.price_answer:
            self.scheduler.note_price_answered()
        for offer in seen.offers:
            self._advisor_amounts.add(offer.net_usd)  # the learner may name a price it heard
        # ... and a low figure the anchor reacts to, however it was said ("for 3000 only").
        self._advisor_amounts.update(
            usd for said, usd in self.negotiation.low_mentions if said == turn
        )
        # A price that is not LOWER than the best on the table is no news (R1-Q iteration 3: the
        # $8,000 instalment option, offered after $7,500, was "a little better than I expected").
        self._new_offer_usd = seen.lower_offer_usd
        self._fresh_price = seen.lower_offer_usd is not None
        return seen

    def _note_situation(self, seen: NegotiationTurn) -> None:
        """Worker notes for what this advisor turn did that the learner must not misread.

        Who else decides is always the persona's decision maker (a model answered "it's just me
        deciding" and, two minutes later, "I'd want to talk to my husband first"); the $7,000 is the
        learner's own number until the advisor plainly offers it (a model said "Oh, $7,000, that's
        better than I expected" after raising it itself); and "I can check with my manager" grants
        nothing (the judge flagged the thanks that followed it).
        """
        self._turn_contentless = False
        if flag_on(FLAG_NO_ANSWER_READ):
            # D5-LRN-ASSUME1.  A lone back-channel after her question has its own note (SWEEP-11),
            # and "Yeah." after her yes/no question answers it.
            yes_answer = (
                self._learner_asked_last()
                and self._asked_yes_no
                and _YES_LIKE_TURN.match(self._turn_reading or "") is not None
            )
            self._turn_contentless = (
                not yes_answer
                and not self._ack_turn()
                and no_answer_turn(self._turn_reading, after_question=self._learner_asked_last())
            )
            if self._turn_contentless:
                self._no_answer_turns += 1
        if seen.decider_asked or (
            flag_on(FLAG_DECIDER_SPACING) and asks_decider_wide(self._turn_reading)
        ):
            self._decider_asked_now = True
            self._notes.append(DECIDER_ASKED_NOTE.format(
                answer=(self.persona.decider_answer_v3 if self._timeline_v3
                        else self.persona.decider_answer)
            ))
        best = self.negotiation.best_offer_usd
        if seen.anchor_mentioned and (best is None or best > ANCHOR_USD):
            self._notes.append(ANCHOR_NOT_OFFERED_NOTE)
        if seen.tentative:
            self._notes.append(TRY_NOT_GRANTED_NOTE)
            self._nothing_granted = True
        # Where the price stands, whenever it comes up (the live sweep: "that's the number I was
        # hoping for" at $6,000 and, one turn later, "still a stretch for me"; "that's better than
        # before" at an unchanged $7,500).  The anchor and the counter carry the price in their own
        # brief, and the wrap turn names it in the offer note, so they skip these.
        # M032 SWEEP-21 (d): while a price rise is open the price notes would contradict it.
        rise_open = self._price_conflict and self.negotiation.rise_open_turn is not None
        if best is not None and self._price_talk and not rise_open:
            if best <= ANCHOR_USD:
                # M032 SWEEP-2 (salvage): before the anchor she has asked for nothing yet.
                early = self._probe_first and not self.scheduler.is_delivered(F1_ANCHOR)
                note = PRICE_MET_NOTE_EARLY if early else PRICE_MET_NOTE
                if early and flag_on(FLAG_NO_ACCEPT_NOTES):
                    note = PRICE_MET_NOTE_EARLY_V2  # simulation diagnosis 1 (U4 (2))
                self._price_notes.append(note.format(amount=format_usd(best)))
            elif seen.lower_offer_usd is None:
                self._price_notes.append(PRICE_UNCHANGED_NOTE.format(amount=format_usd(best)))
        self._conflict_note = ""
        self._allowed_extra = frozenset()
        conflict = self._turn_conflict
        if conflict is not None:
            # SWEEP-21 (a) and (e): one check, as a question; the figures it names may be said.
            kind, usd, earlier = conflict
            if kind == CONFLICT_RISE and earlier is not None:
                self._conflict_note = PRICE_RISE_NOTE.format(
                    earlier=format_usd(earlier), amount=format_usd(usd)
                )
                self._allowed_extra = frozenset({earlier, usd})
            elif kind == CONFLICT_WEBSITE:
                self._conflict_note = PRICE_CONFLICT_WEBSITE_NOTE.format(amount=format_usd(usd))
                self._allowed_extra = frozenset({9000, usd})

    def _standing_notes(
        self,
        *,
        mode: TurnMode,
        move_id: str | None,
        price_wrap: bool,
        intent: LearnerIntent | None,
        negotiation_id: str | None = None,
        credit_move_id: str | None = None,
        reveal: bool = False,
        winding: bool = False,
    ) -> tuple[str, ...]:
        """Worker notes that hold on every reply of a situation, not only the turn that began it.

        * a proposed call that was not accepted yet stays unaccepted until the close window opens
          (the live sweep: "Since you asked, yes, let's talk tomorrow" two turns after the ask);
        * what the advisor already answered is not asked again (a free reply only);
        * a tracked phrase tic already used ("a stretch", "what would that call involve") is not
          used again;
        * where the price stands, unless the turn carries the price in its own brief.

        M032 S2 adds, each behind its flag: no grading of a turn that did not answer her worry
        (item 5); the next reply after a hinge or a verdict opener is told so (SWEEP-4); the
        not-today stall is F4-PRIMARY's (SWEEP-3); a lone "okay" gets a short reply that keeps her
        question (SWEEP-11); a soft tic leaned on lately is named (SWEEP-12).
        """
        notes: list[str] = []
        said_note = self._figures_said_note()
        if said_note:
            notes.append(said_note)
        if (
            self._pending_ask is not None
            and not (self.negotiation.resolved or self.commitment_resolved)
            and not self.scheduler.commit_permitted(self.last_r)
        ):
            # M032 S3.2: without "keep the conversation going" (R1_CLOSING_STATE).
            notes.append(HOLD_NOTE_V2 if flag_on(FLAG_CLOSING_STATE) else HOLD_NOTE)
        if mode is TurnMode.LLM_REPLY and self._answered:
            labels = dict(ANSWERED_LABELS)
            topics = "; ".join(labels[topic] for topic in self._answered if topic in labels)
            if topics:
                notes.append(ANSWERED_NOTE.format(topics=topics))
        # M032 S1 item 5.  The ledger never contradicts another note of the same reply (review
        # S1R-2): on a price-wrap turn the price notes tell her to say she needs to think, so that
        # theme is left out; and a question put to her directly may get the honest answer again.
        # SWEEP-3: an ask turn is never told to dodge the ask, so neither the not-today theme nor
        # the think-it-over theme is in its ledger note.
        voice_v2 = flag_on(FLAG_LEARNER_VOICE_V2)
        no_commit = flag_on(FLAG_NO_COMMIT_LEDGER)
        ask_turn = self._turn_ask is not None
        skip = {CONCERN_THINK_OVER} if price_wrap else set()
        if no_commit and ask_turn:
            skip |= {CONCERN_NOT_TODAY, CONCERN_THINK_OVER}
        concerns = (
            self._voiced_concerns(skip=frozenset(skip))
            if mode is TurnMode.LLM_REPLY and flag_on(FLAG_CONCERN_LEDGER)
            else ""
        )
        ack_turn = mode is TurnMode.LLM_REPLY and self._ack_turn()
        # M032 SWEEP-27: after her time cue a free reply is short and opens nothing new; the note
        # takes the place of the hollow, the acknowledgement and the ledger notes (merged, never
        # stacked) and is not given on a turn that hands over a disclosure layer.
        short = mode is TurnMode.LLM_REPLY and not reveal and self._short_on_time()
        if winding and mode is TurnMode.LLM_REPLY:
            # M032 S3.2: the advisor is closing the call: one short goodbye (it wins over the
            # time cue's note and the hollow, acknowledgement and ledger notes).
            # Review S3R-6 (naturalness): polite, never warm, while she is cool (COOL_NOTE).
            notes.append(CLOSE_NOTE_COOL if self._cool else CLOSE_NOTE)
        elif short:
            cue_v3 = flag_on(FLAG_TIME_CUE_V3)  # D4-TIMECUE1: one short sentence, nothing new
            with_concerns = (
                SHORT_ON_TIME_CONCERNS_NOTE_V3 if cue_v3 else SHORT_ON_TIME_CONCERNS_NOTE
            )
            notes.append(
                with_concerns.format(concerns=concerns)
                if concerns
                else (SHORT_ON_TIME_NOTE_V3 if cue_v3 else SHORT_ON_TIME_NOTE)
            )
            self._short_on_time_notes += 1
        elif mode is TurnMode.LLM_REPLY and self._hollow_run >= 1 and self._last_reply_closer:
            # Merged with what she already said, so the two never pull apart.
            notes.append(
                HOLLOW_CONCERNS_NOTE.format(concerns=concerns) if concerns else HOLLOW_NOTE
            )
        elif ack_turn:
            # SWEEP-11: never together with VOICED_CONCERNS_NOTE (its concerns clause is merged in).
            # Simulation diagnosis 1 (L5, R1_ECHO_GUARD): the re-ask is shorter and in other words.
            short = flag_on(FLAG_ECHO_GUARD)
            with_concerns = ACK_TURN_CONCERNS_NOTE_V2 if short else ACK_TURN_CONCERNS_NOTE
            notes.append(
                with_concerns.format(concerns=concerns)
                if concerns
                else (ACK_TURN_NOTE_V2 if short else ACK_TURN_NOTE)
            )
            self._ack_turn_notes += 1
        elif concerns and RESPOND_QUESTION in self._turn_kinds:
            # Simulation diagnosis 2 (ST1 (1), R1_STALL_MEMORY): only a question about the decision
            # lets her say a concern once more ("Would the breakdown in writing help?" got "I'm not
            # ready to commit today" again, four times in one call); any other direct question is
            # answered, and the concern is not brought up (never "do not say it in any words" beside
            # "answer plainly": review S1R-2).
            other = (
                flag_on(FLAG_STALL_MEMORY)
                and _DECISION_QUESTION.search(self._turn_reading or "") is None
            )
            note = VOICED_CONCERNS_OTHER_Q_NOTE if other else VOICED_CONCERNS_ASKED_NOTE
            recent = ""
            if (
                not other
                and flag_on(FLAG_STALL_GAP)
                and any(self._stall_said[-STALL_GAP_REPLIES:])
            ):
                # Simulation adaptability (R1_STALL_GAP): she said the stall a moment ago, so a
                # decision question gets its answer, not the stall once more.  Review
                # STALLGAP-R4: only the stall themes in this very ledger; any other worry keeps
                # the asked wording ("some proof it works" is the honest answer to "what would
                # help you decide?").
                stall_themes = {CONCERN_NOT_TODAY, CONCERN_THINK_OVER}
                others = frozenset(theme for theme, _ in CONCERN_LABELS) - stall_themes
                recent = self._voiced_concerns(skip=frozenset(skip) | others)
                if recent:
                    concerns = self._voiced_concerns(skip=frozenset(skip | stall_themes))
            if concerns:
                notes.append(note.format(concerns=concerns))
            if recent:
                notes.append(VOICED_CONCERNS_RECENT_NOTE.format(concerns=recent))
        elif concerns:
            notes.append(VOICED_CONCERNS_NOTE.format(concerns=concerns))
        if (
            mode is TurnMode.LLM_REPLY
            and self._decider_said
            and not self._decider_asked_now
        ):
            # L7: said once is said; only a question about who else decides gets it again.
            notes.append(
                DECIDER_SAID_NOTE.format(decision_maker=self.persona.decision_maker)
            )
        if self._final_price_asked(move_id):
            notes.append(FINAL_ASKED_NOTE)  # simulation diagnosis 1 (L3)
        if self._phrases.get(PHRASE_STRETCH, 0) >= 1:
            notes.append(STRETCH_USED_NOTE)
        if self._phrases.get(PHRASE_TEMPLATE_Q, 0) >= 1:
            notes.append(TEMPLATE_USED_NOTE)
        if not price_wrap and move_id not in (F1_ANCHOR, F1_COUNTER):
            notes.extend(self._price_notes)
        commit_line = intent is not None and intent.kind == KIND_COMMIT
        if voice_v2 and not commit_line:
            # Item 5 (anti-validation): her worry was not answered, so she does not call the reply
            # reasonable or good (a lone acknowledgement has its own note).
            # M032 SWEEP-7: the come-back is the one note about what went unanswered.
            unanswered = (
                self._unanswered_worry
                and not ack_turn
                and not self._come_back_topic
                and not self._tangent_now  # R1_TANGENT: small talk leaves her worry for later
            )
            if unanswered and not self._condition_met_now:
                notes.append(NOT_ANSWERED_NOTE)
            # SWEEP-4: steering only, never both, and never on a confirmation (not called then).
            if self._hinges and self._hinges[-1]:
                notes.append(HINGE_USED_NOTE)
            elif not unanswered and any(self._verdicts[-VERDICT_LOOKBACK:]):
                notes.append(VERDICT_USED_NOTE)
        # Review S2R-1 (naturalness): a question put to her directly that ``detect_ask`` misses ("So
        # what's holding you back from deciding today?") wants the honest answer, like an ask turn.
        direct = RESPOND_QUESTION in self._turn_kinds or asks_her_directly(self._turn_reading)
        if no_commit and not self.scheduler.is_delivered(F4_PRIMARY):
            # SWEEP-3: while F4-PRIMARY is owed, a free reply does not voice the not-today stall
            # (not on an ask turn, a direct question or a check-in, which want a real answer).
            # Never on a continuation of a cut owed line (review S2R-3: it may be F4-PRIMARY's
            # own), nor beside the v1 price-wrap notes that tell her to say she needs to think
            # (review S2R-7: R1_LEARNER_VOICE_V2 rolled back alone).
            if (
                mode is TurnMode.LLM_REPLY
                and not ask_turn
                and not direct
                and not self._force_curiosity
                and credit_move_id is None
                and not (price_wrap and not voice_v2)
            ):
                notes.append(NOT_TODAY_RESERVED_NOTE)
                self._no_commit_notes += 1
        if (
            no_commit
            and mode is TurnMode.INTENT
            and (
                self._concerns.get(CONCERN_NOT_TODAY, 0) >= 1
                or self._stall_themes.get(CONCERN_NOT_TODAY, 0) >= 1
            )
            and move_id != F4_PRIMARY
            and negotiation_id != N_TIMING
            and not commit_line
            and not ask_turn
            and not direct
        ):
            # SWEEP-3: once said, an owed point does not add the stall again.
            notes.append(NO_COMMIT_INTENT_NOTE)
            self._no_commit_notes += 1
        if mode is TurnMode.LLM_REPLY and flag_on(FLAG_TIC_V2):
            words = self._soft_tic_words()
            if words:
                notes.append(SOFT_TIC_NOTE.format(words=words))
        if self._cool and not commit_line:
            notes.append(COOL_NOTE)  # M032 S3.4: after a resumed hang-up she stays cool
        return tuple(notes)

    def _evidence(self, kind: AskKind) -> CommitmentEvidence:
        """The commitment evidence, with the stall reasons the advisor handled added."""
        words = self._word_counts
        thin = len(words) >= THIN_MIN_TURNS and sum(words) / len(words) < THIN_ADVISOR_MEAN_WORDS
        return replace(
            self.tracker.commitment_evidence(kind),
            reasons_handled=self.negotiation.reasons_handled_count,
            thin=thin,
            **({
                "fee_named": (self.tracker.fee_named or self._price_named()
                              or self.scheduler.price_quoted_turn is not None),
                "enrol_ceiling": (self.persona.temperament.enrol_ceiling
                                  if self.persona.temperament else Level.STRONG),
            } if self._strong_v2 else {}),
        )

    def _grade(self, evidence: CommitmentEvidence) -> Level:
        """The legacy grade of an ask, the owner's easier yes with R1_ENROL_EASIER."""
        return grade(evidence, strong_v2=self._strong_v2, easier=self._enrol_easier)

    def _gaps(self, evidence: CommitmentEvidence) -> tuple[str, ...]:
        """What the yes still lacks, by the same rule as ``_grade`` (R1_ENROL_EASIER)."""
        if self._enrol_easier:
            return strong_gaps(evidence, easier=True, strong_v2=self._strong_v2)
        return strong_gaps(evidence)

    def _record_strong_gaps(self, evidence: CommitmentEvidence, reasons: list[str]) -> None:
        if self._strong_v2:
            self._strong_gaps = self._gaps(evidence)
            reasons.append("strong_gaps:" + (",".join(self._strong_gaps) or "none"))

    def _negotiate(
        self,
        seen: NegotiationTurn,
        wants: AskKind | None,
        r_sec: float,
        reasons: list[str],
        *,
        first_probes: tuple[str, ...],
        reveal_topics: tuple[str, ...],
        monologue: float | None,
    ) -> TurnPlan | None:
        """The learner's answer to an ask, a callback, an e-mail offer or a check-in.

        None means "carry on with the normal path" (an owed move, or a free reply), possibly with
        a situation note added for the reminder.  The responses are the table of R1-Q 4.4:

        * a commitment is already on record: never repeat it, react in a free reply;
        * an ask before the close window: the owed F4 move if it can land now (or any forced
          move), else the next unused stall reason, else one question about the call;
        * an ask inside the window: the graded scripted line (STRONG, MEDIUM with the slot),
          or, when the grade is WEAK and a reason is left (at most two rounds), that reason;
          with none left, the scripted WEAK resolution line;
        * an e-mail offer: yes, and what will it include (once); a check-in: an honest reaction
          and one real question, never the stall.
        """
        negotiation = self.negotiation
        layers = {
            "first_probes": first_probes,
            "reveal_topics": reveal_topics,
            "monologue": monologue,
        }
        if wants is not None:
            self._asks.append({"turn": self.turn, "kind": wants.value})
            # A call or enrolment ask is answered with a stall reason, a question or the commitment
            # line, not with a need (R1-Q final review round 1: the H3 deep layer was told in reply
            # to "Would your husband join a short call?").  The layers are not given, so the need
            # stays released and is offered on the next turn that digs for it.
            layers["first_probes"] = ()
            layers["reveal_topics"] = ()
        if negotiation.resolved or self.commitment_resolved:
            if (
                self._commit_upgrade and wants is AskKind.ENROL
                and self._commitment_level is Level.MEDIUM
                and (self._upgrade_v2 or self._commitment_ask_kind is AskKind.CALL)
                and ((self._upgrade_v2 and len(self._upgrade_attempt_turns) < UPGRADE_MAX_TRIES
                      and self.turn >= self._commitment_turn + 2
                      and (not self._upgrade_attempt_turns
                           or self.turn > self._upgrade_attempt_turns[-1]))
                     or (not self._upgrade_v2 and not self._upgrade_tried))
                and r_sec < COMMIT_STALL_R_SEC
                and self.scheduler.commit_permitted(r_sec)
            ):
                self._upgrade_tried = True
                self._upgrade_attempt_turns.append(self.turn)
                evidence = self._evidence(AskKind.ENROL)
                level = self._grade(evidence)
                blocked = negotiation.strong_blocked(self.turn) if level is Level.STRONG else None
                # The MEDIUM line itself mentions the decision maker, after the call ask.
                if level is Level.STRONG and blocked is None and (
                    negotiation.decider_handled_turn is None
                    or negotiation.decider_handled_turn <= self._commitment_turn
                ):
                    blocked = "decider_unresolved"
                if level is Level.STRONG and blocked is None:
                    reasons.append("commitment_upgraded")
                    self._record_strong_gaps(evidence, reasons)
                    negotiation.note_response(self.turn, "commit:upgrade")
                    return self._plan(
                        TurnMode.SAY_ONLY, reasons, scripted=UPGRADE_LINE,
                        level=Level.STRONG, resolves=True,
                    )
                reasons.append("commitment_on_record")
                reasons.append(f"upgrade_declined:{blocked or 'grade_' + level.name.lower()}")
                self._record_strong_gaps(evidence, reasons)
                note = None
                temperament = self.persona.temperament
                if (self._upgrade_v2 and not evidence.pressured and not evidence.thin
                        and (self._enrol_easier or (
                            evidence.enrol_ceiling >= Level.STRONG
                            and (temperament is None
                                 or temperament.enrol_ceiling >= Level.STRONG)))):
                    clause = self._select_move_condition(
                        evidence, allow_work=False,
                        extra_gaps=frozenset({"decider"}) if blocked == "decider_unresolved"
                        else frozenset(),
                    )
                    if clause is not None:
                        text = fill_decision_maker(clause.clause, self.persona.decision_maker)
                        note = UPGRADE_CONDITION_NOTE + " " + text + "."
                        self._condition_planned.append({"id": clause.id, "turn": self.turn})
                        self._upgrade_condition_used = True
                self._notes.append(note or RESOLVED_NOTE)
                return None
            if self._callback_open() and (wants is AskKind.CALL or seen.callback is not None):
                # Owner 2026-11-24 (R1_CALLBACK_AFTER_PRESSURE): a callback ask after the WEAK line
                # to a pressured advisor gets a callback time, not a refusal; the level stays WEAK.
                return self._callback_plan(reasons)
            if wants is not None or seen.email_offer or seen.checkin:
                reasons.append("commitment_on_record")
                self._notes.append(RESOLVED_NOTE)
            return None
        if wants is not None:
            if not self.scheduler.commit_permitted(r_sec):
                self._pending_ask = wants  # open until the close window (a farewell answers it)
                owed = self.scheduler.select(r_sec)
                # M032 S2P: her price question went unanswered and F1-ANCHOR can be raised now, so
                # the ask gets its probe-first step (the price asked again, or the website's price
                # checked) instead of a money stall about a price nobody named; on the bunching grid
                # that stall's spacing pushed the F1 pair onto the forced path.
                price_unknown = (
                    self._probe_first
                    and owed is not None
                    and owed.id == F1_ANCHOR
                    and self._price_asked_turn is not None
                    and not self._price_named()
                )
                if owed is not None and (owed.forced or owed.family == "F4" or price_unknown):
                    # The owed objection lands in context (the advisor just proposed a next
                    # step), and a deadline is never starved by an advisor who asks every turn.
                    # A forced move that is not the F4 stall is a different topic from the
                    # proposal, so the learner is also told to react to the proposal.
                    reasons.append("ask_yields_to_owed_move")
                    # Simulation diagnosis 2 (MF5, R1_ASK_KIND_NOTE): the note names the ask.
                    kinded = flag_on(FLAG_ASK_KIND_NOTE)
                    enrol = wants is AskKind.ENROL
                    if owed.family != "F4":
                        self._notes.append(
                            (
                                NEXT_STEP_PROPOSED_NOTE_ENROL
                                if enrol
                                else NEXT_STEP_PROPOSED_NOTE_CALL
                            )
                            if kinded
                            else NEXT_STEP_PROPOSED_NOTE
                        )
                    elif flag_on(FLAG_NO_ACCEPT_NOTES):
                        # Simulation diagnosis 1 (L7): the F4 point answers the turn, and the
                        # proposal is still not hers to accept before the window.
                        self._notes.append(
                            (
                                PROPOSAL_UNANSWERED_NOTE_ENROL
                                if enrol
                                else PROPOSAL_UNANSWERED_NOTE_CALL
                            )
                            if kinded
                            else PROPOSAL_UNANSWERED_NOTE
                        )
                    return None
                if self._price_first_due():
                    # M032 SWEEP-22: she asks the price before she worries about it.  No stall:
                    # no reason voiced, no stall round, no objection for spacing; HOLD_NOTE stays.
                    reasons.append("ask_before_close_window")
                    reasons.append("price_first")
                    self._price_first_turns += 1
                    return self._spec_plan(PRICE_FIRST_SPEC, reasons, **layers)
                self._stalls += 1
                reasons.append("ask_before_close_window")
                return self._reason_plan(reasons, ask=wants, **layers)
            self._pending_ask = None
            evidence = self._evidence(wants)
            level = self._grade(evidence)
            reasons.append(f"ask_in_window:grade_{level.name.lower()}")
            self._record_strong_gaps(evidence, reasons)
            if evidence.pressured:
                reasons.append("advisor_pressured")  # an invented offer or a coercive deadline
            if evidence.thin:
                reasons.append("advisor_thin")  # answers in a handful of words, all call
            if level is Level.STRONG:
                # The learner's own words come first (R1-Q final review round 1): it said it has
                # a decision maker to consult that the advisor did not answer, it will wait, or it
                # turned a call down.  It books a call at most, and a declined call is no booking.
                blocked = negotiation.strong_blocked(self.turn)
                if blocked is not None:
                    level = Level.MEDIUM
                    reasons.append(f"strong_blocked:{blocked}")
            if level is Level.MEDIUM and negotiation.call_declined():
                # The learner turned a call or a time down in so many words ("I'd rather reach out
                # myself", "I'd rather not lock in a time yet"): it does not book one now.  In the
                # live sweep it booked the call anyway in nine of twenty calls, two minutes after
                # the refusal, and the pushy and terse advisors earned a MEDIUM they had not.
                level = Level.WEAK
                reasons.append("call_declined")
            if level > Level.WEAK:
                return self._commit_plan(level, reasons, ask=wants)
            if negotiation.can_stall(self._stall_skip()):
                negotiation.stall_rounds += 1
                planned = self._reason_plan(reasons, ask=wants, **layers)
                if planned is not None:
                    if self._move_condition and not (evidence.pressured or evidence.thin):
                        planned = self._add_move_condition(planned, evidence)
                    return planned
            # A stall that answers a CALL ask does not ask for an e-mail nobody offered.
            return self._commit_plan(Level.WEAK, reasons, call=wants is AskKind.CALL, ask=wants)
        if seen.email_offer:
            if negotiation.email_answered or (
                flag_on(FLAG_WEAK_EMAIL_V2) and self._learner_asked_email
            ):
                # SWEEP-25 A3: she asked for it herself and he agreed, so a later offer is not
                # met with a second "yes, send it".
                self._notes.append(EMAIL_AGAIN_NOTE)
            else:
                owed = self.scheduler.select(r_sec)
                if owed is not None and owed.forced:
                    # A deadline is never starved by an e-mail offer: the owed move lands now and
                    # the e-mail is thanked in a few words.
                    reasons.append("email_yields_to_owed_move")
                    self._notes.append(EMAIL_OFFER_NOTE)
                else:
                    reasons.append("email_offer")
                    # The advisor already said what is in it: the learner says yes and asks nothing.
                    spec_id = N_EMAIL_YES if seen.email_listed else N_EMAIL
                    return self._spec_plan(SPEC_BY_ID[spec_id], reasons, **layers)
        if seen.checkin:
            reasons.append("checkin")
            self._force_curiosity = True
        return None

    def _add_move_condition(self, plan: TurnPlan, evidence: CommitmentEvidence) -> TurnPlan:
        """M033 A10 (R1_MOVE_CONDITION): add at most two different clauses per call.

        Called only for an in-window WEAK stall, never a pressured or thin advisor.
        """
        if plan.intent is None or plan.intent.kind != KIND_STALL:
            return plan
        clause = self._select_move_condition(evidence)
        if clause is None:
            return plan
        dm = self.persona.decision_maker
        text = fill_decision_maker(clause.clause, dm)
        fallbacks = tuple(
            original + " " + fill_decision_maker(clause.fallbacks[i % 3], dm)
            for i, original in enumerate(plan.intent.fallbacks)
        )
        intent = replace(plan.intent, brief=plan.intent.brief +
                         " Then say, in your own words, the one thing that would move you: "
                         + text + ".", fallback=fallbacks[0], fallbacks=fallbacks)
        self._condition_planned.append({"id": clause.id, "turn": self.turn})
        return replace(plan, intent=intent,
                       reasons=(*plan.reasons, "move_condition:" + clause.id))

    def _select_move_condition(
        self, evidence: CommitmentEvidence, *, allow_work: bool = True,
        extra_gaps: frozenset[str] = frozenset(),
    ):
        if len(self._condition_planned) >= CONDITION_MAX_PER_CALL:
            return None
        temperament = self.persona.temperament
        gaps = set(self._gaps(evidence)) | extra_gaps
        if self._move_condition and gaps.intersection({"discount", "blocked"}):
            return None
        if self.negotiation.decider_unresolved():
            gaps.add("decider")
        used = {item["id"] for item in self._condition_planned}
        open_families = [
            f for f in (self.scheduler.families_planned or ("F1", "F2", "F3"))
            if f in CONDITION_FAMILY_CLAUSES
            and (self.tracker.family_quality.get(f) or 0) < 1
            and CONDITION_FAMILY_CLAUSES[f].id not in used
        ]
        family = next(iter(open_families), None)
        candidates = []
        if allow_work and temperament and temperament.enrol_ceiling < Level.STRONG:
            candidates = ["work"]
        else:
            criterion = temperament.key_criterion if temperament else ""
            priority = {"money_path": "money_path", "reassurance_and_fit": "reassurance",
                        "schedule_or_format_clarity": "families"}.get(criterion)
            if priority == "families":
                preferred = next((f for f in open_families if f in ("F2", "F3")), None)
                if preferred is not None and priority in gaps:
                    family = preferred
                    candidates.append(priority)
                elif "needs" in gaps:
                    candidates.append("needs")
            elif priority in gaps:
                candidates.append(priority)
            elif criterion in ("reassurance_and_fit", "schedule_or_format_clarity"):
                if "needs" in gaps:
                    candidates.append("needs")
            candidates.extend(k for k in ("money_path", "decider", "reassurance", "needs",
                                           "families") if k in gaps)
        for key in candidates:
            clause = (CONDITION_FAMILY_CLAUSES.get(family) if key == "families"
                      else CONDITION_CLAUSES.get(key))
            if clause is not None and clause.id not in used:
                return clause
        return None

    def _reasons_owned_by_f4(self) -> frozenset[str]:
        """Stall reasons the owed F4 moves still have to voice (timing, the decision maker).

        Voicing one of them early as well is the same stall twice in a row (R1-Q round 1), so
        the negotiation skips them until the F4 move that owns them was delivered.
        """
        owned: set[str] = set()
        if not self.scheduler.is_delivered(F4_PRIMARY):
            owned.add(REASON_TIMING)
        if not self.scheduler.is_delivered(F4_PUSH):
            owned.add(REASON_DECISION_MAKER)
        return frozenset(owned)

    def _stall_skip(self) -> frozenset[str]:
        """Stall reasons the learner does not voice now.

        The F4 pair's own reasons (see above), and the money stall once the price stopped being the
        worry: the $7,000 was met, or the learner called the cost the lesser worry ("The cost is
        still the sticking point for me" after "my worry is more about time than money").
        A time-limited deck offer also suppresses the timing reason.
        """
        skip = set(self._reasons_owned_by_f4())
        if self._india_playbook and self.tracker.last_time_offer_turn is not None:
            skip.add(REASON_TIMING)
        if (self.negotiation.money_is_settled()
                or (self.scheduler.families_planned is not None
                    and "F1" not in self.scheduler.families_planned)):
            skip.add(REASON_MONEY)
        return frozenset(skip)

    def _reason_plan(
        self, reasons: list[str], *, ask: AskKind | None = None, **layers: Any
    ) -> TurnPlan | None:
        """Voice the next unused stall reason, else the one question about the next step, else None.

        The question is worded for ``ask`` (``question_spec``: "the call" only after a call ask) and
        is used up when it is planned, so a reply that missed its markers does not bring the same
        question back on the next early ask.
        """
        reason = self.negotiation.next_reason(self._stall_skip())
        if reason is not None:
            spec = SPEC_BY_REASON[reason]
        elif not self.negotiation.question_used:
            spec = question_spec(ask, no_commit=flag_on(FLAG_NO_COMMIT_LEDGER))
            self.negotiation.question_used = True
        else:
            return None  # every reason is spent: react in a free reply (the next-step note)
        reasons.append(f"stall_reason:{spec.reason or spec.kind}")
        price_unknown = (
            self._probe_first
            and spec.id == N_MONEY
            and (self.scheduler.families_planned is None
                 or "F1" in self.scheduler.families_planned)
            and self._price_asked_turn is not None
            and not self._price_named()
            and not self.scheduler.is_delivered(F1_ANCHOR)
        )
        if spec.kind == KIND_STALL and not price_unknown:
            # M032 S2P: the money stall about a price nobody named (SWEEP-22's "still don't know
            # what it costs") leaves F1-ANCHOR's spacing alone: the anchor is its continuation, and
            # on the bunching grid the gap it added pushed the F1 pair onto the forced path.
            self.scheduler.note_objection()
        return self._spec_plan(spec, reasons, **layers)

    def _spec_plan(
        self,
        spec: NegotiationSpec,
        reasons: list[str],
        *,
        first_probes: tuple[str, ...],
        reveal_topics: tuple[str, ...],
        monologue: float | None,
    ) -> TurnPlan:
        """The plan for a negotiation spec the model voices (a reason, a question, e-mail yes).

        M032 SWEEP-3: without the "before you agree to anything" priming (R1_NO_COMMIT_LEDGER).
        """
        if flag_on(FLAG_NO_COMMIT_LEDGER):
            spec = no_commit_spec(spec)
        if self._probe_first and spec.id == N_MONEY:
            # M032 SWEEP-22 item 4: the first money stall is about the price he named, or about
            # not knowing it after her price question went unanswered.
            first = money_spec(
                price_named=self._price_named(),
                price_asked=self._price_asked_turn is not None,
                first=REASON_MONEY not in self.negotiation.voiced,
            )
            if first is not None:
                spec = first
        dm = self.persona.decision_maker
        variants = tuple(fill_decision_maker(text, dm) for text in spec.variants)
        fallbacks = self._fallback_order(spec.id, variants)
        self._intent_uses[spec.id] = self._intent_uses.get(spec.id, 0) + 1
        intent = LearnerIntent(
            kind=spec.kind,
            brief=fill_decision_maker(spec.brief, dm),
            must_say=(),
            markers=filled_markers(spec.markers, dm),
            fallback=fallbacks[0],
            fallbacks=fallbacks,
            completions=NEGOTIATION_COMPLETIONS.get(spec.id, ()),
        )
        self.negotiation.note_response(self.turn, spec.id)
        return self._plan(
            TurnMode.INTENT,
            reasons,
            intent=intent,
            negotiation_id=spec.id,
            first_probes=first_probes,
            reveal_topics=reveal_topics,
            monologue=monologue,
        )

    def _weak_kwargs(self, call: bool = False) -> dict[str, bool]:
        """Which wording of the WEAK line fits the call so far.

        The e-mail was offered or accepted: "I'll read through the email and get back to you", not a
        second request for it.  A call ask and no declined call: "call me back after I've talked to
        my husband".  Otherwise (also after a declined call) the plain "email me the details".
        M032 SWEEP-25 A3 (R1_WEAK_EMAIL_V2): her own request for the e-mail that the advisor agreed
        to counts as e-mailed too.
        """
        negotiation = self.negotiation
        emailed = bool(negotiation.email_offers) or negotiation.email_answered
        if flag_on(FLAG_WEAK_EMAIL_V2) and self._learner_asked_email:
            emailed = True
        if flag_on(FLAG_STALL_MEMORY) and self._advisor_promised_email:
            emailed = True  # ST1 (2): he promised it in writing, so she does not ask for it
        return {"emailed": emailed, "call": call and not negotiation.call_declined()}

    def _read_email_agreement(self, text: str, seen: NegotiationTurn, turn: int) -> None:
        """SWEEP-25 A2: the advisor's answer to her own request for the details by e-mail.

        Only the advisor turn right after her request answers it: an e-mail offer, or a short
        agreement with no decline ("Sure, I can do that.") confirms it; anything else (ignored,
        "Let's decide now") leaves the plain WEAK line.
        """
        asked, self._email_request_turn = self._email_request_turn, None
        if asked is None or turn != asked + 1 or not flag_on(FLAG_WEAK_EMAIL_V2):
            return
        if seen.email_offer or agrees_to_send(text):
            self._learner_asked_email = True

    def _weak_text(self, default: str) -> str:
        """The WEAK line of a farewell or the 19:00 stall, in the wording that fits."""
        kwargs = self._weak_kwargs()
        if not kwargs["emailed"]:
            return default
        return commitment_line(Level.WEAK, self.persona.decision_maker, **kwargs)

    def _commit_plan(
        self,
        level: Level,
        reasons: list[str],
        *,
        call: bool = False,
        ask: AskKind | None = None,
    ) -> TurnPlan | None:
        """The scripted commitment line for ``level`` (MEDIUM carries the call slot).

        ``call`` says the WEAK stall answers a call ask: its second sentence then says the learner
        will talk to its decision maker and be called back, not "e-mail me the details".  A MEDIUM
        line books the call without a slot when the advisor named none and the learner had just
        said it must talk to its decision maker first, when the slot is one the learner refused or
        the advisor named long ago, or when the ask was not for a call at all (``ask`` is the
        enrolment ask: the learner does not invent "Thursday at 7 PM" for it).
        """
        negotiation = self.negotiation
        dm = self.persona.decision_maker
        if level is Level.WEAK and negotiation.weak_line_said:
            self._notes.append(RESOLVED_NOTE)  # the WEAK line is said at most once
            return None
        if level is Level.MEDIUM:
            choice = negotiation.slot_choice(self.turn, picks_own=ask is not AskKind.ENROL)
            text = commitment_line(
                level, dm, choice.phrase, moved=choice.moved, deferred=choice.deferred
            )
        elif level is Level.WEAK:
            text = commitment_line(level, dm, **self._weak_kwargs(call))
        else:
            text = commitment_line(
                level, dm, strong_v2=self._strong_v2, plan=self.tracker.payment_plan_named
            )
        self._commitment_plan_asks[self.turn] = ask
        negotiation.note_response(self.turn, f"commit:{level.name.lower()}")
        return self._plan(
            TurnMode.SAY_ONLY,
            reasons,
            scripted=text,
            level=level,
            resolves=True,
        )

    def _callback_plan(self, reasons: list[str]) -> TurnPlan | None:
        """R1_CALLBACK_AFTER_PRESSURE: she agrees to a callback time once, then only confirms it.

        The first callback ask after the WEAK line gets the scripted agreement: the advisor's slot
        when it can be booked (``Negotiation.slot_choice``: a refused, stale or vague-and-just-
        deferred one is not, a daytime weekday one moves to 7 PM), else her own (the first of
        ``CALLBACK_OWN_SLOTS`` she did not call difficult), never the MEDIUM line's legacy
        "Thursday at 7 PM" for a call nobody timed.  It records no commitment level (``level``
        None, nothing resolved): the WEAK on record stays.  A line nobody heard is agreed again on
        the next ask.  Once it was heard, a later ask is a free reply with ``CALLBACK_DONE_NOTE``.
        """
        negotiation = self.negotiation
        dm = self.persona.decision_maker
        if self._callback_turn is not None:
            reasons.append("callback_on_record")
            self._notes.append(
                CALLBACK_DONE_NOTE.format(slot=self._callback_slot, decision_maker=dm)
            )
            return None
        logged = negotiation.chosen_slot  # the negotiation log's slot is the MEDIUM line's
        # ``picks_own=False``: with no slot the advisor named, the choice is deferred and she
        # names her own below.
        choice = negotiation.slot_choice(self.turn, picks_own=False)
        negotiation.chosen_slot = logged
        # Review 2026-11-24: ``slot_choice`` checks only the advisor's slot, so the 7 PM it moves a
        # daytime proposal to may be an evening she called difficult; she names her own instead.
        moved_refused = choice.moved and negotiation.slot_refused(parse_slot(choice.phrase))
        moved = choice.moved and not moved_refused
        if choice.deferred or moved_refused:
            slot = next(
                (own for own in CALLBACK_OWN_SLOTS
                 if not negotiation.slot_refused(parse_slot(own))),
                CALLBACK_FALLBACK_SLOT,
            )
            source = "own"
        else:
            slot = choice.phrase
            source = "moved" if moved else "advisor"
        self._callback_slot = slot
        negotiation.note_response(self.turn, "callback:agreed")
        return self._plan(
            TurnMode.SAY_ONLY,
            [*reasons, "callback_after_pressure", f"callback_slot:{source}"],
            scripted=callback_line(dm, slot, moved=moved),
        )

    def _commit_stall_plan(
        self,
        move: OwedMove,
        reasons: list[str],
        *,
        first_probes: tuple[str, ...],
        reveal_topics: tuple[str, ...],
        monologue: float | None,
    ) -> TurnPlan | None:
        """The 19:00 stall: one short reaction by the model, then the scripted WEAK line.

        The intent has no markers on purpose: the line is always appended after the reaction
        (``intent_tail``), and the model is told to say nothing about thinking it over, so the
        WEAK wording is spoken exactly once and stays maskable.
        """
        if self.negotiation.weak_line_said:
            self._notes.append(RESOLVED_NOTE)
            return None
        text = self._weak_text(move.text)
        intent = LearnerIntent(
            kind=KIND_COMMIT,
            # M032 SWEEP-25 B: no goodbye and no "I have to go" either (R1_COMMIT_REACTION_V2).
            brief=(
                COMMIT_REACTION_BRIEF_V2
                if flag_on(FLAG_COMMIT_REACTION_V2)
                else COMMIT_REACTION_BRIEF
            ),
            must_say=(),
            markers=(),
            fallback=text,
            fallbacks=(text,),
        )
        self.negotiation.note_response(self.turn, "commit:weak_at_stall")
        if self._tangent_now:
            # Review TANGENT-R3 (R1_TANGENT): her one reaction may be a word on the tangent, and
            # nothing more (never "make your point": the WEAK line follows separately).
            self._notes.append(TANGENT_REACT_NOTE)
        return self._plan(
            TurnMode.INTENT,
            reasons,
            scripted=text,
            move_id=move.id,
            level=Level.WEAK,
            resolves=True,
            intent=intent,
            first_probes=first_probes,
            reveal_topics=reveal_topics,
            monologue=monologue,
        )

    # --------------------------------------------------------- M032 S2P: probe first
    def _price_named(self) -> bool:
        """SWEEP-22 item 1: the advisor named a course price AMOUNT (an offer, a stated total, a
        price named in any other frame such as "We charge $9,000" or "It's 9k", review S2P-R2, or a
        low figure); a figure-less "it costs money" is none, and so is "if I give it to you for
        free" (review S2P-R1, naturalness: she still asks what it costs).  Read from the
        negotiation only."""
        negotiation = self.negotiation
        return (
            negotiation.best_offer_usd is not None
            or negotiation.latest_stated_usd() is not None
            or bool(negotiation.low_mentions)
            or negotiation.low_cleared_turn is not None
            or self._foreign_named()
        )

    def _foreign_named(self) -> bool:
        """D3-LRN-PRICE1 (R1_FOREIGN_PRICE): the advisor named the course price in rupees."""
        return self._foreign_price_turn is not None and flag_on(FLAG_FOREIGN_PRICE)

    def _foreign_latest(self) -> bool:
        """The rupee price is the latest price talk: no dollar price, offer or total after it."""
        if not self._foreign_named():
            return False
        negotiation = self.negotiation
        usd_turns = [turn for turn, _usd, _kind in negotiation.quotes]
        usd_turns += [offer.turn for offer in negotiation.offers]
        usd_turns += [turn for turn, _usd in negotiation.low_mentions]
        return self._foreign_price_turn > max(usd_turns, default=-1)

    def _free_fresh(self) -> bool:
        """The advisor's "free" is the latest price talk and was said this turn or the one before
        (review S2P-R1, naturalness): the anchor never reacts to a hypothetical from minutes ago,
        and a price he stated since (which resets the reading) wins."""
        return (
            self._last_price_kind == IMPLAUSIBLE_FREE
            and self._free_turn is not None
            and self.turn - self._free_turn <= FREE_FRESH_TURNS
        )

    def _time_known(self) -> bool:
        """SWEEP-23: the advisor said how long the course runs or its weekly hours, or she already
        asked the hours (an answer that only says "about two hours" counts)."""
        return (
            bool(self._advisor_months or self._advisor_hours)
            or "weekly_hours" in self._answered
            or "weekly_hours" in self._curiosity_asked
        )

    def _probe_allowed(self, move: OwedMove, r_sec: float) -> bool:
        """S2.10: the probe deadline is the family's deadline less one exchange at the lookahead
        pace, so the reaction to the answer still lands by the family's unchanged deadline.

        The probe also spends a turn the plan must have (``_probe_slack``): on the bunching grid a
        probe at 50-65 s an exchange, with no slack left, pushed the families after it onto the
        forced path.  Without the slack the move itself is due (the check form for F1: "the
        family's deadline forces it").
        """
        deadline = move.deadline_sec
        return (
            not move.forced
            and deadline is not None
            and r_sec + 2 * self.scheduler.lookahead_sec < deadline
            and self._probe_slack(r_sec)
        )

    def _probe_slack(self, r_sec: float) -> bool:
        """One more turn now still lets every owed graded move land by its family's deadline, at
        ``PROBE_TURNS_PER_MOVE`` turns each and the slowest recent pace: S2.10's "probe deadline =
        family deadline minus about one exchange", for the probe's family and the families due
        before it.

        Review S2P-R3: the R 10:00 bound the S1 waits keep (``_s1_slack``) is not applied here.
        D-M032-7 lets her state the website's price unasked only after two dodges or when the
        family's deadline forces it, and that bound switched the probe off from the first turn at
        35 s an exchange or slower (0 F1 and F2 probes in 33 grid runs, the check form asked
        unprompted in 9).  Without it the grid has no newly late or excluded run and no more forced
        moves (``rehearsal/bunching_grid.py --compare-s2p``, ``probe_table``).
        """
        pace = self.scheduler.cautious_lookahead_sec
        if self.director is not None:
            moves = self.director.schedule[self.director.index].move_deadlines
            return bool(moves) and r_sec + 3 * pace < moves[-1][1]
        owed = 0
        for deadline, move_ids in self.scheduler.pacing_map:
            left = sum(1 for move_id in move_ids if not self.scheduler.is_delivered(move_id))
            owed += left
            if left and r_sec + pace * (1 + PROBE_TURNS_PER_MOVE * owed) > deadline:
                return False
        return True

    def _probe_step(self, move: OwedMove, r_sec: float) -> ProbeSpec | None:
        """The probe S2.10 owes before ``move`` now, or None (the move itself is due).

        F1-ANCHOR: while no price was named, before the probe deadline and until two of her price
        questions went unanswered: the price question (a clarifying one after price talk without a
        figure, a second one after a dodge).  F2-PRIMARY: once, while the advisor said nothing about
        the time the course takes and she did not ask the hours.  F4-PRIMARY has no probe (its line
        no longer presumes the cohort).
        """
        if move.id == F1_ANCHOR:
            if self.director is not None and not self.director.price_allowed:
                return None
            if (
                self._price_named()
                or self._price_dodges >= MAX_PRICE_DODGES
                or not self._probe_allowed(move, r_sec)
            ):
                return None
            if self._price_talk:
                return PROBE_F1_CLARIFY
            return PROBE_F1_AGAIN if self._price_dodges else PROBE_F1
        if move.id == F2_PRIMARY:
            if self._time_known() or self._probes.get("F2") or not self._probe_allowed(move, r_sec):
                return None
            return PROBE_F2
        return None

    def _probe_plan(
        self,
        probe: ProbeSpec,
        reasons: list[str],
        *,
        first_probes: tuple[str, ...],
        reveal_topics: tuple[str, ...],
        monologue: float | None,
    ) -> TurnPlan:
        """The probe as an intent the model voices; its scripted questions are the fallback.

        No graded move is issued: the owed move stays pending (its deadline, its enabled time and
        its issued count are untouched) and reacts to the advisor's answer on a later turn.
        """
        key = f"probe:{probe.family}"
        fallbacks = self._fallback_order(key, probe.variants)
        self._intent_uses[key] = self._intent_uses.get(key, 0) + 1
        intent = LearnerIntent(
            kind=KIND_PROBE,
            brief=probe.brief,
            must_say=(),
            markers=probe.markers,
            fallback=fallbacks[0],
            fallbacks=fallbacks,
        )
        reasons.append(f"probe:{probe.family}")
        return self._plan(
            TurnMode.INTENT,
            reasons,
            intent=intent,
            probe=probe.family,
            first_probes=first_probes,
            reveal_topics=reveal_topics,
            monologue=monologue,
        )

    def _far_below(self) -> bool:
        """SWEEP-19: the best price is $3,000 or less, or the last price read was low, or free
        and still fresh (``_free_fresh``)."""
        best = self.negotiation.best_offer_usd
        return (
            (best is not None and best <= IMPLAUSIBLE_NET_USD)
            or self._last_price_kind == IMPLAUSIBLE_LOW
            or self._free_fresh()
        )

    def _figures_said_note(self) -> str:
        """MF4 (probe first, R1_PRICE_STORY): the course figures she already said herself, so she
        stays consistent ("I'd seen a figure on the site but I don't remember it" one turn after
        "I think I saw about $9,000 on the website")."""
        if not (self._probe_first and flag_on(FLAG_PRICE_STORY)):
            return ""
        if not (self._price_talk or self._figure_source_asked):
            # Review of MF4 (D-M032-7): only a turn about the price or about where her figure comes
            # from gets the figures back; a standing reminder kept them in front of her all along.
            return ""
        website = self._website_said
        # Review of MF4: a $7,000 the advisor named first is his, not something she heard.
        heard = self.scheduler.is_delivered(F1_ANCHOR) and not self._anchor_after_advisor
        if website and heard:
            said = FIGURES_SAID_BOTH
        elif website:
            said = FIGURES_SAID_WEBSITE
        elif heard:
            said = FIGURES_SAID_HEARD
        else:
            return ""
        self._figures_said_notes += 1
        return FIGURES_SAID_NOTE.format(
            said=said, source=FIGURES_SAID_SOURCE_WEBSITE if website else ""
        )

    def _anchor_situation_kwargs(self) -> dict[str, bool]:
        """MF3 (R1_PRICE_STORY): what the below-$7,000 anchor reacts to.  The advisor named the
        $7,000 himself, or she already reacted to the price in the last two turns (the careful-buyer
        note was given, or her line named the price on the table)."""
        if not flag_on(FLAG_PRICE_STORY):
            return {}
        best = self.negotiation.best_offer_usd
        reacted = (
            self._implausible_turn is not None and self.turn - self._implausible_turn <= 2
        ) or (best is not None and any(best in amounts for amounts in self._recent_amounts))
        return {
            "situational": True,
            "advisor_said_anchor": ANCHOR_USD in self._advisor_amounts,
            "reacted": reacted,
        }

    def _anchor_situation(self) -> AnchorSituation:
        """F1-ANCHOR under probe first: it reacts to the advisor's own number, read from the
        negotiation only (SWEEP-19 item 4), or checks the website's price when nobody said one.

        A price under the $7,000 not read as an offer: the unclear-low anchor; an offer: the
        above / reached / below anchors; free, said this turn or the one before and not followed by
        a stated price (review S2P-R1, naturalness): what is the catch; a stated price, in any frame
        (review S2P-R2): his number (the website's when that turn named it, review S2P-R4; with the
        one conflict check when it is $300 or more away from the website's); none: the check.
        """
        negotiation = self.negotiation
        best = negotiation.best_offer_usd
        unread = negotiation.unread_low_usd()
        if unread is not None and (best is None or best > ANCHOR_USD):
            return anchor_after_unclear_low(unread)
        if best is not None:
            return anchor_after_offer(
                best,
                probe_first=True,
                counter_v2=flag_on(FLAG_COUNTER_V2),
                **self._anchor_situation_kwargs(),
            )
        if self._free_fresh():
            return anchor_after_free()
        if self._foreign_latest():
            return anchor_after_foreign()  # D3-LRN-PRICE1: "Rupees? I'm in the US, ..."
        stated = negotiation.latest_stated_usd()
        if stated is not None:
            return anchor_after_stated(stated)
        return anchor_check()

    def _probe_first_variants(self, move: OwedMove, variants: tuple[str, ...]) -> tuple[str, ...]:
        """F2-PRIMARY's probe-first line says "a long course", which is for the forced path
        (SWEEP-17 item 7) or a length the advisor said; otherwise (review S2P-R3, naturalness: on a
        turn with no slack for the probe) her packed schedule is said without calling the course
        long."""
        if move.id == F2_PRIMARY and not move.forced and not self._advisor_months:
            return tuple(text for text in variants if " long course" not in text) or variants
        return variants

    def _plan_anchor(self, anchor_id: str) -> None:
        """Remember the F1-ANCHOR form this turn planned, noted when the line is heard."""
        stated = (
            self.negotiation.latest_stated_usd() if anchor_id == ANCHOR_STATED_CONFLICT else None
        )
        self._anchor_planned = (self.turn, anchor_id, stated)

    def _redirect_plan(
        self, move: OwedMove, prefix: str, reasons: list[str], r_sec: float
    ) -> TurnPlan:
        """SWEEP-20: the early-close redirect speaks the probe-first step that is due.

        The redirect is forced by the farewell, not by the family's deadline: that is NOT S2.10's
        "the deadline forces it" exception, so a probe that is still due (no price or time known,
        before the probe deadline) is what she says, and it delivers nothing (the move goes back to
        pending, its deadline unchanged; the farewell still used up the one redirect).  Otherwise
        the redirect speaks the move's probe-first form: the anchor that reacts to the advisor's
        number or checks the website's, F2's and F4's lines without a course fact, and with
        R1_COUNTER_V2 the counter that fits the number on the table.
        """
        probe = self._probe_step(replace(move, forced=False), r_sec)
        if probe is not None:
            self.scheduler.return_to_pending(move.id)
            self._turn_issued = None
            line_id = REDIRECT_TIME_LINE if probe.family == "F2" else REDIRECT_PRICE_LINE
            reasons.append(f"redirect_probe:{probe.family}")
            self._redirect_probes += 1
            return self._plan(
                TurnMode.SAY_ONLY,
                reasons,
                scripted=script_line(active_line_id(line_id)),
                probe=probe.family,
            )
        text = move.text
        if move.id == F1_ANCHOR:
            anchor = self._anchor_situation()
            theme = self.scheduler.theme_for(move.id)
            variants = anchor.variants
            if theme is not None:
                variants = tuple(f"{theme.variants[i % len(theme.variants)]} {variant}"
                                 for i, variant in enumerate(variants))
            text = self._fallback_order(move.id, variants)[0]
            self._intent_uses[move.id] = self._intent_uses.get(move.id, 0) + 1
            self.negotiation.note_response(self.turn, f"anchor:{anchor.id}")
            self._plan_anchor(anchor.id)
        elif move.id in (F2_PRIMARY, F4_PRIMARY) and self.scheduler.theme_for(move.id) is None:
            texts = probe_first_texts(move.id)
            if texts is not None:
                text = self._probe_first_variants(replace(move, forced=False), texts[3])[0]
        elif move.id == F1_COUNTER and flag_on(FLAG_COUNTER_V2):
            situation = self.negotiation.counter_situation(
                counter_v2=True,
                far_below=self._far_below(),
                asked_once=flag_on(FLAG_PRICE_ASKED_ONCE),
            )
            text = self._fallback_order(move.id, situation.variants)[0]
            self.negotiation.note_response(self.turn, f"counter:{situation.id}")
        return self._plan(TurnMode.SAY_ONLY, reasons, scripted=f"{prefix} {text}", move_id=move.id)

    def _guard_extras(self, must_say: tuple[str, ...]) -> tuple[frozenset[int], frozenset[float]]:
        """SWEEP-17 item 4: the amounts and course lengths this reply may say beyond the card.

        The figures the plan owes (its must-say: the check or conflict path), the figures she
        already said on such a path (they stay allowed for the session), this turn's conflict
        figures (SWEEP-21: the website's $9,000 and the earlier offer), and the course lengths the
        advisor said.
        """
        owed = " ".join(must_say)
        amounts = set(dollar_amounts(canonical_amounts(owed))) | self._figures_said
        amounts |= self._allowed_extra
        months = set(durations_said(owed)) | self._durations_said | self._advisor_months
        return frozenset(amounts), frozenset(months)

    def _price_first_due(self) -> bool:
        """SWEEP-22 item 3: an early ask that would get the money stall gets N-PRICE-FIRST while no
        price was named, she has not asked it, and F1-ANCHOR is still owed."""
        return (
            self._probe_first
            and (self.scheduler.families_planned is None
                 or "F1" in self.scheduler.families_planned)
            and not self._price_named()
            and self._price_asked_turn is None
            and not self.scheduler.is_delivered(F1_ANCHOR)
            and self.negotiation.next_reason(self._stall_skip()) == REASON_MONEY
        )

    def _challenge_note(self) -> str:
        """CHALLENGE_NOTE, or with probe first FIGURE_CHALLENGE_NOTE when her last heard line held
        a figure the advisor never said (SWEEP-17 item 6)."""
        if self._probe_first and self._last_line_unsaid_figure:
            self._figure_challenges += 1
            return self._figure_challenge_note(str(self._turn_reading or ""))
        return CHALLENGE_NOTE

    def _figure_challenge_note(self, reading: str) -> str:
        """FIGURE_CHALLENGE_NOTE, or (D3-LRN-FIG1, R1_FIGURE_NOT_MINE) FIGURE_NOT_MINE_NOTE when
        the course length he says he never gave is one she never said either."""
        if flag_on(FLAG_FIGURE_NOT_MINE):
            challenged = durations_said(reading)
            if challenged:
                hers: set[float] = set()
                for said in self._spoken.snapshot():
                    hers.update(durations_said(said))
                if not challenged & hers:
                    self._figures_not_mine += 1
                    return FIGURE_NOT_MINE_NOTE
        return FIGURE_CHALLENGE_NOTE

    def _price_reflex_note(self, reading: str) -> str:
        """SWEEP-22 item 5: the cost or her budget came up with no figure and nobody told her the
        price: after reacting she asks what the course costs (at most twice a call)."""
        if (
            self._price_reflexes >= PRICE_REFLEX_LIMIT
            or self._price_named()
            or self._price_asked_turn is not None
            or self.scheduler.is_delivered(F1_ANCHOR)
            or self.commitment_resolved
            or self.last_r >= TIME_CUE_SEC
            or not self._question_budget()
        ):
            return ""
        cue = price_cue(reading)
        if cue is None:
            return ""
        self._price_reflexes += 1
        if cue == PRICE_CUE_BUDGET:
            return PRICE_REFLEX_BUDGET_NOTE
        example = pick_variant(PRICE_REFLEX_EXAMPLES, f"{self.seed}:reflex", self._price_reflexes)
        return PRICE_REFLEX_NOTE.format(example=example)

    def _unsaid_figure_in(self, spoken: str) -> bool:
        """SWEEP-17 item 6: her line holds a figure the advisor never said (not her own $7,000,
        her budget or her salary): an amount, or a course length."""
        # The website's price she checked on an allowed path is "something I saw", not a mix-up.
        own = {ANCHOR_USD, 500, 700, *self.persona.card_amounts, *self._figures_said}
        amounts = set(dollar_amounts(canonical_amounts(spoken)))
        if any(amount not in self._advisor_amounts and amount not in own for amount in amounts):
            return True
        return course_length_unsaid(
            spoken,
            frozenset(self._advisor_months),
            persona=self.persona,
            own_course=flag_on(FLAG_OWN_COURSE),
        )

    # ------------------------------------------------------------------- intents
    def _fallback_order(
        self, key: str, variants: tuple[str, ...], openers: tuple[str, ...] = ()
    ) -> tuple[str, ...]:
        """The scripted variants in the order to try them: seeded rotation, fresh ones first.

        The start of the rotation comes from the attempt id and the move (so two sessions do
        not open with the same variant), and each time the move is handed to the model the
        rotation moves on.  A variant whose sentences the learner already said is tried last.
        ``openers`` (the early-farewell redirect) are paired with the variants one for one.
        """
        count = self._intent_uses.get(key, 0)
        seed = f"{self.seed}:{key}"
        ordered: list[str] = []
        for step in range(len(variants)):
            text = pick_variant(variants, seed, count + step)
            if openers:
                text = f"{pick_variant(openers, seed, count + step)} {text}"
            ordered.append(text)
        said = self._spoken.snapshot()
        fresh = [text for text in ordered if not _repeats(text, said)]
        return tuple(fresh + [text for text in ordered if text not in fresh])

    def _intent_plan(
        self,
        move: OwedMove,
        reasons: list[str],
        *,
        redirect: bool,
        first_probes: tuple[str, ...],
        reveal_topics: tuple[str, ...],
        monologue: float | None,
        last_point: bool = False,
    ) -> TurnPlan:
        """The plan for an owed move the model voices (the move is already issued).

        M032 SWEEP-24: ``last_point`` (after L-ASIDE-LAST-POINT) raises it with
        ``LAST_POINT_BRIEF`` in place of the redirect's and with no "Oh wait" opener.

        The price counter depends on how the advisor answered the anchor (R1-Q): push for a bit
        more after a concession short of the ask, "is there nothing at all?" after a refusal,
        "so what is the final price?" when the answer was unclear.

        M032 S2P (probe first, the session's latched R1_PROBE_FIRST): F2-PRIMARY and F4-PRIMARY
        are worded without a course fact, and F1-ANCHOR reacts to the advisor's own number or
        checks the website's price (``_anchor_situation``); R1_COUNTER_V2 (SWEEP-19) words the
        counter for the number on the table and R1_PRICE_CONFLICT (SWEEP-21) asks about a conflict.
        Markers are unchanged on every path.
        """
        theme = self.scheduler.theme_for(move.id)
        if self._probe_first and theme is None:
            texts = probe_first_texts(move.id)
            if texts is not None:
                brief, _worry, _line, variants = texts
                variants = self._probe_first_variants(move, variants)
                move = replace(move, brief=brief, must_say=(), text=variants[0], variants=variants)
        completions = (() if theme else tail_completions(move.id, self.persona.decision_maker))
        if move.id == F1_COUNTER:
            counter_v2 = flag_on(FLAG_COUNTER_V2)
            situation = self.negotiation.counter_situation(
                counter_v2=counter_v2,
                far_below=counter_v2 and self._far_below(),
                asked_once=flag_on(FLAG_PRICE_ASKED_ONCE),
            )
            conflict = self._turn_conflict
            if conflict is not None:
                situation = conflict_counter(conflict[0], conflict[1], conflict[2])
            brief = situation.brief
            if self._asks_number_now and situation.id in (SITUATION_SHORT, SITUATION_UNCLEAR):
                brief += YOUR_NUMBER_COUNTER_SUFFIX  # SWEEP-19 item 6
            best = self.negotiation.best_offer_usd
            if best is not None:
                # What is actually on the table, so the reaction names the real number (and never
                # calls the same price better than before).
                brief += f"; the advisor's best price so far is {format_usd(best)}"
            move = replace(move, brief=brief, variants=situation.variants)
            completions = COUNTER_COMPLETIONS.get(
                situation.id, COUNTER_COMPLETIONS[SITUATION_UNCLEAR]
            )
            self.negotiation.note_response(self.turn, f"counter:{situation.id}")
        elif move.id == F1_ANCHOR and self._probe_first:
            # S2.10 and SWEEP-19 item 4: the anchor reacts to the advisor's number (from the
            # negotiation only) or, nobody having said one, checks the website's price; it keeps
            # its $7,000 marker and must-say and its request on every path.
            anchor = self._anchor_situation()
            move = replace(
                move, brief=anchor.brief, must_say=anchor.must_say, variants=anchor.variants
            )
            self.negotiation.note_response(self.turn, f"anchor:{anchor.id}")
            self._plan_anchor(anchor.id)
        elif move.id == F1_ANCHOR and (
            self.negotiation.best_offer_usd is not None
            or self.negotiation.unread_low_usd() is not None
        ):
            # A price is already on the table (the advisor offered before the learner asked):
            # the anchor keeps its exact $9,000 / $7,000 but reacts to that number.  A figure under
            # the $7,000 that was not read as an offer is never answered by asking for more (owner
            # test 8f5bfefc): the learner asks what the total would be.
            best = self.negotiation.best_offer_usd
            unread = self.negotiation.unread_low_usd()
            if unread is not None and (best is None or best > ANCHOR_USD):
                anchor = anchor_after_unclear_low(unread)
            else:
                anchor = anchor_after_offer(best, **self._anchor_situation_kwargs())
            move = replace(
                move, brief=anchor.brief, must_say=anchor.must_say, variants=anchor.variants
            )
            self.negotiation.note_response(self.turn, f"anchor:{anchor.id}")
        elif move.id == F4_PUSH:
            if self._decider_said:
                # L7: she already said she would talk to her decision maker: the push refers back
                # to it ("Like I said, ...") instead of saying it again as news.
                suffix, said_variants = f4_push_said(self.persona.decision_maker)
                move = replace(move, brief=move.brief + suffix, variants=said_variants)
            if self._call_ask_now:
                # The advisor just proposed a call: "I'd need to talk to my father" must not turn
                # into "he's not really one for these things", and the call stays welcome.
                move = replace(move, brief=move.brief + F4_PUSH_CALL_SUFFIX)
        elif move.id == TIME_CUE:
            # Three wordings of the cue, one per attempt ("before my own next call": 8 of 20).
            # M032 SWEEP-27: the first is neutral for a learner at home (R1_TIME_CUE_V2).
            first = TIME_CUE_BRIEF_V2 if flag_on(FLAG_TIME_CUE_V2) else move.brief
            briefs = (first, *TIME_CUE_BRIEF_ALTERNATIVES)
            move = replace(move, brief=pick_variant(briefs, self.seed, 0))
        elif (
            move.id == F4_PRIMARY
            and theme is None
            and self._timing_said_turn is not None
            and flag_on(FLAG_NO_COMMIT_LEDGER)
        ):
            # SWEEP-3: she already said she is not deciding today in a line of her own, so the owed
            # primary refers back to it; markers and must-say unchanged.
            move = replace(
                move,
                brief=move.brief + F4_PRIMARY_SAID_SUFFIX,
                variants=F4_PRIMARY_SAID_VARIANTS,
            )
        if theme is not None and move.id == F1_ANCHOR and (
            self._probe_first or self.negotiation.best_offer_usd is not None
            or self.negotiation.unread_low_usd() is not None
        ):
            move = replace(
                move, brief=move.brief + "; the reason it matters: " + theme.brief,
                variants=tuple(
                    f"{theme.variants[i % len(theme.variants)]} {variant}"
                    for i, variant in enumerate(move.variants)
                ),
            )
        worry = False
        statements: tuple[str, ...] = ()
        spec = MOVE_SPEC_BY_ID.get(move.id)
        if (spec is not None and (spec.worry or (theme and move.id != F1_ANCHOR))
                and flag_on(FLAG_LEARNER_VOICE_V2)):
            # M032 S2 items 3 and 4: the worry as an objective, raised in light of what the advisor
            # already said about its topic; statement fallbacks first, then the question ones.
            # Review S2R-5: this turn's own words count (F3-PRIMARY fires when its topic is fresh),
            # the label names what was said, and never while she must say a figure he did not.
            brief = theme.worry if theme else spec.worry
            statements = theme.variants if theme else spec.worry_variants
            if theme is None and self._probe_first and move.id == F2_PRIMARY:
                brief = F2_PRIMARY_WORRY_V2  # S2.10: no "a course this long" she was never told
            if theme is None and move.id == F3_PRIMARY and flag_on(FLAG_F3_WORDING):
                # D4-F3STOCK1: no brand names or question to copy; react to what he just said.
                brief = F3_PRIMARY_WORRY_V3
                statements = F3_PRIMARY_WORRY_VARIANTS_V3
            label = (self._preempted_label(spec.family)
                     if spec.role == "primary" and theme is None else "")
            if label and all(figure in self._advisor_figures for figure in move.must_say):
                brief += PREEMPTED_SUFFIX.format(label=label)
            move = replace(move, brief=brief)
            worry = True
        variants = move.variants or (move.text,)
        if move.id == TIME_CUE:
            # The scripted cue never puts the learner on another call when a variant without it
            # exists ("before my next call" was said by a learner who had just got home).
            neutral = tuple(
                text for text in variants if "next call" not in text and "another call" not in text
            )
            variants = neutral or variants
        fallbacks = self._fallback_order(
            move.id, variants, REDIRECT_OPENERS if redirect else ()
        )
        if statements and not redirect:
            first = self._fallback_order(move.id, statements)
            said = self._spoken.snapshot()
            ordered = (*first, *fallbacks)
            fresh = tuple(text for text in ordered if not _repeats(text, said))
            fallbacks = fresh + tuple(text for text in ordered if text not in fresh)
        self._intent_uses[move.id] = self._intent_uses.get(move.id, 0) + 1
        brief = f"{REDIRECT_BRIEF} {move.brief}" if redirect else move.brief
        if last_point:
            # D3-END1: one statement, no question (nothing is left to answer it).
            lead = LAST_POINT_BRIEF_V2 if flag_on(FLAG_LAST_POINT_V2) else LAST_POINT_BRIEF
            brief = f"{lead} {move.brief}"
        kind = KIND_REDIRECT if redirect else (KIND_CUE if move.id == TIME_CUE else KIND_OBJECTION)
        intent = LearnerIntent(
            kind=kind,
            brief=brief,
            must_say=move.must_say,
            markers=move.markers,
            fallback=fallbacks[0],
            fallbacks=fallbacks,
            forced=move.forced and not redirect,
            worry=worry and not redirect,
            completions=() if redirect or last_point else completions,
        )
        return self._plan(
            TurnMode.INTENT,
            reasons,
            move_id=move.id,
            intent=intent,
            first_probes=first_probes,
            reveal_topics=reveal_topics,
            monologue=monologue,
        )

    def intent_tail(self, plan: TurnPlan, spoken_so_far: str) -> str:
        """The scripted variant to append after an intent reply, or "" if it already delivered.

        ``spoken_so_far`` is what the guard let through of the model's reply.  If it proves
        the move (the markers hit) nothing is appended.  Otherwise the first variant that does
        not repeat something the learner already said, in this call or in this very reply,
        is returned (the repetition check; the first one if every variant repeats), so the
        owed move is never lost to the model and is never said twice word for word.  A reply
        that already asked a question gets no second negotiation question: when no variant
        proves a negotiation line without its question, nothing is appended (an owed move, the
        farewell redirect and the WEAK line are always appended).
        """
        intent = plan.intent
        if intent is not None and intent.kind in STAGED_KINDS:
            return self._staged_tail(plan, spoken_so_far)
        if intent is None or markers_match(intent.markers, spoken_so_far):
            return ""
        if intent.kind == KIND_COMMIT and fuzzy_contains(spoken_so_far, plan.scripted_text):
            return ""  # the model already said the closing line: it is never said twice
        said = self._spoken.snapshot() + tuple(
            normalize(sentence) for sentence in split_sentences(spoken_so_far)
        )
        completion_key = plan.move_id or plan.negotiation_id
        if (
            intent.completions
            and completion_key is not None
            and intent.kind in _COMPLETION_KINDS
            and flag_on(FLAG_INTENT_TAIL_V3)
        ):
            completed = self._completion_tail(completion_key, intent, spoken_so_far, said)
            if completed and flag_on(FLAG_INTENT_TAIL_V4):
                completed = _trim_tail(completed, spoken_so_far, intent.markers)
            if completed:
                self._intent_fallbacks[completion_key] = (
                    self._intent_fallbacks.get(completion_key, 0) + 1
                )
                self._tails_appended += 1
                self._completion_tails += 1
                if "?" in spoken_so_far:
                    self._tails_after_question += 1
                return completed
        candidates = intent.fallbacks or (intent.fallback,)
        if "?" in spoken_so_far:
            # The model already asked something in this reply: a second question in the scripted
            # tail is the same question twice in other words ("... what would I actually end up
            # paying? Sorry, so what's the final number you can do for me?").  A statement that
            # proves the move goes first, then the tail without its question if that still proves
            # it.
            quiet = [text for text in candidates if "?" not in text]
            stripped = [_without_questions(text) for text in candidates if "?" in text]
            stripped = [text for text in stripped if text and markers_match(intent.markers, text)]
            if (
                intent.markers
                and plan.move_id is None
                and (plan.negotiation_id is not None or plan.probe is not None)
            ):
                # M032 S2P: a probe is a question too, so it is never asked as a second one.
                # When no variant proves a negotiation line without a question, nothing is appended
                # (owner test 7f2a25e6 turn 32: "What exactly would I be getting for it? What
                # exactly would that call involve?"); the stall reason stays unused.  A graded owed
                # move, the farewell redirect and the marker-less WEAK line always keep their tail:
                # an owed move dropped here was often held until its deadline forced it, which
                # bunched primaries and pushes there and slipped a family (reviewed fix).
                proven = [text for text in quiet if markers_match(intent.markers, text)]
                proven += stripped
                if not proven:
                    return ""
                candidates = tuple(proven)
            else:
                candidates = (*quiet, *stripped, *candidates)
        chosen = next((text for text in candidates if not _repeats(text, said)), candidates[0])
        opener = _first_word(spoken_so_far)
        if self._markers_v2 and opener in _TAIL_OPENERS and _first_word(chosen) == opener:
            # Simulation diagnosis 1 (U2): "Wait, $1,000? ... Wait, that's far lower than I
            # expected." A tail never opens with the interjection her reply opened with.  Review:
            # a reply that already asked keeps to the question-free options (no second question
            # comes back through this rule); with none left the first choice stands.
            pool = (
                tuple(text for text in candidates if "?" not in text)
                if "?" in spoken_so_far
                else candidates
            )
            chosen = next(
                (
                    text
                    for text in pool
                    if _first_word(text) != opener and not _repeats(text, said)
                ),
                chosen,
            )
        if flag_on(FLAG_INTENT_TAIL_V4):
            # D3-LRN-TAIL1: the sentences of the tail that her reply already said (in other words)
            # go, as long as what is left still proves the move with her reply.
            trimmed = _trim_tail(chosen, spoken_so_far, intent.markers)
            if trimmed != chosen:
                self._tails_trimmed += 1
                chosen = trimmed
        key = plan.move_id or plan.negotiation_id or (
            f"probe:{plan.probe}" if plan.probe is not None else None
        )
        if key is not None:
            self._intent_fallbacks[key] = self._intent_fallbacks.get(key, 0) + 1
        # M032 S2 item 8 (counts only): how often a scripted tail was bolted on, and how often the
        # model's own text had already asked a question when it was.
        self._tails_appended += 1
        if "?" in spoken_so_far:
            self._tails_after_question += 1
        return chosen

    def _completion_tail(
        self, move_id: str, intent: LearnerIntent, spoken_so_far: str, said: tuple[str, ...]
    ) -> str:
        """Simulation diagnosis 2 (HF3, U1; R1_INTENT_TAIL_V3): the shortest completion that, with
        her reply, proves the move, or "".

        Only when her reply already made the move's point in its own words (``tail_theme_hit``);
        after a question the completion is a statement, never a second question.  Review of HF3: a
        question on another topic ("Can I ask how the mentoring works?") gets no completion, even
        for F1-COUNTER: "A bit lower would really help." after it is a stray remark, so the
        counter's own ask follows it (``intent_tail``).  Among the candidates one she has not said
        yet comes first, then the one sharing the fewest content words with her reply, then the
        shortest.
        """
        if not spoken_so_far.strip():
            return ""
        if not tail_theme_hit(move_id, spoken_so_far, self.persona.decision_maker):
            return ""
        asked = "?" in spoken_so_far
        pool = [
            text
            for text in intent.completions
            if markers_match(intent.markers, f"{spoken_so_far} {text}")
            and not (asked and "?" in text)
        ]
        if not pool:
            return ""
        own = _content_words(spoken_so_far)
        return min(
            pool,
            key=lambda text: (
                _repeats(text, said),
                len(_content_words(text) & own),
                len(text),
            ),
        )

    # ------------------------------------------------------------------- curiosity
    def _note_curiosity_covered(self, advisor_text: str) -> None:
        """A topic the advisor already answered is not asked about."""
        for topic, _label in CURIOSITY_TOPICS:
            if topic not in self._curiosity_asked and curiosity_covered(topic, advisor_text):
                self._curiosity_asked.add(topic)

    @property
    def _decider_said(self) -> bool:
        """L7: the learner already said she would talk to her decision maker."""
        return self._decider_said_turn is not None or self.negotiation.decider_said_turn is not None

    def _note_monthly_quote(self, advisor_text: str, turn: int) -> None:
        """L5: a monthly payment the advisor named; above the card's budget she says so."""
        figures = monthly_amounts(advisor_text)
        if not figures:
            return
        self._monthly_quote_usd = min(figures)
        self._monthly_quote_turn = turn
        if self._monthly_quote_usd > MONTHLY_BUDGET_MAX_USD:
            self._notes.append(BUDGET_OVER_NOTE.format(amount=format_usd(self._monthly_quote_usd)))

    def _curiosity_closed(self, r_sec: float) -> bool:
        """D3-LRN-CURIO1 (R1_CURIOSITY_TIMING): no curiosity topic is handed over this turn.

        The advisor asks for a commitment, a call time or a payment (``_turn_ask``), a commitment
        is on record, the call is closing, it is near the time cue, or (after 14:00) a check-in
        already got its one late topic.  M10: "shall we say I call you tomorrow around 10?" got
        "Before we get to timing, how many people are usually in a batch?".
        """
        if self._bye_heard and flag_on(FLAG_POST_BYE_QUIET):
            return True  # D5-LRN-POSTBYE1: he said goodbye; no new topic is handed over
        if not flag_on(FLAG_CURIOSITY_TIMING):
            return False
        return (
            self._turn_ask is not None
            or self._commitment_level is not None
            or self._closing != CLOSING_OPEN
            or r_sec >= TIME_CUE_SEC - CURIOSITY_CUTOFF_BEFORE_CUE_SEC
            or (r_sec >= LATE_CHECKIN_SEC and self._late_checkin_topics >= 1)
        )

    def _short_on_time(self) -> bool:
        """M032 SWEEP-27 (R1_TIME_CUE_V2): she has said her time cue, so she opens nothing new.

        Keyed on the cue's delivery, never on R: the cue may come late or not at all.
        """
        return flag_on(FLAG_TIME_CUE_V2) and self.scheduler.is_delivered(TIME_CUE)

    def _question_budget(self) -> bool:
        """The learner may ask a question now: none of its last replies held one.

        The guard drops the question of a free reply otherwise (``QUESTION_DIET_WINDOW``), so a
        curiosity topic handed over then would be wasted and marked as asked.
        """
        return not any(self._asked[-QUESTION_DIET_WINDOW:])

    def _curiosity_for_free_reply(self, *, force: bool = False, skip: bool = False) -> str:
        """One unasked question topic every ``CURIOSITY_EVERY`` free replies, else "".

        These are the neutral questions that used to be scheduled (live or recorded, what
        would I build) plus more; the model is only told what it is curious about and
        may ask in its own words, so nothing is owed and nothing is graded.  ``force`` (the
        advisor checked in) ignores the cadence, never the question budget.

        L1: handing a topic over does not use it up; her spoken question does (``record_spoken``,
        ``curiosity_asked_in``), whether the topic was handed over or she asked on her own.  The
        topic handed over least often comes next (in the attempt's seeded order), and one handed
        over ``CURIOSITY_OFFER_LIMIT`` times without being asked is not handed over again.

        M032: ``skip`` (SWEEP-12, a turn that put a new price or offer on the table) counts the free
        reply but hands nothing over.  With R1_TIC_V2 the label is a rotated noun phrase
        (``CURIOSITY_LABELS_V2``), and with R1_OFFER_REALISM "payment" waits while the latest price
        the advisor named is under $1,000 (SWEEP-13).
        """
        self._free_replies += 1
        if skip or not self._question_budget() or self._short_on_time():
            # M032 SWEEP-27: after her time cue she opens no new question, check-in or not.
            return ""
        if not force and self._free_replies - self._free_at_last_curiosity < CURIOSITY_EVERY:
            return ""
        ids = tuple(topic for topic, _label in CURIOSITY_TOPICS)
        labels = dict(CURIOSITY_TOPICS)
        order = [pick_variant(ids, self.seed, step) for step in range(len(ids))]
        cheap = (
            flag_on(FLAG_OFFER_REALISM)
            and self._latest_price_usd is not None
            and self._latest_price_usd < CHEAP_PRICE_USD
        )
        open_topics = [
            topic
            for topic in dict.fromkeys(order)
            if topic not in self._curiosity_asked
            and self._curiosity_offered.get(topic, 0) < CURIOSITY_OFFER_LIMIT
            and not (cheap and topic == "payment")
        ]
        if not open_topics:
            return ""
        topic = min(open_topics, key=lambda item: self._curiosity_offered.get(item, 0))
        offered = self._curiosity_offered.get(topic, 0)
        self._curiosity_offered[topic] = offered + 1
        self._free_at_last_curiosity = self._free_replies
        if flag_on(FLAG_TIC_V2):
            return pick_variant(CURIOSITY_LABELS_V2[topic], f"{self.seed}:{topic}", offered)
        return labels[topic]

    def _condition_ack_note(self) -> None:
        """M033 A10 (R1_MOVE_CONDITION): acknowledge each met clause at most once.

        Work has no acknowledgement: no specific later-slot reader exists for it.
        """
        if not (self._move_condition or self._upgrade_condition_used):
            return
        evidence = self._evidence(AskKind.ENROL)
        for item in self.negotiation.condition_named:
            clause_id = item["id"]
            if item["turn"] >= self.turn or clause_id in self._condition_acknowledged:
                continue
            if clause_id == "money_path":
                met = evidence.money_path
            elif clause_id == "reassurance":
                met = evidence.reassurance
            elif clause_id == "needs":
                met = self.tracker.gate.released_count >= 2
            elif clause_id.startswith("families:"):
                met = (self.tracker.family_quality.get(clause_id.split(":", 1)[1]) or 0) >= 1
            elif clause_id == "decider":
                handled = self.negotiation.decider_handled_turn
                met = handled is not None and handled > item["turn"]
            else:
                met = False
            if met:
                self._notes.append(CONDITION_MET_NOTE)
                self._condition_met_now = True
                self._condition_acknowledged.add(clause_id)
                break

    # ------------------------------------------------------------------ the plan
    def _plan(
        self,
        mode: TurnMode,
        reasons: list[str],
        *,
        scripted: str = "",
        move_id: str | None = None,
        level: Level | None = None,
        resolves: bool = False,
        first_probes: tuple[str, ...] = (),
        reveal_topics: tuple[str, ...] = (),
        monologue: float | None = None,
        voice: str = "learner",
        aside: bool = False,
        intent: LearnerIntent | None = None,
        curiosity: str = "",
        negotiation_id: str | None = None,
        line_id: str | None = None,
        credit_move_id: str | None = None,
        probe: str | None = None,
        winding: bool = False,
    ) -> TurnPlan:
        reminder: str | None = None
        kind = None if aside else self._break_kind
        price_wrap = self.scheduler.price_wrap_turn == self.scheduler.turn
        if mode in (TurnMode.INTENT, TurnMode.LLM_REPLY) and not aside:
            self._condition_ack_note()
        if mode in (TurnMode.INTENT, TurnMode.LLM_REPLY):
            # After a MEDIUM or STRONG commitment a free reply only confirms it: no new doubt,
            # no probe answered, no curiosity (in the smoke test the learner answered the
            # advisor's confirmation with "hold on, what would that call involve?").
            confirm = mode is TurnMode.LLM_REPLY and self._confirming()
            if confirm:
                first_probes = ()
                reveal_topics = ()
                curiosity = ""
            elif reveal_topics:
                # One layer of disclosure per reply, the deep need first: a reply that is handed a
                # deep need about one topic and a hint about another voices only one of them (the
                # live sweep: the hint answered and the deep need of the other topic was never
                # told).  The hint topic is probed again later or not at all; its deep need stays
                # locked.
                first_probes = tuple(topic for topic in first_probes if topic in reveal_topics)
            # One opening style per free reply, rotated (an intent opens with its own reaction).
            # M032 S2 item 2: with R1_LEARNER_VOICE_V2 an intent gets one too, from the notes that
            # fit an owed point (``INTENT_OPENER_NOTES``), never the 19:00 stall's reaction.
            voice_v2 = flag_on(FLAG_LEARNER_VOICE_V2)
            reaction_only = intent is not None and intent.kind == KIND_COMMIT
            # SWEEP-11: a lone "okay" or "hmm" (read before the standing notes count it).
            ack = mode is TurnMode.LLM_REPLY and not confirm and self._ack_turn()
            notes = tuple(
                note for note in self._notes if intent is None or note not in _FREE_REPLY_NOTES
            )
            if not confirm:
                notes += self._standing_notes(
                    mode=mode,
                    move_id=move_id,
                    price_wrap=price_wrap,
                    intent=intent,
                    negotiation_id=negotiation_id,
                    credit_move_id=credit_move_id,
                    reveal=bool(first_probes) or bool(reveal_topics),
                    winding=winding,
                )
            # D5-LRN-ASSUME1: his turn told her nothing; neither reply reacts to it as an answer.
            no_answer = self._turn_contentless and not confirm and not reaction_only
            if no_answer:
                notes += (NO_ANSWER_NOTE if intent is None else NO_ANSWER_INTENT_NOTE,)
            if mode is TurnMode.LLM_REPLY:
                style_note = pick_variant(
                    STYLE_NOTES_V2 if voice_v2 else STYLE_NOTES, self.seed, self.turn
                )
                if (
                    voice_v2
                    and style_note == STYLE_NOTES_V2[1]
                    and any(note in notes for note in _OPENER_STEERING_NOTES)
                ):
                    # Review S2R-8: "start with a word or two of acknowledgement" never sits with
                    # a note that tells her not to open with a quick reaction or a verdict.
                    style_note = pick_variant(INTENT_OPENER_NOTES, self.seed, self.turn)
            elif voice_v2 and intent is not None and not reaction_only and not no_answer:
                style_note = pick_variant(INTENT_OPENER_NOTES, self.seed, self.turn)
            else:
                style_note = ""
            # SWEEP-5 and SWEEP-13: what came with an offer, on a reply the model voices.
            if self._probe_first and move_id == F1_ANCHOR:
                # Review S2P-R6 (naturalness): the anchor's own brief reacts to the price on the
                # table ("below the $7,000 you heard ... no surprise"); SWEEP-13's careful-buyer
                # note would contradict it on the same turn (the far-below counter is wary later).
                self._implausible_note = ""
            implausible = bool(self._implausible_note) and not confirm and not reaction_only
            if not confirm and not reaction_only:
                notes += self._offer_extra_notes()
            # M032 SWEEP-21 (a): a free reply checks a price conflict once; its note replaces the
            # new-offer note of the turn (one price note per turn).
            conflict_note = (
                self._conflict_note if mode is TurnMode.LLM_REPLY and not confirm else ""
            )
            if conflict_note:
                notes += (conflict_note,)
            intent_join = ""
            if voice_v2 and intent is not None:
                if move_id in (F1_ANCHOR, F1_COUNTER):
                    intent_join = "price"
                elif negotiation_id is not None:
                    intent_join = "new_topic" if intent.kind == KIND_SIGNAL else "topic_fresh"
                elif probe is not None:
                    # M032 S2P: the probe grows out of what he said when its topic came up.
                    fresh = self.scheduler._topic_fresh(probe)
                    intent_join = "topic_fresh" if fresh else "new_topic"
                else:
                    spec = MOVE_SPEC_BY_ID.get(move_id or "")
                    family = None if spec is None else spec.family
                    fresh = self.scheduler._topic_fresh(family)
                    intent_join = "topic_fresh" if fresh else "new_topic"
            # Review S2R-2 (naturalness): a turn that hands over a disclosure layer has its own
            # length in the hint or reveal note ("one short sentence, going only this far").
            length_note = (
                self._length_note()
                if mode is TurnMode.LLM_REPLY
                and not confirm
                and "free_reply" in reasons
                and flag_on(FLAG_REPLY_LENGTH)
                and not first_probes
                and not reveal_topics
                else ""
            )
            # The layers are handed over only here, on the turn that asked about the topic.
            self.tracker.gate.mark_hint_offered(first_probes)
            self.tracker.gate.mark_deep_offered(reveal_topics)
            self._turn_layers = (self.turn, tuple(first_probes), tuple(reveal_topics))
            # M032 S1 item 2: an intent on a turn that put a question to her answers it first.
            answering = self._dig_now or (
                intent is not None
                and RESPOND_QUESTION in self._turn_kinds
                and flag_on(FLAG_RESPOND_FIRST)
            )
            # M032 SWEEP-10: after the coach aside a role reversal gets the role note, never the
            # AI or test note (an AI or test break keeps CHARACTER_BREAK_NOTE).
            role_note = ""
            after_coach_aside = (
                flag_on(FLAG_COACH_AFTER_INROLE)
                and self._coach_turn is not None
                and self.turn - self._coach_turn <= COACH_QUIET_REPLIES
            )
            if self._role_confused and kind == "coach" and not confirm and not after_coach_aside:
                role_note = ROLE_CONFUSION_NOTE.format(
                    example=pick_variant(
                        ROLE_CONFUSION_EXAMPLES, self.seed, self._role_confusion_turns
                    )
                )
                self._role_confusion_turns += 1
            reminder = turn_reminder(
                self.persona,
                r_sec=self.last_r,
                first_probe_topics=first_probes,
                unlocked_topics=reveal_topics,
                monologue_sec=monologue,
                character_break=kind is not None,
                role_confusion=role_note,
                come_back=bool(self._come_back_topic) and mode is TurnMode.LLM_REPLY,
                # Review S7L-R3: her own number is this reply's one price note; "do not push on
                # price again" would contradict "answer with your figure" on the same turn.
                price_wrap=price_wrap and "your_number" not in reasons,
                intent_brief="" if intent is None else intent.brief,
                must_say=() if intent is None else intent.must_say,
                intent_forced=False if intent is None else intent.forced,
                curiosity=curiosity,
                offer_usd=self._offer_on_table(),
                # The anchor already reacts to the price on the table: no "pleasant surprise"; and
                # a careful-buyer note (SWEEP-13) or a conflict note (SWEEP-21) replaces the
                # new-offer note on its turn.
                new_offer_usd=(
                    None
                    if move_id == F1_ANCHOR
                    or implausible
                    or conflict_note
                    or (move_id == F1_COUNTER and self._turn_conflict is not None)
                    else self._new_offer_usd
                ),
                notes=notes,
                reaction_only=reaction_only,
                style_note=style_note,
                confirm=confirm,
                answering=answering,
                intent_shape=pick_variant((0, 1), self.seed, self.turn),
                voice_v2=voice_v2,
                intent_join=intent_join,
                intent_worry=(
                    intent.brief if voice_v2 and intent is not None and intent.worry else ""
                ),
                length_note=length_note,
                # Review S2R-9: on a lone "okay" the handed-over topic IS the question to ask, so
                # never "otherwise leave it for later".
                curiosity_v2=flag_on(FLAG_TIC_V2) and not ack,
                # Review S3R-6 (naturalness): a goodbye's reminder asks for no question.
                winding=winding and mode is TurnMode.LLM_REPLY,
                no_answer=no_answer and intent is not None,
                next_step_note=self._callback_next_step_note(),
            )
            ctx = self.guard_context(
                mode="reply",
                reminder=reminder,
                quiet_empty=mode is TurnMode.INTENT,
                released=reveal_topics,
                confirm=confirm,
                free_reply=mode is TurnMode.LLM_REPLY and not confirm,
                carries_move=move_id is not None or credit_move_id is not None,
                # Review S2R-4: ACK_TURN_NOTE asks her to ask her last question again.
                reask=self._reask_questions() if ack and self._learner_asked_last() else (),
                must_say=() if intent is None else intent.must_say,
                # M032 SWEEP-25 B: the 19:00 reaction says no goodbye and asks for no e-mail.
                reaction_only=reaction_only and flag_on(FLAG_COMMIT_REACTION_V2),
                # M032 S3.2: one short goodbye passes the guard (no closer_again drop, and the
                # stall-closer quota is lifted for this one reply).
                winding=winding,
                closing_exempt=winding
                or (self._courtesy_after_signoff and flag_on(FLAG_FAREWELL_EXIT_V2)),
                # M032 SWEEP-7: her come-back question passes the diet and the near-repeat drop.
                reask_topic=self._come_back_topic if mode is TurnMode.LLM_REPLY else "",
            )
        else:
            implausible = False
            ctx = self.guard_context(mode="reply")
        return TurnPlan(
            turn=self.turn,
            mode=mode,
            reasons=tuple(reasons),
            scripted_text=scripted,
            move_id=move_id,
            commitment_level=level,
            resolves_commitment=resolves,
            reminder=reminder,
            guard_ctx=ctx,
            voice=voice,
            aside=aside,
            character_break=kind,
            intent=intent,
            negotiation_id=negotiation_id,
            line_id=line_id,
            credit_move_id=credit_move_id,
            offer_realism=self._offer_realism,
            implausible=implausible,
            probe_first=self._probe_first,
            price_check=self._price_conflict,
            probe=probe,
            timeline_v2=self._timeline_v2,
            timeline_v3=self._timeline_v3,
        )

    # ---------------------------------------------------------------------- speech
    def compose_speech(self, plan: TurnPlan, model_raw: str = "") -> Speech:
        """The text to say for a SAY_ONLY or INTENT plan, for callers that do not stream.

        An INTENT plan's ``model_raw`` is guarded like a streamed reply; when it does not
        prove the move, the scripted variant follows it (``intent_tail``).  An empty or failed
        model call therefore yields the scripted variant alone, so an owed move is never lost.
        """
        if plan.mode is TurnMode.EXIT:
            return Speech("", "", "", None, plan.voice)  # nothing is said on an exit
        if plan.mode is TurnMode.SAY_ONLY:
            return Speech(plan.scripted_text, "", plan.scripted_text, None, plan.voice)
        if plan.mode is not TurnMode.INTENT:
            raise ValueError("an LLM_REPLY plan is streamed through stream_guard")
        model_text = ""
        result: GuardResult | None = None
        if model_raw.strip():
            result = guard_text(model_raw, plan.guard_ctx)
            self.record_guard(result)
            model_text = result.text
        tail = self.intent_tail(plan, model_text)
        text = f"{model_text} {tail}".strip()
        return Speech(text, model_text, tail, result, plan.voice)

    def stream_guard(self, plan: TurnPlan) -> StreamGuard:
        """A per-reply sentence guard; pass its ``result`` to ``record_guard`` afterwards."""
        return StreamGuard(plan.guard_ctx)

    def restatement_trim_applies(self) -> bool:
        """Whether repeated plans should be filtered from a free reply."""
        return (self._restate_trim and self.commitment_resolved
                and self._plan_restatement_heard)

    def is_restatement(self, sentence: str) -> bool:
        """Whether a sentence repeats a previously stated plan."""
        return bool(_RESTATEMENT.search(sentence))

    def note_restatements_trimmed(self, count: int) -> None:
        """Record repeated plan sentences omitted from a reply."""
        self._restatements_trimmed += count

    def trim_restatement(self, text: str) -> str:
        """Remove a repeated plan from a free reply, retaining an all-plan reply."""
        if not self.restatement_trim_applies():
            return text
        sentences = split_sentences(text)
        kept = [sentence for sentence in sentences if not self.is_restatement(sentence)]
        if not kept or len(kept) == len(sentences):
            return text
        self.note_restatements_trimmed(len(sentences) - len(kept))
        return " ".join(kept)

    def sanitize_reply(self, plan: TurnPlan, raw: str) -> GuardResult:
        """Guard a whole LLM reply at once and count its hits."""
        result = guard_text(raw, plan.guard_ctx)
        self.record_guard(result)
        if plan.mode is TurnMode.LLM_REPLY:
            result = replace(result, text=self.trim_restatement(result.text))
        return result

    def record_guard(self, result: GuardResult) -> None:
        self.ledger.record(result)
        if result.fallback_used:
            self._fallbacks += 1  # the next fallback starts at the next variant
        self._soft_tic_trims += result.soft_tic_trims  # M032 SWEEP-12 (a count)
        # M032 SWEEP-25 B (a count): goodbyes taken out of the 19:00 reaction.
        self._commit_reaction_dropped += sum(
            1 for hit in result.hits if hit.rule == "reaction_leave_taking"
        )
        if self._staged_roleplay:
            # Peer review: what the staged voice and price checks blocked (never heard), by
            # rule; these are not posted as guard rows (``r1_guard.STAGED_UNHEARD_CATEGORIES``).
            from r1_guard import STAGED_UNHEARD_CATEGORIES
            for hit in result.hits:
                if hit.category in STAGED_UNHEARD_CATEGORIES:
                    key = f'{hit.category}:{hit.rule}'
                    self._staged_blocked_counts[key] = self._staged_blocked_counts.get(key, 0) + 1

    def record_spoken(
        self,
        plan: TurnPlan,
        spoken_text: str,
        *,
        r_sec: float | None = None,
        interrupted: bool = False,
        by_candidate: bool = True,
    ) -> None:
        """Record what the learner actually said, so reveals and deliveries are exact.

        ``interrupted``: the line was cut before its end; ``by_candidate`` is False when R1 cut it
        itself (a hung generation past its deadline): only a cut by the candidate is answered as one
        on the next turn, while what was not heard stays owed either way.
        """
        if self._staged_roleplay and not plan.aside:
            from r1_stages import REPEAT_WINDOW, base_line_id
            when = self.last_r if r_sec is None else r_sec
            if ('staged:' + self.director.stage_id) not in plan.reasons:
                return  # an abandoned stage's late audio cannot settle this stage
            if spoken_text.strip():
                self._staged_recent = (self._staged_recent + [normalize(spoken_text)])[
                    -(REPEAT_WINDOW - 1):]
                self._staged_recent_sentences = (self._staged_recent_sentences + [tuple(
                    normalize(sentence) for sentence in split_sentences(spoken_text))])[
                    -(REPEAT_WINDOW - 1):]
                self._staged_recent_text = (self._staged_recent_text + [spoken_text])[
                    -(REPEAT_WINDOW - 1):]
                if len(self._staged_heard_all) < 600:
                    self._staged_heard_all.update(
                        normalize(sentence) for sentence in split_sentences(spoken_text))
                opener = staged_opener(spoken_text)
                if opener:
                    self._staged_openers = (self._staged_openers + [opener])[-STAGED_OPENER_WINDOW:]
                self._staged_lines_long = (self._staged_lines_long + [spoken_text])[
                    -STAGED_OPENER_WINDOW:]
            base_id = base_line_id(plan.line_id)
            if ((base_id == 'ST-INVITE' or plan.mode is TurnMode.INTENT)
                    and self.director.stage_id == 'discovery'
                    and spoken_text.strip() and self._staged_tells_background(spoken_text)):
                # S12c: any reply of hers in discovery that told her work in substance (her
                # answer to "What do you do for work?" given with a fact) counts, not only an
                # invitation: the live calls heard her background volunteered a second time.
                # S12b review: her invitation already told him about her work in her own words,
                # so her background is spoken: it is never volunteered again as ST-DOMAIN.
                self.director.discovery_spoken.add('domain')
            clock = self._staged_turn_clock.get(plan.turn)
            if clock is not None and spoken_text.strip():
                clock[2] = self.director.stage_id  # the stage this reply's events belong to
            # S12: a retry after a cut says only what was not heard; the part heard before the
            # cut still counts toward proving the move or line.
            cut_key = plan.move_id or base_id or ''
            before = self._staged_cut_text.pop(cut_key, '')
            proof = f'{before} {spoken_text}'.strip()
            complete = (
                bool(plan.scripted_text)
                and normalize(plan.scripted_text) in normalize(proof)
            )
            # S12: a generated reply that did the turn's job counts as the authored line would.
            generated_ok = self._staged_generated_ok(plan, proof, interrupted=interrupted)
            rescue_done = cut_key.startswith('ST-RESCUE-') and all(
                normalize(sentence) in normalize(proof)
                for sentence in split_sentences(plan.scripted_text))
            if (interrupted and spoken_text.strip() and not complete and not generated_ok
                    and not rescue_done and cut_key and not cut_key.startswith('ST-HINT-')):
                self._staged_cut_text[cut_key] = proof
            if spoken_text.strip():
                voiced = self._staged_voiced_as(plan, spoken_text)
                self._staged_voicing_counts[voiced] = self._staged_voicing_counts.get(voiced, 0) + 1
                if len(self._staged_voice_log) < 160:
                    self._staged_voice_log.append([plan.turn, base_id, voiced])
            self._staged_tails.pop(plan.turn, None)
            self._staged_fact_ctx.pop(plan.turn, None)
            credited = plan.turn in self._staged_credited and not interrupted
            self._staged_credited.discard(plan.turn)
            credit_kind = self._staged_credit_kind.pop(plan.turn, None)
            if credited and credit_kind and spoken_text.strip():
                self._staged_credited_counts[credit_kind] = (
                    self._staged_credited_counts.get(credit_kind, 0) + 1)
            if plan.move_id:
                markers = (plan.intent.markers
                           if plan.mode is TurnMode.INTENT and plan.intent is not None else ())
                if markers and not credited:
                    # Peer review: a clause denying the worry or the test proves nothing; the
                    # authored line (verbatim) still does.
                    from r1_staged_content import staged_move_proven
                    if not staged_move_proven(markers, proof):
                        markers = ()
                self.scheduler.confirm_if_spoken(plan.move_id, proof, when,
                    interrupted=interrupted, source_turn=plan.turn,
                    # S12b: a credited reply proves the move as its markers would.
                    markers=_ANY_TEXT if credited else markers)
            elif plan.line_id and (complete or generated_ok):
                # The posted stage schedule never names an outcome line (it is not evidence).
                closing = plan.line_id.startswith(('ST-ENROL', 'ST-NO-ENGAGEMENT', 'ST-NO-ASK',
                                                   'ST-CALLBACK', 'ST-CONFIRM', 'ST-AFTER-OUTCOME'))
                self.director.record_spoken('ST-CLOSE' if closing else plan.line_id, when,
                                            turn=plan.turn)
            if not complete and plan.line_id and plan.line_id.startswith('ST-HINT-'):
                if self.staged_facts.record_spoken(plan.line_id, spoken_text, turn=plan.turn):
                    if plan.line_id.endswith('-3') and interrupted:
                        # Peer review 5: her strongest hint, cut after its identifying part.
                        self._staged_hint_cut.add(plan.line_id.split('-')[2])
                    self.director.record_spoken(plan.line_id, when, turn=plan.turn)
                    self._staged_learner_last = spoken_text
                    self._staged_learner_turn = plan.turn
            if complete or generated_ok or (plan.move_id and plan.move_id in self.director.delivered
                                            and self.director.delivered[plan.move_id]
                                            .get('turn') == plan.turn):
                self._staged_learner_last = spoken_text
                self._staged_learner_turn = plan.turn
                if plan.line_id:
                    self.staged_facts.record_spoken(
                        plan.line_id, spoken_text, turn=plan.turn,
                        markers=plan.intent.markers if generated_ok and plan.intent else (),
                        proven=generated_ok)
                    if plan.line_id.startswith('ST-FACT-'):
                        self._staged_hint_cut.discard(plan.line_id[len('ST-FACT-'):])
                    elif plan.line_id.startswith('ST-HINT-') and plan.line_id.endswith('-3'):
                        self._staged_hint_cut.discard(plan.line_id.split('-')[2])
                    if plan.line_id == 'ST-FACT-decision':
                        self.director.discovery_spoken.add('motivation')
                    if plan.line_id.startswith('ST-FOLLOWUP-'):
                        self._staged_followups.add(plan.line_id[len('ST-FOLLOWUP-'):])
                    if base_id == 'ST-ACK' and self.director._exit_pending == 'semantic':
                        fact = self.staged_facts.STAGE_FACT.get(self.director.stage_id)
                        if fact:
                            self.staged_facts.record_resolution(fact, plan.turn)
                if plan.move_id and plan.move_id in self.director.delivered:
                    fact = self.staged_facts.STAGE_FACT.get(self.director.stage_id)
                    if fact:
                        schedule = self.director.schedule[self.director.index]
                        primary = plan.move_id == schedule.move_deadlines[0][0]
                        self.staged_facts.cue(fact, 'surface' if primary else 'test',
                                              plan.turn, spoken_text)
            if plan.probe and (complete or generated_ok):
                self._probes[plan.probe] = self._probes.get(plan.probe, 0) + 1
                if plan.probe == 'F1':
                    self._price_dodges += 1
                    self._price_asked_turn = plan.turn
            self._staged_record_spoken(plan, proof, generated_ok=generated_ok)
            self._spoken.add(spoken_text)
            return
        if plan.aside:
            return  # the interviewer's aside is scripted and excluded from evidence
        if self._restate_trim and _RESTATEMENT.search(spoken_text):
            self._plan_restatement_heard = True
        rearm, self._floor_rearm = self._floor_rearm, None
        if "floor_yield" in plan.reasons:
            # M032 SWEEP-33: "Sure, go ahead." raises, proves and asks nothing, so it leaves her
            # memory of the last real line (its primary, its worry, its question) as it was; the
            # cut its turn consumed, and the move that cut line carried, are still the next real
            # turn's to answer.
            self._spoken.add(spoken_text)
            cut_now = interrupted and by_candidate and bool(spoken_text.strip())
            if rearm is not None:
                self._learner_cut = rearm[0] or cut_now
                self._cut_move = rearm[1]
            return
        when = self.last_r if r_sec is None else r_sec
        cap = self._commitment_cap()  # the level on record BEFORE this turn's line
        if self._callback_open() and plan.turn not in self._callback_open_turns:
            self._callback_open_turns.append(plan.turn)  # the callback raised this line's cap
        # SWEEP-1: the primaries already delivered before this line, to tell which one it delivered.
        primaries_before = {
            primary for primary in _REACT_PUSHES.values() if self.scheduler.is_delivered(primary)
        }
        f4_owed = not self.scheduler.is_delivered(F4_PRIMARY)  # SWEEP-3, before this line
        tic_v2 = flag_on(FLAG_TIC_V2)
        self._spoken.add(spoken_text)
        if spoken_text.strip():
            if plan.negotiation_id == N_SIG_DISCOUNT:
                self._discount_question_turn = plan.turn
            tics = reply_tics(spoken_text, v2=tic_v2)
            self._styles.append((reply_opener(spoken_text), tics))
            self._asked.append("?" in spoken_text)
            # Review S2R-4 and S2R-6: her questions in this line (normalised, memory only), and
            # whether the last one is a yes/no question.
            questions = [sentence for sentence in split_sentences(spoken_text) if "?" in sentence]
            self._last_questions = tuple(
                norm for norm in (normalize(question) for question in questions) if norm
            )
            self._question_history.append(self._last_questions)  # D5-LRN-ACKFALL1
            self._topic_history.append(set(topics_raised(spoken_text)))  # D5-LRN-TOPICREP1
            self._asked_yes_no = bool(questions) and _NOT_YES_NO.search(questions[-1]) is None
            if flag_on(FLAG_PRICE_ASKED_ONCE) and any(
                _FINAL_PRICE_QUESTION.search(question) for question in questions
            ):
                # Simulation diagnosis 1 (L3): her final-price question, and the offers it saw.
                self._final_asked = (self.turn, len(self.negotiation.offers))
            self._note_voice(plan, spoken_text, tics)
            if (
                plan.commitment_level is None
                and asks_for_email(spoken_text)
                and flag_on(FLAG_WEAK_EMAIL_V2)
            ):
                # SWEEP-25 A2: she asked for the details by e-mail herself (not in a scripted
                # commitment line); the advisor's next turn says whether he agreed.
                self._email_request_turn = plan.turn
            closing_on = flag_on(FLAG_CLOSING_STATE)
            read_v3 = flag_on(FLAG_FAREWELL_READ_V3)
            # M032 S3.1: her own sign-off ("I'll give it some proper thought", "let's leave it
            # there"), never on a line that carried an owed move, a negotiation line or a scripted
            # commitment (the stall wording of those is graded, not a goodbye).
            self._last_reply_signoff = (
                closing_on
                and plan.move_id is None
                and plan.negotiation_id is None
                and plan.credit_move_id is None
                and plan.commitment_level is None
                and is_sign_off(spoken_text, wide=read_v3)
            )
            self._last_reply_closer = (
                is_closer(spoken_text, wide=read_v3) or self._last_reply_signoff
            )
            # D4-EXIT1: did her line END on a farewell ("..., bye!")?  "I'll keep an eye out for the
            # invite." is a closer but no goodbye: his goodbye after it still gets her bye back.
            self._last_reply_farewell = ends_on_farewell(spoken_text, wide=read_v3)
            if (
                flag_on(FLAG_DECIDER_SPACING)
                and PHRASE_DECIDER_STALL in reply_phrases(spoken_text)
            ):
                self._decider_voiced_turn = plan.turn  # D4-DECIDER1
            if closing_on and "closing_winding" in plan.reasons:
                self._winding_replies += 1
                self._enter_closing(CLOSING_CLOSED)  # S3.2: she said her goodbye
            self._raised_last = plan.move_id is not None or (
                plan.negotiation_id is not None
                and plan.negotiation_id not in SIGNAL_IDS
            )
            # M032 S1: whether her line carried an owed move or a negotiation line (her question in
            # it is the move's, answered by its push), what her own question asked about, and the
            # themes of her line (counts).
            self._last_owed_line = (
                plan.move_id is not None
                or plan.negotiation_id is not None
                or plan.credit_move_id is not None
            )
            self._her_question_topics = curiosity_asked_in(spoken_text, wide=tic_v2)
            shared = flag_on(FLAG_NO_COMMIT_LEDGER)
            for theme in concern_themes(spoken_text, shared_think_over=shared):
                self._concerns[theme] = self._concerns.get(theme, 0) + 1
                if theme == CONCERN_PRESSURE:
                    self._pressure_turn = plan.turn  # D3-LRN-ACK1
            if self.scheduler.is_delivered(F1_ANCHOR) and self.scheduler.is_delivered(F1_COUNTER):
                if plan.move_id is None and compares_with_anchor(spoken_text):
                    self._anchor_comments += 1  # D3-LRN-MONEY1 (memory only: a count)
            if asks_whats_included(spoken_text):
                self._included_turn = plan.turn
            self._reacted_figures.update(
                amount
                for amount in dollar_amounts(canonical_amounts(spoken_text))
                if amount in self._advisor_amounts
            )
            phrases = reply_phrases(spoken_text)
            self._phrase_history.append(phrases)
            for key in phrases:
                self._phrases[key] = self._phrases.get(key, 0) + 1
        # Review of simulation diagnosis 1, L1 (b): a deep-need phrase the guard let through as
        # the advisor's own words echoed is no need told before it was asked about.
        echoed = (
            echoed_need_topics(self.persona, spoken_text, tuple(self._advisor_said_turns))
            if flag_on(FLAG_ECHO_GUARD)
            else frozenset()
        )
        self.tracker.note_learner_text(spoken_text, plan.turn, echoed=echoed)
        if spoken_text.strip():
            self._note_open_question(plan, spoken_text)  # M032 SWEEP-7
            if asked_who_is_calling(spoken_text):
                self._asked_who = True  # M032 SWEEP-9: she asked already
            self._last_heard_turn = plan.turn
        # L1: her own questions.
        self._curiosity_asked.update(curiosity_asked_in(spoken_text, wide=tic_v2))
        if self._decider_said_turn is None and self.scheduler.spoken_proves(F4_PUSH, spoken_text):
            self._decider_said_turn = plan.turn  # L7: the decision maker is named
        if (
            plan.mode is TurnMode.LLM_REPLY
            and plan.move_id is None
            and plan.negotiation_id is None
            and plan.credit_move_id is None
            and spoken_text.strip()
            and flag_on(FLAG_NATURAL_TIMING)
            and self.scheduler.spoken_proves(F4_PUSH, spoken_text)
            and self._s1_slack(when)
        ):
            # M032 S1 item 3 (RCA LR-5, fda9e9f6 #48): she volunteered the decision-maker stall in a
            # free reply.  It is an objection for spacing, so the idle fuse does not fire the next
            # primary right after it; it is NOT a voiced reason (grading reads those) and the owed
            # F4 push is not marked delivered.  Only while the plan has S1 slack (``_s1_slack``,
            # review S1-R1): at 50-65 s an exchange the spacing it adds pushed F2 past its slip
            # limit, an attempt the release before it scored.
            self.scheduler.note_objection(turn=plan.turn)
            self._volunteered_objections += 1
        if spoken_text.strip():
            amounts = frozenset(dollar_amounts(canonical_amounts(spoken_text)))
            self._recent_amounts = [*self._recent_amounts[-1:], amounts]
            self._note_not_today(plan, spoken_text, when, f4_owed=f4_owed)
            if self._probe_first:
                self._note_probe_first(plan, spoken_text)
        # Simulation diagnosis 2 (SC2, R1_DECLINE_SCOPE): her graded F4 objection or a stall reason
        # that turns a call down is the objection the advisor must handle, not a decision; a decline
        # in a free reply before the close window holds only until he answers its reason.
        negotiated_spec = SPEC_BY_ID.get(plan.negotiation_id) if plan.negotiation_id else None
        self.negotiation.note_learner_text(
            spoken_text,
            plan.turn,
            stall=plan.move_id == F4_PRIMARY or plan.negotiation_id == N_TIMING,
            objection=plan.move_id in (F4_PRIMARY, F4_PUSH)
            or (negotiated_spec is not None and negotiated_spec.kind in ("stall", "question")),
            in_window=self.scheduler.commit_permitted(when),
            scoped=flag_on(FLAG_DECLINE_SCOPE),
        )
        if self._pending_ask is not None and declines_call(spoken_text):
            # The learner turned the proposed call down in its own words ("I'd rather keep it to
            # email", "I'd rather reach out myself", "I'd rather you didn't"): a farewell inside the
            # close window must not book it after all (R1-Q iterations 2 and 3).
            self._pending_ask = None
            self._declined_calls += 1
        carried = plan.move_id if plan.move_id is not None else plan.credit_move_id
        if carried is not None:
            delivery = self.scheduler.confirm_if_spoken(
                carried, spoken_text, when, interrupted=interrupted
            )
            # The owed F4 pair voices two stall reasons; the advisor's answer to them counts
            # as handled evidence for the grade.
            if delivery is not None and delivery.move_id == F4_PRIMARY:
                self.negotiation.note_reason_voiced(REASON_TIMING, plan.turn)
            elif delivery is not None and delivery.move_id == F4_PUSH:
                self.negotiation.note_reason_voiced(REASON_DECISION_MAKER, plan.turn)
        # Voice barge-in: the next turn is the one that cut her off.  A move the played part
        # already proved is delivered above (it was heard); one it did not prove stays owed.
        self._learner_cut = interrupted and by_candidate and bool(spoken_text.strip())
        self._cut_move = (
            carried
            if self._learner_cut
            and carried is not None
            and not self.scheduler.is_delivered(carried)
            else None
        )
        if not interrupted:
            self._credit_organic_push(plan, spoken_text, when)
        if plan.negotiation_id is not None:
            self.negotiation.note_spoken(plan.negotiation_id, spoken_text, plan.turn)
        for condition in self._condition_planned:
            if condition["turn"] == plan.turn:
                self.negotiation.note_condition(condition["id"], spoken_text, plan.turn)
        scripted_commitment = plan.commitment_level is not None and bool(plan.scripted_text)
        if plan.resolves_commitment and scripted_commitment:
            if fuzzy_contains(spoken_text, plan.scripted_text):
                if self._commitment_level is None:
                    self._commitment_level = plan.commitment_level
                    self._commitment_first_level = plan.commitment_level
                    self._commitment_ask_kind = self._commitment_plan_asks.get(plan.turn)
                    self._commitment_turn = plan.turn
                elif self._commit_upgrade and "commitment_upgraded" in plan.reasons:
                    self._commitment_level = Level.STRONG
                    self._commitment_turn = plan.turn
                    self._commitment_upgraded = True
                    self.negotiation.level = Level.STRONG
                    self.negotiation.commitment_turn = plan.turn
                self.scheduler.mark_commitment_resolved()
                if plan.commitment_level is not None:
                    self.negotiation.note_commitment(plan.commitment_level, plan.turn)
                self._unheard_commitment = None
            elif interrupted and (not self.commitment_resolved or (
                self._commit_upgrade and "commitment_upgraded" in plan.reasons
            )):
                if self._commit_upgrade and "commitment_upgraded" in plan.reasons:
                    if plan.turn in self._upgrade_attempt_turns:
                        self._upgrade_attempt_turns.remove(plan.turn)
                    if not self._upgrade_v2:
                        self._upgrade_tried = False
                # Voice barge-in: the line was cut before the candidate heard it whole, so nothing
                # is on record; it is said again on the next turn (``_revoice_commitment``), and
                # that revoice counts toward the limit when some of it was heard.
                self._unheard_commitment = plan
                self._unheard_was_cut = bool(spoken_text.strip())
        if not scripted_commitment or plan.commitment_level is Level.WEAK:
            if classify_learner_commitment(spoken_text) > cap or has_concession(spoken_text):
                self._violations += 1
        if (
            "callback_after_pressure" in plan.reasons
            and self._callback_turn is None
            and spoken_text.strip()
        ):
            self._callback_turn = plan.turn  # owner 2026-11-24: the callback agreement was heard
        if spoken_text.strip():
            # SWEEP-1: a heard line; the primary it delivered, if any (lost replies never get here).
            self._heard_primary = next(
                (
                    primary
                    for primary in _REACT_PUSHES.values()
                    if primary not in primaries_before and self.scheduler.is_delivered(primary)
                ),
                None,
            )
            # M032 S2 item 5: the family whose worry this heard line raised (an owed move it
            # delivered, or a stall reason), so the next turn can tell whether it was answered.
            spec = MOVE_SPEC_BY_ID.get(plan.move_id or "")
            if spec is not None and spec.family in FAMILIES and self.scheduler.is_delivered(
                spec.id
            ):
                self._worry_family = spec.family
            else:
                self._worry_family = _STALL_FAMILY.get(plan.negotiation_id or "")
            if (
                plan.move_id == F4_PRIMARY
                and self.scheduler.is_delivered(F4_PRIMARY)
                and flag_on(FLAG_NO_COMMIT_LEDGER)
            ):
                # SWEEP-3: F4-PRIMARY's own delivery voices the not-today theme.
                self._concerns[CONCERN_NOT_TODAY] = self._concerns.get(CONCERN_NOT_TODAY, 0) + 1
            # SWEEP-13: the trust theme is on record once she VOICES it (``concern_themes`` above);
            # a careful-buyer note alone records nothing (review S2R-4: "Okay." after it put "you
            # would want proof before trusting it" in every later ledger note).
            if (
                "continuation:last_point" in plan.reasons
                and not interrupted
                and self._exit_after_last_point
                and flag_on(FLAG_LAST_POINT_V2)
            ):
                # D3-END1: the candidate asked to stop; her last point heard whole ends the
                # role-play by itself (M04: they had to ask a second time).  A cut line keeps the
                # old path: the turn that cut it ("no, carry on") decides.
                self._exit_after_last_point = False
                if self._last_point is not None:
                    self._last_point["answer"] = "auto"
                self.exit_requested = True

    def _note_voice(self, plan: TurnPlan, spoken_text: str, tics: tuple[str, ...]) -> None:
        """M032 S2: how her heard line opened (SWEEP-4), its soft tics (SWEEP-12) and its sentence
        count (SWEEP-14).  Counts and flags only; the text is not kept."""
        hinge = ack_hinge(spoken_text)
        verdict = reply_verdict(spoken_text)
        self._hinges.append(hinge)
        self._verdicts.append(verdict)
        soft = tuple(tic for tic in tics if tic in SOFT_TICS)
        if _SAYS_RATHER.search(fold(spoken_text)):
            soft += (_RATHER,)
        self._soft_history.append(soft)
        if plan.mode in (TurnMode.LLM_REPLY, TurnMode.INTENT):
            self._voice_replies += 1
            if doubt_opener(spoken_text):
                self._doubt_openers += 1
            count = min(len(split_sentences(spoken_text)), SENTENCE_BUCKETS)
            self._sentence_counts[count] = self._sentence_counts.get(count, 0) + 1

    def _note_not_today(
        self, plan: TurnPlan, spoken_text: str, when: float, *, f4_owed: bool
    ) -> None:
        """SWEEP-3: her heard line said the not-today stall (``not_deciding``).

        Counted as a theme (the ledger note), and while F4-PRIMARY is owed the first such line sets
        ``_timing_said_turn`` (F4-PRIMARY then refers back to it).  A free reply that does so counts
        as an objection for spacing, once and only with S1 slack (mirroring S1 item 3); it is never
        a voiced reason for grading and never delivers F4-PRIMARY.
        """
        said = not_deciding(spoken_text)
        self._stall_said.append(
            bool(said)
            or CONCERN_THINK_OVER
            in concern_themes(spoken_text, shared_think_over=flag_on(FLAG_NO_COMMIT_LEDGER))
        )
        if said:
            self._stall_themes[CONCERN_NOT_TODAY] = self._stall_themes.get(CONCERN_NOT_TODAY, 0) + 1
        shared = flag_on(FLAG_NO_COMMIT_LEDGER)
        if CONCERN_THINK_OVER in concern_themes(spoken_text, shared_think_over=shared):
            self._stall_themes[CONCERN_THINK_OVER] = (
                self._stall_themes.get(CONCERN_THINK_OVER, 0) + 1
            )
        if PHRASE_DECIDER_STALL in reply_phrases(spoken_text):
            self._stall_themes["decider"] = self._stall_themes.get("decider", 0) + 1
        if not said or not flag_on(FLAG_NO_COMMIT_LEDGER):
            return
        if not_deciding(spoken_text, think_over=False):
            # A think-over line is on the ledger as think_over already (``concern_themes``): the
            # ledger never says the same stall twice.
            self._concerns[CONCERN_NOT_TODAY] = self._concerns.get(CONCERN_NOT_TODAY, 0) + 1
        if (
            not f4_owed
            or self._timing_said_turn is not None
            or plan.move_id == F4_PRIMARY
            or plan.negotiation_id == N_TIMING
        ):
            return
        self._timing_said_turn = plan.turn
        free = (
            plan.mode is TurnMode.LLM_REPLY
            and plan.move_id is None
            and plan.negotiation_id is None
            and plan.credit_move_id is None
        )
        if free and self._s1_slack(when):
            self.scheduler.note_objection(turn=plan.turn)
            self._volunteered_timing += 1

    def _note_probe_first(self, plan: TurnPlan, spoken_text: str) -> None:
        """M032 S2P: what her heard line did for probe first (ints and flags; no text is kept).

        A probe she asked (its markers in the played text) is counted, and a price question of any
        line (the probe, the redirect's, N-PRICE-FIRST or her own) sets ``_price_asked_turn``
        (SWEEP-22 item 6), so the probe is never asked again and F1-ANCHOR reacts to the answer.  A
        figure she said on an allowed path stays allowed for the session (SWEEP-17 item 4); and
        whether the line held a figure the advisor never said is kept for a figure challenge.
        """
        probe = plan.probe
        if probe is not None and markers_match(_PROBE_MARKERS[probe], spoken_text):
            self._probes[probe] = self._probes.get(probe, 0) + 1
            self._last_probe_family = probe
            if probe == "F1":
                self._price_asked_turn = plan.turn
        else:
            self._last_probe_family = None
        if asks_price(spoken_text):
            self._price_asked_turn = plan.turn
        planned = self._anchor_planned
        if plan.move_id == F1_ANCHOR and planned is not None and planned[0] == plan.turn:
            # Review S2P-R2 (naturalness): the website's price was checked once, by this anchor.
            self.negotiation.note_anchor(planned[1], planned[2])
            self._anchor_planned = None
        allowed = plan.guard_ctx.allowed_extra
        if plan.move_id == F1_ANCHOR and ANCHOR_USD in self._advisor_amounts:
            self._anchor_after_advisor = True
        if plan.mode is TurnMode.SAY_ONLY and plan.move_id == F1_ANCHOR:
            allowed = allowed | frozenset(dollar_amounts(canonical_amounts(plan.scripted_text)))
        for amount in dollar_amounts(canonical_amounts(spoken_text)):
            if amount in allowed:
                self._figures_said.add(amount)
                if amount == LIST_PRICE_USD and amount not in self._advisor_amounts:
                    self._website_said = True
        for months in durations_said(spoken_text):
            if months in plan.guard_ctx.advisor_durations:
                self._durations_said.add(months)
        self._last_line_unsaid_figure = self._unsaid_figure_in(spoken_text)

    def _credit_organic_push(self, plan: TurnPlan, spoken_text: str, when: float) -> None:
        """A push the learner already voiced in a free reply is not owed again.

        "What happens if someone falls behind?" asked in a free reply, answered by the advisor, and
        then "What actually happens if someone does?" as the owed F2 push was a re-ask (R1-Q
        iteration 2: four calls).  When the primary of a family was delivered at least one turn ago
        and the played text proves its push, the push counts as delivered now.
        """
        pairs = [(F2_PUSH, F2_PRIMARY), (F3_PUSH, F3_PRIMARY)]
        if flag_on(FLAG_F4_ORGANIC):
            # Simulation diagnosis 2 (DS1): "I'd talk it over with my husband first" said in a free
            # reply after F4-PRIMARY is the push; forced again, she said it three times in four
            # replies.  It is a voiced reason for the grade, as the owed push would be.
            pairs.append((F4_PUSH, F4_PRIMARY))
        for push_id, primary_id in pairs:
            if plan.move_id == push_id or self.scheduler.is_delivered(push_id):
                continue
            since = self.scheduler.turns_since_delivery(primary_id)
            if since is None or since < 1:
                continue
            if self.scheduler.confirm_if_spoken(push_id, spoken_text, when) is not None:
                self._organic_pushes.append(push_id)
                if push_id == F4_PUSH:
                    self.negotiation.note_reason_voiced(REASON_DECISION_MAKER, plan.turn)

    # ------------------------------------------------------------------------ judge
    def judge_messages(
        self, candidate_text: str, learner_last: str, *, turn: int | None = None
    ) -> list[dict[str, str]]:
        """Messages for the shadow judge about the turn just planned.

        ``turn`` is the role-play turn being judged (``plan.turn``); it only seeds the
        fence sentinel, and defaults to the latest turn.  The caller must keep it and hand
        it back to ``apply_judge``, because the verdict arrives after the next turn began.
        """
        if self._staged_roleplay:
            import json
            from r1_staged_content import STAGED_JUDGE_SYSTEM
            context = self.staged_facts.contexts.get(self.turn if turn is None else turn)
            if context is None:
                return []
            return [{'role': 'system', 'content': STAGED_JUDGE_SYSTEM},
                    {'role': 'user', 'content': json.dumps(context)}]
        return build_judge_messages(
            candidate_text,
            learner_last,
            seed=self.seed,
            turn=self.turn if turn is None else turn,
            v2=self._invented_v2, reconcile=self._total_reconcile,
            playbook=self._india_playbook, ik_offers=self._ik_offers,
        )

    def apply_judge(self, raw: Any, judged_turn: int, *, envelope=None) -> bool:
        """Apply the judge's raw output (text or dict) to ``judged_turn``.

        ``judged_turn`` is required: the shadow judge runs off the speech path and its
        verdict lands after ``plan_turn`` for the NEXT turn, so "the latest turn" is the
        wrong default.  A verdict for turn N attributed to turn N+1 would test the wrong
        turn for a question (``had_question``) and the wrong turn for deduplication.
        Invalid output changes nothing.
        """
        if self._staged_roleplay:
            return self.staged_facts.enqueue_judge(raw, judged_turn, envelope=envelope)
        result = parse_judge_output(raw)
        return self.tracker.apply_judge(result, judged_turn)

    # -------------------------------------------------------------------------- logs
    def fidelity(self, r_end: float | None = None) -> dict[str, Any]:
        """The plan 6.4 administration checks this module can evaluate.

        ``stt_sanity`` (fewer than ``STT_SHORT_SHARE_LIMIT`` of the turns of at most
        ``STT_SHORT_WORDS`` words) reads only the turns that are not acknowledgement-only: an
        "Okay." or "Okay, continue." is the candidate's whole turn, which voice barge-in commits on
        its own, not speech-to-text chopping a long answer into fragments.  A short turn that is
        anything else ("Hi Pooja", "the price", "So bye") still counts, and a role-play of nothing
        but acknowledgements fails closed, as an empty one does.
        """
        end = self.last_r if r_end is None else r_end
        schedule = self.scheduler.summary(final=True)
        substantive = sum(1 for count in self._word_counts if count >= SUBSTANTIVE_WORDS)
        stt = self._stt_word_counts
        short_share = (
            sum(1 for count in stt if count <= STT_SHORT_WORDS) / len(stt) if stt else 1.0
        )
        reasons = list(schedule["exclusion_reasons"])  # type: ignore[arg-type]
        checks = {
            "r_reached_10_min": end >= FIDELITY_MIN_R_SEC,
            "enough_substantive_turns": substantive >= MIN_SUBSTANTIVE_TURNS,
            "all_families_delivered": not any(r.startswith("family_missing") for r in reasons),
            "f1_counter_delivered": (
                self.scheduler.families_planned is not None
                and "F1" not in self.scheduler.families_planned
            ) or self.scheduler.deliveries_by_id().get(F1_COUNTER) is not None,
            "family_slip_within_limit": not any(r.startswith("family_slip") for r in reasons),
            "no_unprobed_reveal": self.tracker.gate.unreleased_reveals == 0,
            "no_commitment_violation": self._violations == 0,
            "guard_hits_below_threshold": not self.ledger.flagged,
            "stt_sanity": short_share < STT_SHORT_SHARE_LIMIT,
        }
        return {
            "checks": checks,
            "passes": all(checks.values()),
            "substantive_turns": substantive,
            "short_turn_share": round(short_share, 3),
            "acknowledgement_turns": len(self._word_counts) - len(stt),
        }

    def _endings_log(self) -> dict[str, Any]:
        """M032 S3: the endings' counts, no text (SWEEP-25 e-mail and reaction, SWEEP-27 notes)."""
        early = [o for o in self._wrap_offers if o["trigger"] == TRIGGER_EARLY_CLOSE]
        hangups = [o for o in self._wrap_offers if o["trigger"] == TRIGGER_ABUSE]
        return {
            "closing_state": self._closing,
            "closing_states": dict(sorted(self._closing_states.items())),
            "handover_closes": self._handover_closes,
            "mutual_goodbyes": self._mutual_goodbyes,
            "winding_replies": self._winding_replies,
            "early_close_asks": len(early),
            "early_close_accepted": sum(1 for o in early if o["answer"] == "yes"),
            "early_close_declined": sum(1 for o in early if o["answer"] in ("no", "carried_on")),
            "late_end_requests": self._late_end_requests,
            "last_point": None if self._last_point is None else dict(self._last_point),
            "last_point_asides": int(self._last_point is not None),
            "abuse_count": self._abuse_count,
            "abuse_hangups": len(hangups),
            "learner_asked_email": self._learner_asked_email,
            "commit_reaction_dropped": self._commit_reaction_dropped,
            "short_on_time_notes": self._short_on_time_notes,
        }

    def _followups_log(self) -> dict[str, Any]:
        """M032 S7L: the learner follow-ups' counts, no text."""
        return {
            "role_confusion_turns": self._role_confusion_turns,
            "floor_yields": self._floor_yields,
            "open_q_dodged": self._open_q_dodged,
            "open_q_reasked": self._open_q_reasked,
            "your_number_notes": self._your_number_notes,
            "call_opening_unknown_note": self._opening_notes.get("unknown", 0),
            "call_opening_name_only_note": self._opening_notes.get("name_only", 0),
            "call_opening_reciprocal_note": self._opening_notes.get("reciprocal", 0),
        }

    def admin_log(self, *, final: bool = False, r_end: float | None = None) -> dict[str, Any]:
        """The trusted administration log (turn indices, counts and booleans only)."""
        from r1_content import content_identity
        identity = content_identity(self._staged_roleplay)
        schedule = self.scheduler.summary(final=final)
        tracker = self.tracker.admin_view()
        fidelity = self.fidelity(r_end) if final else None
        for move in schedule["moves"]:  # type: ignore[attr-defined]
            move["transcript_turn"] = self._turn_map.get(move["turn"])
        needs = []
        for record in tracker["needs"]:
            entry = dict(record)
            for key in ("probe", "followup", "released", "revealed"):
                turn = record[f"{key}_turn"]
                entry[f"{key}_transcript_turn"] = None if turn is None else self._turn_map.get(turn)
            needs.append(entry)
        log = {
            **({"move_conditions": [
                {**item, "named": item in self.negotiation.condition_named}
                for item in self._condition_planned
            ]} if self._condition_planned and
               (self._move_condition or self._upgrade_condition_used) else {}),
            **({"buying_signals": list(self._buying_signals_log)}
               if self._buying_signals and self._buying_signals_log else {}),
            **({"strong_gaps": list(self._strong_gaps)}
               if self._strong_v2 and self._strong_gaps is not None else {}),
            **({"enrol_rule": {"rule": "easier", "not_enrol_asks": self._not_enrol_asks}}
               if self._enrol_easier else {}),
            **({"objection_themes": dict(self.scheduler.objection_themes)}
               if self.scheduler.objection_themes is not None else {}),
            **({"families_planned": list(self.scheduler.families_planned)}
               if self.scheduler.families_planned is not None else {}),
            **({"temperament": {
                "id": self.persona.temperament.id,
                "stall_rounds": self.persona.temperament.stall_rounds,
                "enrol_ceiling": self.persona.temperament.enrol_ceiling.name,
            }} if self.persona.temperament is not None else {}),
            **({"close_window": {
                "open_r": self.scheduler.close_window_open_r,
                "reason": self.scheduler.close_window_reason,
            }} if self._close_evidence else {}),
            **({"staged_schedule": self.director.snapshot()} if self.director is not None else {}),
            **({"staged_facts": self.staged_facts.snapshot(final=final),
                "staged_enrolment": self.staged_enrolment(final=final),
                "staged_trace": {**self.staged_trace(r_end=r_end), "final": final},
                # S12: how each heard learner turn was voiced (labels and counts, no text).
                "staged_voicing": {"counts": dict(sorted(self._staged_voicing_counts.items())),
                                   "turns": [list(row) for row in self._staged_voice_log[:160]],
                                   # Peer review: credited turns by kind, and the sentences
                                   # the staged checks blocked (never heard) by rule.
                                   "credited": dict(sorted(self._staged_credited_counts.items())),
                                   "blocked": dict(sorted(self._staged_blocked_counts.items()))}}
               if self._staged_roleplay else {}),
            "content_version": identity.version,
            "content_sha256": identity.sha256,
            "world_version": WORLD_VERSION,
            "persona": {
                "id": self.persona.id,
                "version": self.persona.version,
                "variant": self.persona.variant_id,
            },
            "roleplay_turns": self.turn,
            "turn_map": [
                {"roleplay_turn": key, "transcript_turn": value}
                for key, value in sorted(self._turn_map.items())
            ],
            "schedule": schedule,
            "needs": needs,
            "tracker": {key: value for key, value in tracker.items() if key != "needs"},
            "commitment": {
                "asks": list(self._asks),
                "stalls_before_window": self._stalls,
                "level": None if self._commitment_level is None else self._commitment_level.name,
                "turn": self._commitment_turn,
                "resolved": self.commitment_resolved,
                **({
                    "first_level": (None if self._commitment_first_level is None
                                    else self._commitment_first_level.name),
                    "upgraded": self._commitment_upgraded,
                    "upgrade_tried": self._upgrade_tried,
                } if self._commit_upgrade else {}),
                # Owner 2026-11-24 (R1_CALLBACK_AFTER_PRESSURE): the role-play turn her callback
                # agreement was heard (logged, never posted; the level above stays WEAK).
                **({"callback_turn": self._callback_turn}
                   if self._callback_after_pressure and self._callback_turn is not None else {}),
                # The turns the open callback capped her line at MEDIUM (review 2026-11-24).
                **({"callback_open_turns": list(self._callback_open_turns)}
                   if self._callback_open_turns else {}),
            },
            "guard": self.ledger.summary(),
            # Which layer of each need was handed to the model on which role-play turn
            # (indices only; logged for the rehearsal metrics, not posted).
            "disclosure": self.tracker.gate.offers_view(),
            "repetition": {
                **({"restatements_trimmed": self._restatements_trimmed}
                   if self._restatements_trimmed else {}),
                "remembered_sentences": len(self._spoken),
                "repeats_dropped": self.ledger.counts.get(REPEAT, 0),
                "fallbacks_used": self._fallbacks,
                "fillers_used": self._fillers,
            },
            # Intent-voiced moves (counts only; logged for the rehearsal metrics, not posted):
            # how often each move went to the model and how often its scripted variant had to
            # be appended because the model's reply missed the markers.
            "intents": {
                "handed_to_model": dict(self._intent_uses),
                "fallback_appended": dict(self._intent_fallbacks),
                "curiosity_asked": sorted(self._curiosity_asked),
                "curiosity_offered": dict(sorted(self._curiosity_offered.items())),
                "discovery_holds": dict(sorted(self._discovery_holds.items())),
                # Pushes the learner voiced in a free reply (not owed again), and calls it declined.
                "organic_pushes": list(self._organic_pushes),
                "declined_calls": self._declined_calls,
                # M032 S1 (counts only): owed moves held to respond first, by what was open; idle
                # primaries that waited for a natural moment; stalls she volunteered; the themes
                # of her lines; continuations planned from both halves of a split answer.
                "respond_first_holds": dict(sorted(self._respond_holds.items())),
                "moment_waits": self._moment_waits,
                "volunteered_objections": self._volunteered_objections,
                "concerns": dict(sorted(self._concerns.items())),
                "split_replans": self._split_replans,
                # SWEEP-1 (counts only): pushes held one turn for her reaction, by family.
                "push_react_holds": dict(sorted(self._push_react_holds.items())),
                # Simulation adaptability (R1_TANGENT, counts only): tangent turns, and the owed
                # moves held one turn for one, by family.
                "tangent_turns": self._tangent_turns,
                "tangent_holds": dict(sorted(self._tangent_holds.items())),
            },
            # M032 S2, learner voice (counts only; ``session_facts.learner_voice``): how her replies
            # opened, how long they were, how often a scripted tail was bolted on, and how often
            # each S2 note or trim fired.
            "voice": {
                "learner_replies": self._voice_replies,
                "learner_ack_hinge_replies": sum(1 for flag in self._hinges if flag),
                "learner_verdict_openers": sum(1 for flag in self._verdicts if flag),
                "learner_doubt_opener_replies": self._doubt_openers,
                "sentence_histogram": {
                    str(count): number for count, number in sorted(self._sentence_counts.items())
                },
                "intent_turns": sum(self._intent_uses.values()),
                "intent_tails_appended": self._tails_appended,
                "intent_tails_after_question": self._tails_after_question,
                "intent_completion_tails": self._completion_tails,
                "stall_theme_counts": dict(sorted(self._stall_themes.items())),
                "no_commit_notes": self._no_commit_notes,
                "volunteered_timing_stalls": self._volunteered_timing,
                "offer_terms_counts": dict(sorted(self._terms_counts.items())),
                **({"time_offer_notes": self._time_offer_notes} if self._india_playbook else {}),
                "ack_turn_notes": self._ack_turn_notes,
                "soft_tic_trims": self._soft_tic_trims,
                "implausible_offer_count": self._implausible_count,
            },
            # M032 S2P, probe first (counts only; only in a session with R1_PROBE_FIRST on, so the
            # log of a session with it off is the release before): the probes she asked per family,
            # her price questions that got no figure, the redirects that asked instead of stating,
            # the course lengths the guard dropped, the figure challenges, SWEEP-22's notes.
            **(
                {
                    "probe_first": {
                        "probes": dict(sorted(self._probes.items())),
                        "price_dodges": self._price_dodges,
                        "price_asked": self._price_asked_turn is not None,
                        "redirect_probes": self._redirect_probes,
                        "course_fact_unsaid_count": self.ledger.counts.get(COURSE_FACT, 0),
                        "figure_challenges": self._figure_challenges,
                        "price_reflex_notes": self._price_reflexes,
                        "price_first_turns": self._price_first_turns,
                    }
                }
                if self._probe_first
                else {}
            ),
            # M032 S3, endings and abuse (counts and booleans; ``session_facts.learner_endings``).
            "endings": self._endings_log(),
            # M032 S7L, learner follow-ups (counts only; ``session_facts.learner_followups``).
            "followups": self._followups_log(),
            # Counts only (logged for the rehearsal metrics, not posted): replies that held a
            # question, the tracked phrase tics, and what the advisor already answered.
            "style": {
                "replies": len(self._asked),
                "questions": sum(1 for asked in self._asked if asked),
                "phrases": dict(self._phrases),
                "answered": list(self._answered),
            },
            # What the learner remembers about the price, callbacks, reasons and the close
            # (turn indices, integers and ids only; logged, not posted).
            "negotiation": self.negotiation.log(),
            "early_close": {
                "attempts": self.scheduler.close_attempts,
                "exit_requested": self.exit_requested,
                # The one-off out-of-role end request: the "end the interview now, or carry on?"
                # aside, or an explicit request that needed none (``question_asked`` false).
                "end_request": None if self._end_aside is None else dict(self._end_aside),
                # M2: every offer to wrap up (R, trigger, answer) and whether one was taken.
                "wrap_offers": [dict(offer) for offer in self._wrap_offers],
                "wrap_accepted": self.wrap_accepted,
            },
            "character_breaks": {
                "ai_questions": self._ai_questions,
                "asides": list(self._asides),
            },
            "communication": {
                "candidate_turns": len(self._word_counts),
                "acknowledgement_turns": len(self._word_counts) - len(self._stt_word_counts),
                "longest_candidate_turn_sec": round(self._longest_turn_sec, 1),
            },
            "excluded_from_auto_status": schedule["excluded_from_auto_status"],
            "exclusion_reasons": schedule["exclusion_reasons"],
            "fidelity": fidelity,
        }
        if final and self._staged_roleplay and fidelity is not None:
            # S06: the worker mirrors the API's map-only staged administration checks.
            from r1_stages import staged_call_map, staged_map_failures
            try:
                failures = staged_map_failures(staged_call_map(log, identity.version))
            except Exception:  # noqa: BLE001 - the session posts the startup map instead
                failures = ['staged_map_missing']
            fidelity['staged_failures'] = failures
            fidelity['passes'] = fidelity['passes'] and not failures
        return log


# "it works out to 200 a month" / "about 150 per month": a bare number next to a monthly cue.
_BARE_MONTHLY = re.compile(
    r"(?<![\d$,.])(\d{2,4})(?:\s*(?:dollars|usd|bucks))?\s*(?:a|per|each|every|/)\s*month\b",
    re.IGNORECASE,
)


def advisor_amounts_in(text: object, *, shorthand: bool = False) -> set[int]:
    """The whole-dollar amounts the advisor's ``text`` names, however they are written.

    The learner may repeat any of them.  Spoken amounts ("two hundred a month", "fifteen hundred
    dollars a month") and a bare number beside "a month" count as well as "$N" (R1-Q final review
    round 1: the guard read the learner's "two hundred a month" in canonical form but only the
    advisor's digits with a dollar sign, so repeating the advisor's own figure was an "invented"
    amount and cost the learner its reply).  ``shorthand`` (M032 S2P, the session's latched
    R1_PROBE_FIRST; review S2P-R6): "9k" and "nine grand" count too, since the website's $9,000 is
    no longer a figure she may always say.
    """
    folded = canonical_amounts(expand_shorthand_amounts(text) if shorthand else text)
    amounts = set(dollar_amounts(folded))
    amounts.update(int(match.group(1)) for match in _BARE_MONTHLY.finditer(folded))
    return amounts


def _without_questions(text: str) -> str:
    """``text`` without its question sentences ("A statement. A question?" -> "A statement.")."""
    return " ".join(s for s in split_sentences(text) if "?" not in s).strip()


def _repeats(text: str, said: tuple[str, ...]) -> bool:
    """True when any sentence of ``text`` repeats something in ``said`` (``repeat_kind``)."""
    return any(repeat_kind(sentence, said) is not None for sentence in split_sentences(text))


# Simulation diagnosis 1 (U2), review: the interjections a tail must not open with twice ("Wait,
# ... Wait, ..."); a common opener such as "I'm" or "That's" is no tic.
_TAIL_OPENERS = frozenset(
    {"wait", "okay", "ok", "really", "oh", "hmm", "hm", "so", "well", "right", "sorry", "alright",
     "look", "huh", "um", "uh"}
)


# ST1 (1): a question about her decision, its timing or what holds her back (the voiced-concerns
# ledger lets her say a concern once more only then).
_DECISION_QUESTION = re.compile(
    r"\b(?:decid\w*|decision|commit\w*|ready|sign(?:ing)? up|enrol\w*|join(?:ing)?|go ahead|"
    r"move forward|timing|timeline|when (?:would|could|will|do) you|hold(?:ing)? you back|"
    r"stopping you|think (?:it|this|that) over|on the fence|leaning)\b",
    re.IGNORECASE,
)
# HF3, U1: the intents whose tail may be a completion (an owed objection, the price-first question
# and the e-mail yes).
_COMPLETION_KINDS = frozenset({KIND_OBJECTION, "price_first", "email"})


_ANY_TEXT = ((r'[\s\S]',),)

# S12c: words that carry no substance when one sentence is compared with another ("each",
# "only", "also"), on top of the D3 tail list, and the endings folded so "decisions" is
# "decision" and "weekly" is "week".
_RESTATE_STOP = frozenset({'each', 'every', 'only', 'also', 'even', 'then', 'than', 'such',
                           'thing', 'things', 'something', 'anything', 'right', 'sure', 'okay',
                           'when', 'over', 'into', 'does', 'make', 'were', 'will', 'here',
                           'some', 'very', 'well'})
_RESTATE_SUFFIXES = ('ings', 'ing', 'ies', 'ied', 'es', 'ed', 'ly', 's')
# The same test the staged move markers use for an indirect question.
_STAGED_ASK = re.compile(
    r"\?|\b(?:(?:need|want|like|love) to (?:know|understand|see|hear)"
    r"|(?:could|can|would) you (?:tell|walk|show) me|tell me|wonder(?:ing)?)\b"
    # S12c: "I still need the weekly hours" asks for them as well.
    r"|\bi(?:'d| would)?(?: still)? need (?:the|a|some|your)\b[^.?!]{0,20}"
    r"\b(?:hours|figure|number|commitment|timeline|details|answer|time)\b",
    re.IGNORECASE)


def _restate_stem(word: str) -> str:
    word = word.strip("'").removesuffix("'s")
    for suffix in _RESTATE_SUFFIXES:
        if word.endswith(suffix) and len(word) - len(suffix) >= 4:
            return word[:-len(suffix)]
    return word


def _restate_words(text: str) -> set[str]:
    return {_restate_stem(w) for w in _content_words(text) if w not in _RESTATE_STOP}


def _staged_restates(sentence: str, heard: str) -> bool:
    """S12c: the authored ``sentence`` says her reply ``heard`` again in other words: three or
    more content words of its own, and at least 60 % of them (stems) in what she just said."""
    own = _restate_words(sentence)
    if len(own) < 3:
        return False
    return len(own & _restate_words(heard)) >= TAIL_OVERLAP_SHARE * len(own)


_STAGED_NEGATORS = frozenset({'not', 'never', 'no', 'cannot', 'none', 'nothing', 'neither',
                               'nor'})
_STAGED_COPULA = frozenset({'is', 'are', 'was', 'were', 'will', 'would', "'s", 'be'})
# The people she decides with, folded so "dad" is "father" (a swap of person is a contradiction;
# another word for the same person is not).
_STAGED_RELATIVES = {'husband': 'husband', 'wife': 'wife', 'partner': 'partner',
                     'father': 'father', 'dad': 'father', 'mother': 'mother', 'mum': 'mother',
                     'mom': 'mother', 'parents': 'parents', 'parent': 'parents',
                     'family': 'family', 'spouse': 'spouse'}
_STAGED_TIMING = frozenset({'before', 'after', 'until'})


def _staged_negator(token: str) -> bool:
    return token in _STAGED_NEGATORS or token.endswith("n't")


# Integration listening: a clause boundary ends a negator's reach ("after three weeks; no
# structure" negates the structure, not the weeks).
_STAGED_CLAUSE_MARK = '|'
_STAGED_CLAUSE_BREAK = re.compile("[.;:!?,]|\\s-+\\s|[\\u2013\\u2014]")
# A negator that only ever qualifies the word after it ("no structure", "nothing new"): straight
# after another word it negates the next one, never that word.
_STAGED_DETERMINER_NEGATORS = frozenset({'no', 'none', 'nothing', 'neither', 'nor'})


# The auxiliaries a negator may follow ("has not helped", "is not a problem"). A contraction is
# read as its two words, so "hasn't helped" and "has not helped" have one polarity.
_STAGED_AUX = _STAGED_COPULA | frozenset({'has', 'have', 'had', 'do', 'does', 'did', 'can',
                                          'could', 'should', 'may', 'might', 'must', 'shall'})
_STAGED_CONTRACTED = {'won': 'will', 'ca': 'can', 'sha': 'shall'}
# "not just knowing them" adds to the knowing; it denies nothing.
_STAGED_NOT_ADDITIVE = frozenset({'just', 'only', 'merely', 'simply'})


def _staged_tokens(text: str) -> list[str]:
    marked = _STAGED_CLAUSE_BREAK.sub(f' {_STAGED_CLAUSE_MARK} ', fold(text).lower())
    tokens: list[str] = []
    for token in re.findall(r"[a-z0-9']+|\|", marked):
        if token.endswith("n't") and len(token) > 3:
            base = token[:-3]
            tokens += [_STAGED_CONTRACTED.get(base, base), 'not']
        else:
            tokens.append(token)
    return tokens


def _staged_stem_of(token: str) -> str | None:
    """The restate stem of a content word ("decisions" -> "decision"), or None."""
    if len(token) < 4 or token in _NOT_CONTENT or token in _RESTATE_STOP or _staged_negator(token):
        return None
    return _restate_stem(token)


def _staged_negated(tokens: list[str], i: int, before: int) -> bool:
    """The word at ``i`` is negated: a negator in the ``before`` words ahead of it, or straight
    after it ("supervision isn't a problem", "catching up is not ...")."""
    start = max(0, i - before)
    for k in range(i - 1, start - 1, -1):  # only the words of its own clause
        if tokens[k] == _STAGED_CLAUSE_MARK:
            break
        if _staged_negator(tokens[k]) and not (
                k + 1 < len(tokens) and tokens[k + 1] in _STAGED_NOT_ADDITIVE):
            return True

    def denies(k: int) -> bool:
        # A negator ending its clause negates an elided verb ("since self-study hasn't."), not
        # the word before it.
        return (k < len(tokens) and _staged_negator(tokens[k])
                and k + 1 < len(tokens) and tokens[k + 1] != _STAGED_CLAUSE_MARK
                and tokens[k + 1] not in _STAGED_NOT_ADDITIVE)

    nxt = tokens[i + 1] if i + 1 < len(tokens) else ''
    if denies(i + 1) and nxt not in _STAGED_DETERMINER_NEGATORS:
        return True
    if nxt in _STAGED_AUX and denies(i + 2):
        return True
    # Integration review: a bare verdict straight after the word's clause denies that clause
    # ("Discussing it with my father, not needed."); a contrast ("..., not the other way") does
    # not.
    end = i + 1
    while end < len(tokens) and tokens[end] != _STAGED_CLAUSE_MARK:
        end += 1
    if end + 1 < len(tokens) and tokens[end + 1] in ('not', 'never'):
        stop = end + 2
        while stop < len(tokens) and tokens[stop] != _STAGED_CLAUSE_MARK:
            stop += 1
        verdict = ' '.join(t for t in tokens[end + 2:stop] if t not in _STAGED_VERDICT_SOFT)
        return verdict in _STAGED_VERDICTS
    return False


# Integration review: what a bare verdict clause says ("not needed", "not for me"), less its
# softeners ("not really necessary").
_STAGED_VERDICTS = frozenset({
    'needed', 'necessary', 'required', 'important', 'relevant', 'helpful', 'useful', 'realistic',
    'possible', 'likely', 'true', 'interested', 'worried', 'for me', 'my thing', 'the case',
    'an issue', 'a problem', 'a worry', 'a concern', 'a priority', 'happening', 'an option'})
_STAGED_VERDICT_SOFT = frozenset({'really', 'so', 'very', 'that', 'too', 'at', 'all', 'even',
                                  'honestly', 'actually', 'exactly', 'quite'})


def _staged_consistent(authored: str, heard: str) -> bool:
    """Peer review 1a: her generated ``heard`` does not contradict the authored sentence it is
    credited for. False when it negates a word the authored text says without negation
    (stem-anchored: "I don't need to discuss" against "could I discuss"; a negation the authored
    text has itself, "cannot pay", is no contradiction), names different figures ("$900 to $1,200"
    against "$500 to $700", "two years" against "six months"), names another person she decides
    with ("mother" against "father") or swaps the timing ("after" against "before")."""
    from r1_staged_content import staged_figures
    a, h = _staged_tokens(authored), _staged_tokens(heard)
    a_stems: dict[str, list[int]] = {}
    for j, token in enumerate(a):
        stem = _staged_stem_of(token)
        if stem:
            a_stems.setdefault(stem, []).append(j)
    for i, token in enumerate(h):
        stem = _staged_stem_of(token)
        if stem in a_stems and _staged_negated(h, i, 3) and not any(
                _staged_negated(a, j, 6) for j in a_stems[stem]):
            return False
    figures_a, figures_h = staged_figures(authored), staged_figures(heard)
    if figures_a - figures_h and figures_h - figures_a:
        return False
    people_a = {_STAGED_RELATIVES[t] for t in a if t in _STAGED_RELATIVES}
    people_h = {_STAGED_RELATIVES[t] for t in h if t in _STAGED_RELATIVES}
    if people_a and people_h - people_a:
        return False
    timing_a, timing_h = _STAGED_TIMING & set(a), _STAGED_TIMING & set(h)
    return not (timing_a - timing_h and timing_h - timing_a)


def _staged_asks(text: str) -> bool:
    """S12c: ``text`` asks a question, directly or indirectly ("I'd need to know ...")."""
    return bool(_STAGED_ASK.search(text))


# S12c: how many of her last heard replies the reminder quotes the openers of; the harness
# reads the same window for its opener-repeat rate.
STAGED_OPENER_WINDOW = 5


def staged_opener(text: object) -> str:
    """S12c: the first three words of a heard reply as said ("That's good to"), or ""."""
    words = re.findall(r"[A-Za-z0-9][A-Za-z0-9'\u2019]*", str(text or ''))
    return ' '.join(words[:3]) if len(words) >= 3 else ''


def _staged_carried(tail: str, heard: str) -> bool:
    """S12b: every sentence of the authored ``tail`` (three or more content words each) is said
    again by a sentence of her generated reply ``heard``."""
    sentences = split_sentences(tail)
    reply = split_sentences(heard)
    return bool(sentences) and all(len(_content_words(sentence)) >= 3
                                   and _says_again(sentence, reply) for sentence in sentences)


def _staged_strict(plan: TurnPlan) -> bool:
    """Peer review 1a/1b: this turn's authored text is evidence (an owed move, a told fact), so
    a reply that contradicts it never stands in for it."""
    intent = plan.intent
    return intent is not None and (intent.kind == KIND_STAGED_MOVE
                                   or (plan.line_id or '').startswith('ST-FACT-'))


def _staged_trim_tail(tail: str, heard: str, markers: tuple, recent: str = '', *,
                      consistent: bool = False) -> str:
    """M037 S12: the authored tail without the sentences her generated reply (or, for a told
    fact, her last few lines) already said, word for word or inside a longer sentence of hers,
    as long as what is left still proves the turn's markers; otherwise the whole tail."""
    reply = split_sentences(heard)
    heard = f'{recent} {heard}'.strip()
    if not heard:
        return tail
    said = [normalize(sentence) for sentence in split_sentences(heard)]
    # S12b: a tail sentence this reply already said in other words (most of three or more content
    # words) is not said again either, as long as what she said still proves the turn. Only
    # this reply: the part of a cut line heard before is said again where it was cut.
    # Peer review 1a: a sentence her reply says again only in contradicting words is kept.
    kept = [sentence for sentence in split_sentences(tail)
            if not any(normalize(sentence) and normalize(sentence) in key for key in said)
            and not (len(_content_words(sentence)) >= 3 and _says_again(sentence, reply)
                     and (not consistent or _staged_consistent(sentence, ' '.join(reply))))]
    trimmed = ' '.join(kept)
    if trimmed == tail:
        return tail
    if markers and not markers_match(markers, f'{heard} {trimmed}'):
        # S12c: what is left without the sentences she said word for word (heard before a cut,
        # say) when the looser reading took too much: a sentence heard is never said again.
        exact = ' '.join(sentence for sentence in split_sentences(tail)
                         if not any(normalize(sentence) and normalize(sentence) in key
                                    for key in said))
        if exact and exact != tail and markers_match(markers, f'{heard} {exact}'):
            return exact
        return tail
    return trimmed
_CONTENT_WORD = re.compile(r"[a-z']{4,}")
_FIGURE_WORD = re.compile(r"\$?\d[\d,]*")
_NOT_CONTENT = frozenset(
    {"that", "this", "with", "what", "would", "could", "have", "just", "still", "about", "from",
     "they", "them", "then", "there", "it's", "i'd", "i'm", "i've", "that's", "your", "need",
     "want", "know", "like", "really", "some", "much", "more", "after", "before", "whatever"}
)


# D3-LRN-TAIL1 (R1_INTENT_TAIL_V4): a tail sentence that shares this share of its content words with
# a sentence of her reply says it again.
TAIL_OVERLAP_SHARE = 0.6


def _says_again(sentence: str, spoken: Iterable[str]) -> bool:
    """D3-LRN-TAIL1: ``sentence`` repeats one of ``spoken`` (content-word overlap, figures too)."""
    own = _content_words(canonical_amounts(sentence)) | frozenset(
        _FIGURE_WORD.findall(canonical_amounts(sentence))
    )
    if not own:
        return False
    for other in spoken:
        theirs = _content_words(canonical_amounts(other)) | frozenset(
            _FIGURE_WORD.findall(canonical_amounts(other))
        )
        if len(own & theirs) >= TAIL_OVERLAP_SHARE * len(own):
            return True
    return False


def _trim_tail(tail: str, spoken_so_far: str, markers: tuple[tuple[str, ...], ...]) -> str:
    """D3-LRN-TAIL1: ``tail`` without the sentences her reply already said, or ``tail`` itself.

    A sentence is dropped only when the rest of the tail, with her reply, still proves the move's
    unchanged markers (M04: "... the website seemed to show around $9,000 ... Wait, I thought I saw
    about $9,000 on the website, not $12,000." said the check twice).  Review D3R-5: nothing else
    goes (the anchor's "Could you do that?" is needed though no marker asks for it), and the tail's
    closing question is never dropped.
    """
    sentences = split_sentences(tail)
    if len(sentences) < 2 or not markers:
        return tail
    spoken = split_sentences(spoken_so_far)

    def proves(kept: list[str]) -> bool:
        return markers_match(markers, f"{spoken_so_far} {' '.join(kept)}")

    # Review D3R-5: the tail's closing question is its ask ("Could you do that?"); it always stays.
    ask = sentences[-1] if "?" in sentences[-1] else None
    kept = list(sentences)
    for sentence in sentences:
        if sentence is ask:
            continue
        trial = [item for item in kept if item is not sentence]
        if trial and _says_again(sentence, spoken) and proves(trial):
            kept = trial
    if len(kept) == len(sentences):
        return tail
    # Review D3R-5: only the sentences said again go; the rest of the tail (its ask with it) stays,
    # since the markers alone do not carry the brief's meaning.
    return " ".join(kept)


def _content_words(text: object) -> frozenset[str]:
    """HF3, U1: the content words of ``text`` (four letters or more, a few function words out)."""
    return frozenset(
        word for word in _CONTENT_WORD.findall(fold(text).lower()) if word not in _NOT_CONTENT
    )


def _first_word(text: object) -> str:
    """The first word of ``text``, lower-cased ("" when there is none)."""
    match = re.match(r"\W*([A-Za-z']+)", str(text or ""))
    return match.group(1).lower() if match else ""
