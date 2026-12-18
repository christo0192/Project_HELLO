"""R1 scripted lines (plan 5.2): the text the worker speaks without asking an LLM.

This is the reviewed, SHA-pinned replacement for the provisional line table that the
worker core ships (``r1_lines``).  The ids, texts and the ``{first_name}`` /
``{lead_name}`` / ``{lead_city}`` placeholders are the plan's; ``line`` has the same
call shape, so the follow-up integration swaps the import and nothing else.

Invariants:

* ``{first_name}`` is the candidate's sanitised first name and the ONLY candidate PII in
  any line (``known_first_name``: letters, space, hyphen, apostrophe, at most 24
  characters).  An empty name or the API's placeholder "there" is UNKNOWN: ``line`` then
  deletes the slot with its comma ("Thank you, {first_name}. We'll" -> "Thank you. We'll"),
  so the candidate never hears "Thank you, there.".  Lines without the slot are
  candidate-free, so they can be synthesised once per machine and cached by SHA and
  voice (plan 5.2).
* ``L-PICKUP`` and ``L-ASIDE-COACH`` are persona lines; their values come from the
  rendered persona (``RenderedPersona.line_values``), never from the candidate.
* The learner's objection lines, the commitment lines and the WEAK stall live with the
  scheduler and ``r1_commitment``; they are part of the same content pin
  (``r1_content``).
"""
from __future__ import annotations

import hashlib
import os
import re
import string
from typing import Any

INTERVIEWER_NAME = "Christy"
# Owner 2026-11-19, R1_INTERVIEWER_DEX: Dex is a male interviewer.
INTERVIEWER_NAME_DEX = "Dex"
# Owner 2026-11-27, R1_INTERVIEWER_LEXY: Lexy is a female interviewer (she/her).
INTERVIEWER_NAME_LEXY = "Lexy"
# The active persona, as ``interviewer_persona`` names it (also the r1_interviewer_persona log).
PERSONA_CHRISTY = "christy"
PERSONA_DEX = "dex"
PERSONA_LEXY = "lexy"

# Owner 2026-11-19 (R1_INTERVIEWER_DEX) and 2026-11-27 (R1_INTERVIEWER_LEXY): names candidates may
# call the interviewer, as speech-to-text spells them; detectors accept all of them whatever the
# flags say.
INTERVIEWER_ADDRESS_NAMES = (
    "christy", "christie", "christi", "kristy", "kristie", "cristy",
    "dex", "decks", "dax", "deks",
    "lexy", "lexi", "lexie",
)
INTERVIEWER_ADDRESS_ALT = "|".join(sorted(INTERVIEWER_ADDRESS_NAMES, key=len, reverse=True))
# "desk" is an address only in name-only turns ("Desk?", "Hello desk?"), never a filler.
INTERVIEWER_NAME_ONLY_EXTRA = ("desk",)

# M032 S6 (owner go of 2026-11-11, test fda9e9f6 #23-#31; SWEEP-30): ONE body for every brief, so
# the first brief, the brief after Christy's own reaction (S5's bridge), the replay and the short
# recap can never drift apart.  ``BRIEF_GOAL`` is the goal clause the recap reuses word for word.
# No "We'll now move to the role-play" (the move was announced as decided, then asked about), no
# "evaluate", no second "just say 'ready' and she'll pick up": "To begin, just say 'ready'." and the
# either/or question are the brief's ONE start prompt (S6.5).  Consent is unchanged: only a spoken
# "ready" (``is_transition_consent``) or the "I'm ready" button starts the role-play.
BRIEF_GOAL = "understand her needs and help her decide to enrol"
BRIEF_START_PROMPT = (
    "To begin, just say 'ready'. Shall we start the role-play now, or do you have any questions "
    "first?"
)
BRIEF_SCENARIO = (
    "I'll play {lead_name} from {lead_city}, who filled in a form on our website about the Data "
    "Science course a few days ago. You're the Program Advisor calling her back. You'll have up "
    "to twenty minutes, and your goal is to convince her as you would on a real call: "
    + BRIEF_GOAL
    + ", using the course details from your preparation guide. I'll stay in character until I "
    "say, 'Let's pause the role-play here.' "
    + BRIEF_START_PROMPT
)
# Diagnosis 1 (CR-1): the recap's own either/or start question (still either/or: a bare "yes" to it
# gets the nudge, as after the brief's).
RECAP_START_PROMPT = "Would you like to begin now, or ask me something first?"
BRIEF_LEAD_IN = "Next, let's do a sales role-play. "
BRIEF_BODY = BRIEF_LEAD_IN + BRIEF_SCENARIO
BRIEF_THANKS = "Thank you, {first_name}. "
BRIEF_AGAIN = "Of course, here it is again. "
# M032 live simulation, diagnosis 4 (D4-BRIEF2, R1_BRIEF_WORDING_V2): the brief as one long chain
# with a colon read as written text, and it ended with an instruction followed by a question that
# ignored it ("To begin, just say 'ready'. Shall we start the role-play now, or do you have any
# questions first?").  The facts are the same (the lead, her city, the Data Science course, up to
# twenty minutes, the goal, the preparation guide, the cue phrase, "ready"); the order and the shape
# are a person's.  Consent is unchanged: only a spoken "ready" or the button starts the role-play,
# and a bare "yes" or "no questions" to "Any questions before we start?" never starts (the prompt
# keeps the brief's either/or kind in ``r1_session._START_QUESTION_OF_LINE``): "no questions" gets
# the nudge, and a bare "yes" (a question is coming) the invite (review of diagnosis 4).
BRIEF_START_PROMPT_2 = "Any questions before we start? If not, just say 'ready' and she'll pick up."
BRIEF_SCENARIO_2 = (
    "I'll play {lead_name} from {lead_city}. She filled in a form on our website about the Data "
    "Science course a few days ago, and you're the Program Advisor calling her back. You'll have "
    "up to twenty minutes. Treat it like a real call: "
    + BRIEF_GOAL
    + ", using the course details from your preparation guide. I'll stay in character until I "
    "say, 'Let's pause the role-play here.' "
    + BRIEF_START_PROMPT_2
)
BRIEF_BODY_2 = BRIEF_LEAD_IN + BRIEF_SCENARIO_2
# Owner 2026-11-24 (R1_SPOKEN_LINES): "apply this fix for all scripted line as all of the scripted
# ones are sounding the same way".  The W2 brief in the W4 agenda's spoken style: one idea per
# sentence, no colon, and the question said last.  The facts, the cue phrase and the 'ready'
# instruction are W2's word for word, and it still ends "Any questions before we start?", so a bare
# "yes" is invited and a "no" nudged (``r1_session._ANY_QUESTIONS_BRIEFS``).  No longer than W2's
# brief: the goal is said as the recap says it, with no "Your goal is to" before it (review of
# revision 54: the longest line of every session must not grow by words that say nothing).
BRIEF_START_PROMPT_SP = (
    "Just say 'ready' to begin, and she'll pick up. Any questions before we start?"
)
BRIEF_SCENARIO_SP = (
    "I'll play {lead_name} from {lead_city}. She filled in a form on our website about the Data "
    "Science course a few days ago. You're the Program Advisor calling her back. You'll have up to "
    "twenty minutes. Treat it like a real call. "
    + BRIEF_GOAL[:1].upper()
    + BRIEF_GOAL[1:]
    + ". Use the course details from your preparation guide. I'll stay in character until I say, "
    "'Let's pause the role-play here.' "
    + BRIEF_START_PROMPT_SP
)
BRIEF_BODY_SP = BRIEF_LEAD_IN + BRIEF_SCENARIO_SP
# D4-TRANS-Q1 (R1_TRANSITION_ANSWERS): what Christy's answer to a comment or complaint before the
# role-play says when the guard left nothing of it (then the start question follows).
TRANSITION_QUIET_FALLBACK = "Fair enough."

# M032 S7C (SWEEP-35, R1_OPENING_SOUND_CHECK; owner go of 2026-11-11, pattern P33): L-OPEN was one
# 79-word block of about 29 s with no greeting exchange and no hearing check.  The opening is now a
# short hello that carries the AI disclosure and asks whether the candidate can hear Christy, then
# ONE shorter agenda from this shared body.  The owner's durations are kept word for word ("about
# thirty minutes", "up to twenty minutes"); the two filler durations are gone.  The agenda asks the
# icebreaker plan's first objective, as L-OPEN did.
# With R1_OPENING_NO_HEARING_CHECK on (default; owner 2026-11-19), L-OPEN-HI drops the hearing
# question and the plain agenda follows at once.
OPEN_HEARD = "Good, I can hear you. "
OPEN_PLAIN = "Let's get started. "
OPEN_AGENDA = (
    "This first-round interview takes about thirty minutes: we'll get to know each other, then do "
    "a sales role-play of up to twenty minutes, and you can ask me questions at the end. "
)
OPEN_FIRST_QUESTION = (
    "So, to begin, tell me a bit about yourself and your sales or customer-facing work."
)
OPEN_CARRY_ON = "Please, carry on with what you were telling me."
# D4-BRIEF2 (R1_BRIEF_WORDING_V2): "Good, I can hear you." echoed the candidate's "Yes, I can hear
# you", and the agenda was a colon list.  The owner's durations are kept word for word.
OPEN_HEARD_2 = "Great, I can hear you too. "
OPEN_AGENDA_2 = (
    "This first-round interview takes about thirty minutes. We'll get to know each other a little, "
    "then do a sales role-play of up to twenty minutes, and you'll have time for your questions at "
    "the end. "
)
OPEN_FIRST_QUESTION_2 = (
    "To start, tell me a bit about yourself and the sales or customer-facing work you've done."
)
# M032 live simulation, diagnosis 5 (D5-AGENDA1, R1_AGENDA_W3): the W2 agenda put "takes about
# thirty minutes." in a sentence of its own, then "a sales role-play of up to twenty minutes", and
# the judge read the two numbers as a contradiction (28 of 40 calls); "Great, I can hear you too."
# was heard as a stock reaction.  One sentence now shows the parts make up the whole.  The owner's
# durations are kept word for word.  Review of diagnosis 5 (D5-AGENDA1-R1): "Good, I can hear you."
# was the echo of "Yes, I can hear you" that D4-BRIEF2 removed; the third heard line neither echoes
# nor sounds stock.
OPEN_HEARD_3 = "Lovely, thanks. "
OPEN_AGENDA_3 = (
    "The whole interview takes about thirty minutes: a few minutes to get to know you, a sales "
    "role-play of up to twenty minutes, then time for your questions. "
)
# Owner 2026-11-24 (R1_AGENDA_W4): Dex read the W3 agenda flat, like a text read aloud. Of four
# clips in the production voice the owner picked the spoken wording: no colon list, "That's"
# ties the parts to the whole, and the first question is a real question ending in "?". The
# owner's durations are kept word for word; the clip was the cached (REST) line, as served.
OPEN_AGENDA_4 = (
    "The whole interview takes about thirty minutes. That's a few minutes to get to know you, a "
    "sales role-play of up to twenty minutes, and then time for your questions. "
)
OPEN_FIRST_QUESTION_4 = (
    "To start, could you tell me a bit about yourself, and any sales or customer-facing work "
    "you've done?"
)

LINES: dict[str, str] = {
    "L-OPEN": (
        "Hi {first_name}, I'm Christy, an AI interviewer from Interview Kickstart, and "
        "I'll be running your first-round interview for the Sales Program Advisor role. "
        "It takes about thirty minutes. We'll spend a few minutes getting to know you, "
        "then I'll switch into a sales role-play of up to twenty minutes where I play a "
        "prospective learner, "
        "and we'll finish with a couple of minutes for your questions. Let's start: could "
        "you walk me through your background, especially any sales or customer-facing work "
        "you've done?"
    ),
    # M032 S7C (SWEEP-35): the hello and its sound check, then the agenda (L-OPEN is the flag-off
    # line).  The hello is spoken live (it carries the name); the rest is name-free and warmed
    # first.
    "L-OPEN-HELLO": (
        "Hi {first_name}, I'm Christy, an AI interviewer from Interview Kickstart. Can you hear me "
        "okay?"
    ),
    "L-OPEN-HELLO-AGAIN": (
        "Sorry about that. Please check your speaker or headphone volume. Can you hear me now?"
    ),
    # Owner 2026-11-19 (R1_OPENING_NO_HEARING_CHECK): the hello without "Can you hear me okay?";
    # spoken live (it carries the name), then L-OPEN-AGENDA-PLAIN.
    "L-OPEN-HI": "Hi {first_name}, I'm Christy, an AI interviewer from Interview Kickstart.",
    "L-OPEN-AGENDA": OPEN_HEARD + OPEN_AGENDA + OPEN_FIRST_QUESTION,
    "L-OPEN-AGENDA-PLAIN": OPEN_PLAIN + OPEN_AGENDA + OPEN_FIRST_QUESTION,
    "L-OPEN-AGENDA-CONTINUE": OPEN_HEARD + OPEN_AGENDA + OPEN_CARRY_ON,
    # D4-BRIEF2 (R1_BRIEF_WORDING_V2): the agendas in a person's words (``WORDING_LINES``).
    "L-OPEN-AGENDA-W2": OPEN_HEARD_2 + OPEN_AGENDA_2 + OPEN_FIRST_QUESTION_2,
    "L-OPEN-AGENDA-PLAIN-W2": OPEN_PLAIN + OPEN_AGENDA_2 + OPEN_FIRST_QUESTION_2,
    "L-OPEN-AGENDA-CONTINUE-W2": OPEN_HEARD_2 + OPEN_AGENDA_2 + OPEN_CARRY_ON,
    # D5-AGENDA1 (R1_AGENDA_W3): the agenda as one sentence whose parts add up to the whole
    # (``AGENDA_W3_LINES``); the first question and the carry-on are W2's.
    "L-OPEN-AGENDA-W3": OPEN_HEARD_3 + OPEN_AGENDA_3 + OPEN_FIRST_QUESTION_2,
    "L-OPEN-AGENDA-PLAIN-W3": OPEN_PLAIN + OPEN_AGENDA_3 + OPEN_FIRST_QUESTION_2,
    "L-OPEN-AGENDA-CONTINUE-W3": OPEN_HEARD_3 + OPEN_AGENDA_3 + OPEN_CARRY_ON,
    # Owner 2026-11-24 (R1_AGENDA_W4): the agenda as spoken sentences and a real first question
    # (``AGENDA_W4_LINES``); the heard line and the carry-on are W3's.
    "L-OPEN-AGENDA-W4": OPEN_HEARD_3 + OPEN_AGENDA_4 + OPEN_FIRST_QUESTION_4,
    "L-OPEN-AGENDA-PLAIN-W4": OPEN_PLAIN + OPEN_AGENDA_4 + OPEN_FIRST_QUESTION_4,
    "L-OPEN-AGENDA-CONTINUE-W4": OPEN_HEARD_3 + OPEN_AGENDA_4 + OPEN_CARRY_ON,
    # M032 S6 item 5 and SWEEP-30: the brief, from the shared body above.
    "L-TRANSITION": BRIEF_THANKS + BRIEF_BODY,
    # M032 diagnosis 3 (D3-ICE1, R1_REACTION_VARIETY): the brief with one of three thanks in place
    # of "Thank you, {first_name}." (int-live-3 M04, terse, M07: a flat "Thank you, Alex." right
    # after a long personal story read as robotic), picked by the session's seed.  Zero latency
    # (scripted and warmed per name, like L-TRANSITION); the body is the same shared brief.
    # Review of diagnosis 3 (D3-ICE1-THANKS-CONTEXT): A is neutral (no "that's helpful", a verdict
    # on the answer), and it takes B's place when the icebreaker did not end on a real answer.
    "L-TRANSITION-THANKS-A": "Thanks, {first_name}. " + BRIEF_BODY,
    "L-TRANSITION-THANKS-B": (
        "Thanks for walking me through that, {first_name}. " + BRIEF_BODY
    ),
    "L-TRANSITION-THANKS-C": "Got it, thank you, {first_name}. " + BRIEF_BODY,
    # M032 S5 item 4: the brief after Christy's own one-sentence reaction to the last icebreaker
    # answer (R1_TRANSITION_BRIDGE, off by default).  L-TRANSITION without "Thank you,
    # {first_name}.", so it carries no candidate name and is cached once per machine.  M032 S6
    # (SWEEP-28): also the brief after a boundary turn that answered nothing (a presence check or
    # a request to repeat), which has nothing to be thanked for.
    "L-TRANSITION-BRIDGED": BRIEF_BODY,
    # D4-BRIEF2 (R1_BRIEF_WORDING_V2): every brief from the one reworded body (SWEEP-30), spoken
    # under the ids above (``WORDING_LINES``).  The re-explained replay (L-TRANSITION-AGAIN-PLAIN)
    # already ends with one "just say 'ready'" and stays as it is, so a replay is never the brief
    # word for word.
    "L-TRANSITION-W2": BRIEF_THANKS + BRIEF_BODY_2,
    "L-TRANSITION-THANKS-A-W2": "Thanks, {first_name}. " + BRIEF_BODY_2,
    "L-TRANSITION-THANKS-B-W2": "Thanks for walking me through that, {first_name}. " + BRIEF_BODY_2,
    "L-TRANSITION-THANKS-C-W2": "Got it, thank you, {first_name}. " + BRIEF_BODY_2,
    "L-TRANSITION-BRIDGED-W2": BRIEF_BODY_2,
    "L-TRANSITION-AGAIN-W2": BRIEF_AGAIN + BRIEF_SCENARIO_2,
    # M032 S6 item 4 (reverses the 2026-10-30 word-for-word replay under D-M032-4): the brief once
    # more on request, without the thanks and the lead-in, which said it as if for the first time.
    "L-TRANSITION-AGAIN": BRIEF_AGAIN + BRIEF_SCENARIO,
    # M032 S6 item 2 and SWEEP-29: the short recap (public brief fields only, about 15 s) for a
    # request for a shorter brief, a question about the role-play, or a request after the replay.
    # M032 live simulation, diagnosis 1 (CR-1): its own either/or closing question, so a candidate
    # who hears the brief, the replay and the recap never hears one sentence three times.
    "L-TRANSITION-RECAP": (
        "Of course, in short: I'll play {lead_name}, and you're the Program Advisor calling her "
        "back about the Data Science course. "
        + BRIEF_GOAL[:1].upper()
        + BRIEF_GOAL[1:]
        + ", using your preparation guide. " + RECAP_START_PROMPT
    ),
    # M032 live simulation, diagnosis 3 (D3-BRIEF1, R1_BRIEF_VARIETY): the replay re-explained in
    # other words, not the brief word for word (int-live-3 M01: "Of course, here it is again." and
    # the same 110 words), and a second recap, so a candidate who asks three times never hears one
    # text twice.  Neither opens with "Of course".  L-TRANSITION-AGAIN and L-TRANSITION-RECAP stay
    # for the flag off (and the recap is still the first one).
    "L-TRANSITION-AGAIN-PLAIN": (
        "Sure. Think of it as a real sales call. I'll play {lead_name} from {lead_city}, who "
        "filled in a form about our Data Science course, and you're the Program Advisor calling "
        "her back. Find out what she needs and help her decide to enrol, using your preparation "
        "guide. You'll have up to twenty minutes, and I'll stay in character until I say, 'Let's "
        "pause the role-play here.' Whenever you're ready, just say 'ready'."
    ),
    "L-TRANSITION-RECAP-2": (
        "No problem, the short version: you're calling {lead_first_name} back about the Data "
        "Science course she asked about. Understand what she needs and help her decide. Say "
        "'ready' when you'd like to start."
    ),
    # D3-BRIEF1: "Are you there?" seconds after a start question finished playing: "Yes, I'm here."
    # and this, never the start question again.
    "L-TRANSITION-TAKE-TIME": "Take your time, just say 'ready' when you are.",
    # M032 S6 item 3 and SWEEP-28 (one id): the answer to "Are you there?".
    "L-PRESENT": "Yes, I'm here.",
    # D4-TRANS-PRESENT1 (R1_BRIEF_VARIETY): "Yes, I'm here." and the take-time line were two
    # utterances a second apart; one now.
    "L-PRESENT-TAKE-TIME": "Yes, I'm here. Take your time, and just say 'ready' whenever you like.",
    # M032 S6 item 6: the "I'm ready" button pressed while a brief was playing; said before the
    # pickup, so the brief's either/or question does not hang unanswered.
    "L-PICKUP-BRIDGE": "Great, here she is.",
    # D4-TRANS-PRESENT1 (R1_BRIEF_VARIETY): the press is acknowledged before the pickup.
    "L-PICKUP-BRIDGE-2": "Got it, you're ready. Here's {lead_first_name}.",
    # The briefs as they were before M032 S6 (content revision 21): R1_TRANSITION_REPAIR=0 speaks
    # these in their place (``ROLLBACK_LINES``).
    "L-TRANSITION-V20": (
        "Thank you, {first_name}. We'll now move to the role-play. I'll play a prospective "
        "learner so we can evaluate how you handle a real sales call. The learner is "
        "{lead_name} from {lead_city}, who filled in a form on our website about the Data "
        "Science course a few days ago. You're the Program Advisor calling her back. The "
        "role-play runs for up to twenty minutes, and in that time your goal is to convince "
        "her: understand her needs and help her decide to enrol, as you would on a real call, "
        "using the course details from your preparation guide. I'll stay in character until I "
        "say, 'Let's pause the role-play here.' When you'd like to begin, just say 'ready' and "
        "she'll pick up. Shall we start the role-play now, or do you have any questions first?"
    ),
    "L-TRANSITION-BRIDGED-V20": (
        "We'll now move to the role-play. I'll play a prospective "
        "learner so we can evaluate how you handle a real sales call. The learner is "
        "{lead_name} from {lead_city}, who filled in a form on our website about the Data "
        "Science course a few days ago. You're the Program Advisor calling her back. The "
        "role-play runs for up to twenty minutes, and in that time your goal is to convince "
        "her: understand her needs and help her decide to enrol, as you would on a real call, "
        "using the course details from your preparation guide. I'll stay in character until I "
        "say, 'Let's pause the role-play here.' When you'd like to begin, just say 'ready' and "
        "she'll pick up. Shall we start the role-play now, or do you have any questions first?"
    ),
    "L-TRANSITION-NUDGE": "Whenever you're ready, just say ready.",
    # M032 live simulation, diagnosis 4 (D4-TRANS-Q1, R1_TRANSITION_ANSWERS): a short question about
    # the role-play gets its answer, scripted, then the start question (never the brief again).
    "L-RP-ROLES": (
        "You're the Program Advisor, and I'll be {lead_first_name}, the learner. You're calling "
        "her back."
    ),
    "L-RP-COURSE": "She asked about our Data Science course.",
    "L-RP-LENGTH": "Up to twenty minutes.",
    "L-RP-GUIDE": (
        "Use the course details and prices from your preparation guide, the way you would on a "
        "real call."
    ),
    "L-RP-GOAL": (
        "Treat it like a real call: understand what she needs and help her decide to enrol."
    ),
    "L-RP-NOTES": "Yes, of course.",
    "L-RP-STUCK": "Just carry on the way you would on a real call; I'll stay in character.",
    # Owner decision 2026-11-03 (M1): no auto-start.  L-TRANSITION-ASK ends every answer Christy
    # gives before the role-play (it travels inside her reply); the two re-asks follow candidate
    # silence; L-TRANSITION-STEER answers a question past the limit of three.
    "L-TRANSITION-ASK": "Shall we start the role-play now, or do you have another question?",
    # M032 S6 (SWEEP-32): once the brief's either/or question has been heard, the answers' start
    # question rotates through these shorter forms, so the candidate never hears the same words
    # after every answer.  Both stay either/or: a bare "yes" to them still gets the nudge.
    "L-TRANSITION-ASK-2": "Anything else, or shall we start?",
    "L-TRANSITION-ASK-3": "Any other questions, or shall we begin the role-play?",
    # M032 christy-ready (R1_START_ASK_ONCE): only the first answer ends with a start question;
    # a quiet pause after a later one gets this, once.  A yes/no question (a bare "yes" starts),
    # worded unlike the brief's, the answers' and the re-asks'.
    "L-TRANSITION-ASK-PAUSE": (
        "If that covers everything, shall we begin the role-play? Just say 'ready' whenever you "
        "like."
    ),
    "L-TRANSITION-REASK": (
        "Shall we start the role-play now? Just say 'ready' when you are, or ask me a question "
        "first if you have one."
    ),
    "L-TRANSITION-REASK-2": (
        "I'm still here whenever you're ready. Just say 'ready', or press the I'm ready button, "
        "and she'll pick up."
    ),
    "L-TRANSITION-STEER": (
        "Let's keep any other questions for the end of the interview; there'll be time for them "
        "then. Shall we start the role-play now?"
    ),
    # M032 S6 item 8: "Hello? Yes, this is X speaking." answered a question nobody had asked.
    "L-PICKUP": "Hello, {lead_first_name} speaking.",
    "L-PICKUP-V20": "Hello? Yes, this is {lead_first_name} speaking.",
    "L-TIME-CUE": "Just so you know, I've only got a couple of minutes before my next call.",
    "L-EXIT": (
        "Let's pause the role-play here. I'm stepping out of the learner's role now; this "
        "is Christy, your interviewer, again. Thank you, that's the end of the role-play."
    ),
    "L-WRAP": "Before we finish, do you have any questions about the role or the next steps?",
    # No "hiring team" here: L-CLOSE carries the one mention of who reviews the interview, so a
    # candidate who asks for feedback hears it once, not twice a few seconds apart.
    "L-NO-FEEDBACK": "I'm sorry, I can't share any feedback on how it went.",
    "L-FAQ-DEFER": "That's a good question for the hiring team; they'll follow up with you on it.",
    # M032 S3.5 and SWEEP-26 (flags R1_WRAPUP_ANSWERS and R1_WRAPUP_ONE_MENTION).  The wrap-up's
    # one invitation for another question (a tail of Christy's answer, once per session), and her
    # deflection in the wrap-up and the closing in place of L-FAQ-DEFER: L-CLOSE is the one mention
    # of the hiring team.  Both travel inside a reply stream, so neither is warmed.
    "L-WRAP-MORE": "Is there anything else you'd like to ask?",
    "L-FAQ-DEFER-WRAP": "I'm afraid that's not something I can tell you.",
    "L-CLOSE": (
        "Thank you for your time today, {first_name}. The hiring team will review your "
        "interview and get back to you. You can close this window now. Goodbye."
    ),
    # M032 S6 (SWEEP-30): in Christy's own voice, "I'm the learner ... She" mixed the two people up,
    # and it is played exactly when a candidate is confused about roles.  The first-person
    # "playing" framing of L-OPEN and the brief is kept.
    "L-ASIDE-COACH": (
        "Quick note from Christy, your interviewer: in this role-play you're the Program "
        "Advisor, and I'm playing the learner, {lead_name}, who enquired about the Data Science "
        "course; you're calling her back. Please carry on as you would on a real call."
    ),
    "L-ASIDE-COACH-V20": (
        "Quick note from Christy, your interviewer: in this role-play you're the Program "
        "Advisor and I'm the learner, {lead_name}. She enquired about the Data Science "
        "course and you're calling her back. Please carry on as you would on a real call."
    ),
    # Owner test 7f2a25e6: the candidate asked the learner to "disconnect the call".  Asked once,
    # before R = 14:00, with R paused; saying "end the interview" ends the role-play, and L-EXIT and
    # the wrap-up follow (owner decision 2026-10-29; the close L-END-CLOSE that ended the whole
    # session is gone).  Not an either/or question: a bare "yes" would not say which option was
    # meant.  The text is owner-approved and unchanged.
    "L-ASIDE-END": (
        "This is Christy, your interviewer. If you want to end the interview now, please say: end "
        "the interview. Otherwise, just carry on with {lead_name}."
    ),
    # Owner and manager decisions of 2026-11-03 (M2): leaving the role-play is the candidate's
    # choice.  From R = 14:00 the interviewer may OFFER to wrap up (R paused, at most twice, never
    # over a question or a pitch); a yes leads to L-EXIT and the wrap-up, a no gets
    # L-ASIDE-WRAP-RESUME and the role-play goes on.  Like L-ASIDE-END it is not an either/or
    # question, so a bare "yes" says which option it means.
    "L-ASIDE-WRAP": (
        "This is Christy, your interviewer, stepping in for a moment. We're well into the "
        "role-play now, so would you like to wrap it up here? If you'd rather keep going, just "
        "carry on with {lead_first_name}."
    ),
    "L-ASIDE-WRAP-RESUME": "Of course, let's keep going. {lead_first_name} is back on the line.",
    # M032 S3.3 (owner decision D-M032-2, flag R1_EARLY_CLOSE_ASIDE): the advisor closes the call in
    # role before R = 14:00 and no redirect is left, so Christy asks (R paused) instead of the
    # role-play ending without the candidate's word.  A yes ends it (L-EXIT and the wrap-up), a no
    # resumes it (L-ASIDE-WRAP-RESUME, then the learner carries on with a real point).  Below R =
    # 10:00 the variant adds that there is still time (a stop there leaves the attempt unscored).
    # Owner-approved draft wording (D-M032-4), listed for review.
    "L-ASIDE-EARLY-CLOSE": (
        "This is Christy, stepping in for a moment. It sounds like you're wrapping up the call "
        "with {lead_first_name}. You're welcome to keep going with her, or if you'd rather stop "
        "the role-play here, just say so."
    ),
    "L-ASIDE-EARLY-CLOSE-TIME": (
        "This is Christy, stepping in for a moment. It sounds like you're wrapping up the call "
        "with {lead_first_name}. We still have some time for the role-play, so you're welcome to "
        "keep going with her, or if you'd rather stop the role-play here, just say so."
    ),
    # M032 SWEEP-24 (flag R1_LATE_END_REQUEST): from R = 14:00 an explicit request to end the
    # exercise when one owed move would complete the schedule: Christy says it will stop in a
    # moment (R paused), the learner raises that one point, and the next real turn ends it.
    "L-ASIDE-LAST-POINT": (
        "This is Christy, your interviewer. Of course, we'll stop in just a moment; "
        "{lead_first_name} has one last thing she'd like to say first."
    ),
    # Simulation diagnosis 3 (the int-live-3 flow judge; new wording under D-M032-4, listed word for
    # word for owner and HR review; each behind its rollback flag).
    # D3-END1 (R1_LAST_POINT_V2): the request to stop was heard; her one statement follows and the
    # role-play ends after it by itself.
    "L-ASIDE-LAST-POINT-2": (
        "Of course, we'll stop here. {lead_first_name} just wants to add one quick thing."
    ),
    # D3-WRAP1 (R1_WRAPUP_NEXT_STEPS): "what happens next?" gets the one true answer, scripted, and
    # the close that follows it names nobody again; a feedback ask gets a refusal that is never the
    # same words twice.
    "L-WRAP-NEXT": "Next, the hiring team will review today's interview and get back to you.",
    "L-CLOSE-SHORT": (
        "Thank you for your time today, {first_name}. You can close this window now. Goodbye."
    ),
    "L-NO-FEEDBACK-2": (
        "I can't share how it went, I'm afraid. That isn't something I give during the interview."
    ),
    "L-FAQ-DEFER-WRAP-2": "That's decided after this round, so I can't say today.",
    # D3-EXIT1 (R1_FAREWELL_EXIT_V2): the advisor's goodbye ends the call, so she says a short bye
    # back (her voice, rotated), and the exit and the wrap-up invitation are one utterance that
    # keeps the brief's cue phrase.
    "L-LEARNER-BYE-1": "You too, bye!",
    "L-LEARNER-BYE-2": "Thanks, bye.",
    "L-LEARNER-BYE-3": "Okay, bye for now.",
    "L-EXIT-WRAP": (
        "Let's stop the role-play here. This is Christy again, thank you, that's the end of the "
        "role-play. Before we finish, do you have any questions about the role or the next steps?"
    ),
    # Simulation diagnosis 4 (D4-EXIT1, R1_EXIT_WRAP_V2; new wording under D-M032-4, listed word
    # for word for owner review): one utterance per way the role-play ends.  Each keeps the brief's
    # cue phrase ("Let's pause the role-play here"), names Christy once (not after an aside she
    # is already speaking in), thanks once, then asks the wrap-up question.  The farewell form
    # follows her short goodbye; the end-request form answers the candidate's own request; the
    # time form follows her L-TIME-UP; the aside form follows a yes to Christy's own question.
    "L-EXIT-WRAP-2": (
        "And let's pause the role-play here. It's Christy again, thanks for that. Before we wrap "
        "up, do you have any questions for me about the role or the next steps?"
    ),
    "L-EXIT-WRAP-END": (
        "Sure. Let's pause the role-play here. It's Christy again, thanks for that. Before we wrap "
        "up, do you have any questions for me about the role or the next steps?"
    ),
    "L-EXIT-WRAP-TIME": (
        "That's our time, so let's pause the role-play here. It's Christy again, thanks for that. "
        "Before we wrap up, do you have any questions for me about the role or the next steps?"
    ),
    "L-EXIT-WRAP-ASIDE": (
        "Okay, let's pause the role-play here. Before we wrap up, do you have any questions for me "
        "about the role or the next steps?"
    ),
    # D3-ASIDE1 (R1_END_ASIDE_V2): a yes/no question in place of L-ASIDE-END's magic phrase
    # (L-ASIDE-END is owner-approved: this rewording is for review); "confirm before ending" holds.
    "L-ASIDE-END-2": (
        "This is Christy, your interviewer. Would you like to stop the role-play here and finish "
        "the interview? Just say yes, or carry on with {lead_first_name}."
    ),
    # D3-ASIDE1 (c) (R1_FAREWELL_EXIT_V2): the early-close aside after her short goodbye.
    "L-ASIDE-EARLY-CLOSE-2": (
        "Christy here. It sounded like that was the end of your call with {lead_first_name}. "
        "Shall we stop the role-play there, or would you like to keep going?"
    ),
    # M032 S3.4 (owner decision D-M032-3, flag R1_ABUSE_HANGUP): abuse aimed at the learner.  She
    # ends the call in character in one line (her voice), then Christy asks (R paused); a yes ends
    # the role-play, a no resumes it (L-ASIDE-WRAP-RESUME) with her cool.  Scoring is unchanged.
    "L-LEARNER-HANGUP": "I don't think I want to continue this call. Goodbye.",
    "L-ASIDE-HANGUP": (
        "{lead_first_name} has ended the call. Shall we pause the role-play here and move on?"
    ),
    # M032 live simulation, diagnosis 5 (D5-ASIDE-WRAP2, R1_WRAP_OFFER_VARIANT): a second offer
    # said L-ASIDE-WRAP word for word ("feels scripted").  Like L-ASIDE-WRAP it is not an either/or
    # question, so a bare "yes" still means wrap up and is answered the same way.
    "L-ASIDE-WRAP-AGAIN": (
        "Christy again, just checking in. Would you like to wrap up the role-play here? If not, "
        "just carry on with {lead_first_name}."
    ),
    # M2: the end of the role-play's time (R = 20:00, or its S cap) is never abrupt: after the
    # 17:00 time cue, the learner closes in role with this line, and then L-EXIT follows.
    "L-TIME-UP": "I'm sorry, I really have to go now. Thank you for your time.",
    # M032 SWEEP-20 (flag R1_PROBE_FIRST): an early farewell before she knows the price or the
    # time the course takes is stopped with the probe that is due, never "$9,000 is a lot".  In the
    # learner's voice; they deliver nothing graded (the owed move stays owed).
    "L-REDIRECT-PRICE": "Oh wait, before you go... what would the course cost me?",
    "L-REDIRECT-TIME": "Oh wait, before you go... how much time would this take each week?",
    # M032 SWEEP-33 (flag R1_FLOOR_YIELD): the advisor asks for the floor ("Can I talk?", "Let me
    # finish."), so she yields in a few words and makes no point.  The apologetic pair when the
    # request cut her line (or her reply never got out), the plain pair otherwise; rotated.  In the
    # learner's voice; they deliver nothing graded (the owed move stays owed).  New wording under
    # D-M032-4, listed for review.
    "L-LEARNER-YIELD-SORRY": "Sorry, go ahead.",
    "L-LEARNER-YIELD-SORRY-2": "Oh, sorry. Go on.",
    "L-LEARNER-YIELD": "Sure, go ahead.",
    "L-LEARNER-YIELD-2": "Of course, go on.",
    "L-MUTE": (
        "This is Christy. It looks like your microphone may be muted. Please unmute when "
        "you're ready."
    ),
    # M032 S7C (SWEEP-36, R1_MUTE_ASIDE_V2; pattern P62): the mute aside by phase, neither with
    # "ready" in it (b419d478: "Please unmute when you're ready." was answered "I am ready", and in
    # the transition that is a start).  In the role-play Christy names herself, because her voice
    # takes the learner's place; in her own phases she does not introduce herself again.  L-MUTE is
    # the flag-off line, unchanged.
    "L-MUTE-RP": (
        "This is Christy, your interviewer. Your microphone seems to be muted. Please unmute it so "
        "we can carry on."
    ),
    "L-MUTE-IV": "Your microphone seems to be muted. Please unmute it so I can hear you.",
    "L-SIL-IB": "Are you still with me, {first_name}?",
    # M032 live simulation, diagnosis 4 (D4-SIL-IB1, R1_SIL_IB_RESTATE): the first silence after an
    # open icebreaker question restates what she asked (per plan objective); "Are you still with
    # me?" waits for a second silence.
    "L-SIL-IB-I1": (
        "No rush. I was asking about your background, especially any sales or customer-facing "
        "work."
    ),
    "L-SIL-IB-I2": "No rush. I was asking what a typical day looks like in your sales work.",
    "L-SIL-IB-I3": "No rush. I was asking what draws you to this role.",
    "L-SIL-IB-I4": "No rush. I was asking about a moment with a customer that you're proud of.",
    # M032 S7C (SWEEP-34, R1_NO_AUDIO_LADDER; pattern P25): a candidate who was never heard at all
    # (no final, no speech) is told Christy cannot hear them, not "Are you still with me?" and "we
    # seem to have lost the connection".  Hedged: in every observed case the fault was likely on our
    # side, and it promises nothing about the attempt (the web card says the interview is complete).
    "L-SIL-NOAUDIO": (
        "I can't hear anything from you yet. If you're speaking, please check that your microphone "
        "is switched on and selected."
    ),
    "L-SIL-END-NOAUDIO": (
        "I still can't hear you, so I'll have to stop here for now. The hiring team will be in "
        "touch. Goodbye."
    ),
    "L-SIL-RP1": "Hello? Are you still there?",
    "L-SIL-RP2": (
        "This is Christy, your interviewer. It sounds like we may have lost you. I'll wait "
        "a few more seconds."
    ),
    "L-SIL-END": (
        "I'm going to end the interview here as we seem to have lost the connection. The "
        "hiring team will be in touch. Goodbye."
    ),
    "L-REJOIN": "Welcome back, {first_name}. Let's pick up where we left off.",
    "L-REJOIN-RP": "The learner is back on the line.",
    "L-SYSTEM-STOP": (
        "I'm sorry, {first_name}, we need to stop here because of a technical problem on "
        "our side. This won't count against you, and the hiring team will send you a new "
        "link. Goodbye."
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED, default off): the lines a Google Meet session speaks in
    # place of nine browser lines (``MEET_LINES``, ``meet_line_id``).  The three openings add the
    # recording disclosure, and the sound check's hello-again repeats it with the AI disclosure
    # (the candidate said they could not hear the hello that carried them); the other five drop
    # the button, link and window wording, because a Meet candidate never sees our page.  The
    # browser texts above are unchanged.
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-OPEN with the recording disclosure.
    "L-OPEN-MEET": (
        "Hi {first_name}, I'm Christy, an AI interviewer from Interview Kickstart, and "
        "I'll be running your first-round interview for the Sales Program Advisor role. "
        "Just so you know, this call is recorded. "
        "It takes about thirty minutes. We'll spend a few minutes getting to know you, "
        "then I'll switch into a sales role-play of up to twenty minutes where I play a "
        "prospective learner, "
        "and we'll finish with a couple of minutes for your questions. Let's start: could "
        "you walk me through your background, especially any sales or customer-facing work "
        "you've done?"
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-OPEN-HELLO with the recording disclosure.
    "L-OPEN-HELLO-MEET": (
        "Hi {first_name}, I'm Christy, an AI interviewer from Interview Kickstart. Just so you "
        "know, this call is recorded. Can you hear me okay?"
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-OPEN-HI with the recording disclosure.
    "L-OPEN-HI-MEET": (
        "Hi {first_name}, I'm Christy, an AI interviewer from Interview Kickstart. Just so you "
        "know, this call is recorded."
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-OPEN-HELLO-AGAIN repeating the AI and recording
    # disclosure, persona-neutral and name-free like the browser line.
    "L-OPEN-HELLO-AGAIN-MEET": (
        "Sorry about that. Please check your speaker or headphone volume. Just so you know, I'm "
        "an AI interviewer and this call is recorded. Can you hear me now?"
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-TRANSITION-REASK-2 without the I'm ready button.
    "L-TRANSITION-REASK-2-MEET": (
        "I'm still here whenever you're ready. Just say 'ready', and she'll pick up."
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-SYSTEM-STOP without the new link.
    "L-SYSTEM-STOP-MEET": (
        "I'm sorry, {first_name}, we need to stop here because of a technical problem on "
        "our side. This won't count against you, and the hiring team will be in touch to "
        "arrange a new time. Goodbye."
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-CLOSE without the window.
    "L-CLOSE-MEET": (
        "Thank you for your time today, {first_name}. The hiring team will review your "
        "interview and get back to you. You can leave the call now. Goodbye."
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-CLOSE-SHORT without the window.
    "L-CLOSE-SHORT-MEET": (
        "Thank you for your time today, {first_name}. You can leave the call now. Goodbye."
    ),
    # M034 S08 (R1_MEET_VOICE_ENABLED): L-SIL-NOAUDIO names the Google Meet mute.
    "L-SIL-NOAUDIO-MEET": (
        "I can't hear anything from you yet. If you're speaking, please check that you're not "
        "muted in Google Meet."
    ),
    "L-FILLER": "Let me think about that for a second.",
    "L-FILLER-INTERVIEWER": "Let me think about that for a second.",
    "L-FILLER-LEARNER": "One second...",
    # M032 S6 (SWEEP-28): Christy's scripted reply to "Can you give me a minute?" in the
    # getting-to-know-you part (R1_ICEBREAKER_REPAIR); it is not counted as an answer.
    "L-IB-HOLD": "Of course, take a moment. I'm here when you're ready.",
    # Owner 2026-11-24 (R1_SPOKEN_LINES; content revision 54): "dont make it to open wording only.
    # apply this fix for all scripted line as all of the scripted ones are sounding the same way".
    # The W4 agenda's spoken style for every scripted line that still read like written text:
    # short sentences with one idea each, no colon lists, semicolons or asides, and a question only
    # as the last thing said.  Spoken in place of the id ``active_line_id`` picks today
    # (``SPOKEN_LINES``); each keeps its base's facts, placeholders, cue phrases and answer kind,
    # and the ids above keep their texts for the rollback.
    "L-TRANSITION-SP": BRIEF_THANKS + BRIEF_BODY_SP,
    "L-TRANSITION-THANKS-A-SP": "Thanks, {first_name}. " + BRIEF_BODY_SP,
    "L-TRANSITION-THANKS-B-SP": (
        "Thanks for walking me through that, {first_name}. " + BRIEF_BODY_SP
    ),
    "L-TRANSITION-THANKS-C-SP": "Got it, thank you, {first_name}. " + BRIEF_BODY_SP,
    "L-TRANSITION-BRIDGED-SP": BRIEF_BODY_SP,
    "L-TRANSITION-AGAIN-SP": BRIEF_AGAIN + BRIEF_SCENARIO_SP,
    "L-TRANSITION-AGAIN-PLAIN-SP": (
        "Sure. Think of it as a real sales call. I'll play {lead_name} from {lead_city}. She "
        "filled in a form about our Data Science course, and you're the Program Advisor calling "
        "her back. Find out what she needs, and help her decide to enrol. Use your preparation "
        "guide. You'll have up to twenty minutes. I'll stay in character until I say, 'Let's "
        "pause the role-play here.' Whenever you're ready, just say 'ready'."
    ),
    # Still the recap's either/or question (CR-1), and well under 0.6 of the brief's words.
    "L-TRANSITION-RECAP-SP": (
        "Of course. In short, I'll play {lead_name}. You're the Program Advisor, calling her back "
        "about the Data Science course. "
        + BRIEF_GOAL[:1].upper()
        + BRIEF_GOAL[1:]
        + ", using your preparation guide. " + RECAP_START_PROMPT
    ),
    "L-TRANSITION-RECAP-2-SP": (
        "No problem, here's the short version. You're calling {lead_first_name} back about the "
        "Data Science course she asked about. Understand what she needs and help her decide. Say "
        "'ready' when you'd like to start."
    ),
    "L-RP-GOAL-SP": (
        "Treat it like a real call. Understand what she needs, and help her decide to enrol."
    ),
    "L-RP-STUCK-SP": "Just carry on the way you would on a real call. I'll stay in character.",
    # Yes/no start questions (a bare "yes" starts): the instruction first, the question last, and
    # no "whenever you like" before a question about starting (review of revision 54: D4-BRIEF2's
    # instruction-then-a-question-that-ignores-it shape).
    "L-TRANSITION-ASK-PAUSE-SP": (
        "If that covers everything, just say 'ready'. Shall we begin the role-play?"
    ),
    "L-TRANSITION-REASK-SP": (
        "Just say 'ready', or ask me a question first. Shall we start the role-play?"
    ),
    "L-TRANSITION-STEER-SP": (
        "Let's keep any other questions for the end of the interview. There'll be time for them "
        "then. Shall we start the role-play now?"
    ),
    # The first sentence is still EXIT_CUE.
    "L-EXIT-SP": (
        "Let's pause the role-play here. I'm stepping out of the learner's role now. This is "
        "Christy, your interviewer, again. Thank you, that's the end of the role-play."
    ),
    "L-ASIDE-COACH-SP": (
        "Quick note from Christy, your interviewer. In this role-play, you're the Program Advisor. "
        "I'm playing the learner, {lead_name}, who enquired about the Data Science course. You're "
        "calling her back. Please carry on as you would on a real call."
    ),
    # A settled bare "yes" stops (L-ASIDE-END-2) or wraps up (the offers), so that yes/no
    # question is now the last thing said; carrying on with the learner is still the other answer.
    "L-ASIDE-END-2-SP": (
        "This is Christy, your interviewer. If you want to keep going, just carry on with "
        "{lead_first_name}. Would you like to stop the role-play here and finish the interview?"
    ),
    "L-ASIDE-WRAP-SP": (
        "This is Christy, your interviewer, stepping in for a moment. We're well into the "
        "role-play now. If you want to keep going, just carry on with {lead_first_name}. Would "
        "you like to wrap it up here?"
    ),
    "L-ASIDE-WRAP-AGAIN-SP": (
        "Christy again, just checking in. If you'd like to keep going, just carry on with "
        "{lead_first_name}. Would you like to wrap up the role-play here?"
    ),
    # Either/or, like L-ASIDE-EARLY-CLOSE-2: the engine reads a bare "yes" to the early-close
    # question as unclear (review S3R-2) and puts the choice again, so it must offer both.  Stop
    # comes first, as in L-ASIDE-EARLY-CLOSE-2: the engine reads a bare "No." as "keep going"
    # (``declines_wrap_offer``, then L-ASIDE-WRAP-RESUME), so "no" must mean "don't stop".
    "L-ASIDE-EARLY-CLOSE-SP": (
        "This is Christy, stepping in for a moment. It sounds like you're wrapping up the call "
        "with {lead_first_name}. Would you like to stop the role-play here, or keep going with "
        "her?"
    ),
    "L-ASIDE-EARLY-CLOSE-TIME-SP": (
        "This is Christy, stepping in for a moment. It sounds like you're wrapping up the call "
        "with {lead_first_name}. We still have some time for the role-play. Would you like to "
        "stop the role-play here, or keep going with her?"
    ),
}

# Owner 2026-12-03 (R1_NO_SAY_READY): "the bot says when you are ready, say I am ready ... that
# kind of makes the bot more botty".  No line tells the candidate to say a trigger word any more:
# each line below that did gets a "-NR" twin in which only that instruction is reworded, in plain
# spoken English (the I'm ready button may still be named: it is real UI).  A spoken "ready" and
# the button still start the role-play exactly as before; the session reads natural starts too.
# Each twin keeps its line's start-question kind (``r1_session._START_QUESTION_OF_LINE``): the
# briefs' either/or question still asks about questions ("Any questions before we start, or shall
# we begin?"), the pause prompt and the re-ask still end on a yes/no start question, and the rest
# still ask no question.  The twins live in their own table, so ``LINES`` (and with it the flag-off
# texts, the provisional ``r1_lines`` copy and the staged script overrides) is unchanged.
BRIEF_START_PROMPT_NR = "Shall we start the role-play now, or do you have any questions first?"
BRIEF_START_PROMPT_NR_2 = "Any questions before we start, or shall we begin?"
_BRIEF_START_V20 = "When you'd like to begin, just say 'ready' and she'll pick up. "
_REASK_2_NR = (
    "I'm still here whenever you're ready. Just tell me when you'd like to begin, or press the "
    "I'm ready button, and she'll pick up."
)
# (the id whose text is spoken today, the instruction in it, what it becomes)
_NO_SAY_READY_SWAPS: tuple[tuple[str, str, str], ...] = (
    *(
        (line_id, BRIEF_START_PROMPT, BRIEF_START_PROMPT_NR)
        for line_id in (
            "L-TRANSITION", "L-TRANSITION-THANKS-A", "L-TRANSITION-THANKS-B",
            "L-TRANSITION-THANKS-C", "L-TRANSITION-BRIDGED", "L-TRANSITION-AGAIN",
        )
    ),
    *(
        (line_id, BRIEF_START_PROMPT_2, BRIEF_START_PROMPT_NR_2)
        for line_id in (
            "L-TRANSITION-W2", "L-TRANSITION-THANKS-A-W2", "L-TRANSITION-THANKS-B-W2",
            "L-TRANSITION-THANKS-C-W2", "L-TRANSITION-BRIDGED-W2", "L-TRANSITION-AGAIN-W2",
        )
    ),
    *(
        (line_id, BRIEF_START_PROMPT_SP, BRIEF_START_PROMPT_NR_2)
        for line_id in (
            "L-TRANSITION-SP", "L-TRANSITION-THANKS-A-SP", "L-TRANSITION-THANKS-B-SP",
            "L-TRANSITION-THANKS-C-SP", "L-TRANSITION-BRIDGED-SP", "L-TRANSITION-AGAIN-SP",
        )
    ),
    ("L-TRANSITION-V20", _BRIEF_START_V20, ""),
    ("L-TRANSITION-BRIDGED-V20", _BRIEF_START_V20, ""),
    (
        "L-TRANSITION-AGAIN-PLAIN",
        "Whenever you're ready, just say 'ready'.",
        "Just let me know when you'd like to begin.",
    ),
    (
        "L-TRANSITION-AGAIN-PLAIN-SP",
        "Whenever you're ready, just say 'ready'.",
        "Just let me know when you'd like to begin.",
    ),
    (
        "L-TRANSITION-RECAP-2",
        "Say 'ready' when you'd like to start.",
        "Just let me know when you'd like to start.",
    ),
    (
        "L-TRANSITION-RECAP-2-SP",
        "Say 'ready' when you'd like to start.",
        "Just let me know when you'd like to start.",
    ),
    (
        "L-TRANSITION-TAKE-TIME",
        "Take your time, just say 'ready' when you are.",
        "Take your time, and let me know when you'd like to begin.",
    ),
    (
        "L-PRESENT-TAKE-TIME",
        "Take your time, and just say 'ready' whenever you like.",
        "Take your time, and let me know whenever you'd like to begin.",
    ),
    (
        "L-TRANSITION-NUDGE",
        "Whenever you're ready, just say ready.",
        "Take your time. Tell me when you'd like to begin.",
    ),
    (
        "L-TRANSITION-ASK-PAUSE",
        "shall we begin the role-play? Just say 'ready' whenever you like.",
        "shall we begin the role-play?",
    ),
    (
        "L-TRANSITION-ASK-PAUSE-SP",
        "If that covers everything, just say 'ready'. Shall we begin the role-play?",
        "Shall we begin the role-play?",
    ),
    (
        "L-TRANSITION-REASK",
        "Shall we start the role-play now? Just say 'ready' when you are, or ask me a question "
        "first if you have one.",
        "If you have a question, just ask. Otherwise, shall we start the role-play now?",
    ),
    (
        "L-TRANSITION-REASK-SP",
        "Just say 'ready', or ask me a question first. Shall we start the role-play?",
        "If you'd like to ask me something first, go ahead. Otherwise, shall we start the "
        "role-play?",
    ),
    (
        "L-TRANSITION-REASK-2",
        "I'm still here whenever you're ready. Just say 'ready', or press the I'm ready button, "
        "and she'll pick up.",
        _REASK_2_NR,
    ),
    # M034 S08's Meet text (no button), applied after ``meet_line_id``.
    (
        "L-TRANSITION-REASK-2-MEET",
        "Just say 'ready', and she'll pick up.",
        "Just tell me when you'd like to begin, and she'll pick up.",
    ),
)


def _no_say_ready_texts() -> dict[str, str]:
    """The "-NR" twins: each source text with its one instruction reworded, nothing else."""
    texts: dict[str, str] = {}
    for line_id, old, new in _NO_SAY_READY_SWAPS:
        source = LINES[line_id]
        if source.count(old) != 1:
            raise ValueError(f"R1_NO_SAY_READY: {line_id} does not hold its instruction once")
        texts[f"{line_id}-NR"] = source.replace(old, new)
    return texts


NO_SAY_READY_TEXTS: dict[str, str] = _no_say_ready_texts()
# The id whose "-NR" twin is spoken while ``R1_NO_SAY_READY`` is on.  Applied by the session after
# ``active_line_id`` and ``meet_line_id`` (``say_ready_free_id``), so every older flag still picks
# which text is reworded, a Google Meet round gets the button-free twin, and markers, the warm-up
# order, start questions and the transcript keep the caller's id.  No value is a key.
NO_SAY_READY_LINES: dict[str, str] = {
    line_id: f"{line_id}-NR" for line_id, _, _ in _NO_SAY_READY_SWAPS
}

# Owner 2026-12-04 (R1_MOCK_CALL_WORDING): "in the R1 interview, we not need to use the term role
# play here. We needed to use the term mock call."  Every line the interviewer speaks with the
# exercise's name in it gets a "-MC" twin that calls it "the mock call" ("sales role-play" too:
# "Next, let's do a mock call."), and nothing else in the line changes.  The twins live in their
# own table, made from ``LINES`` and the "-NR" twins, so ``LINES`` (the flag-off texts, the
# provisional ``r1_lines`` copy and the staged script overrides) is unchanged.
MOCK_CALL_TERM = "mock call"
# The exit cue in the new wording (``EXIT_CUE`` stays the flag-off cue; the guard reads both).
EXIT_CUE_MOCK_CALL = "Let's pause the mock call here."
# The exercise's name as a whole word: "role-play", "role play", "roleplay", their plurals, and
# "sales role-play".  Never inside another word ("parole", "role-playing", "START_ROLEPLAY").
_ROLE_PLAY_TERM_RE = re.compile(r"\b(?:sales )?role[- ]?play(s)?\b", re.IGNORECASE)


def _mock_call_term(match: re.Match[str]) -> str:
    """One name of the exercise as "mock call", keeping its plural and its case."""
    found = match.group(0)
    term = MOCK_CALL_TERM + ("s" if match.group(1) else "")
    if found.isupper():
        return term.upper()
    return term[:1].upper() + term[1:] if found[:1].isupper() else term


def mock_call_wording(text: str) -> str:
    """``text`` with every name of the exercise said as "mock call" ("a sales role-play" -> "a
    mock call", "the role-play" -> "the mock call", "Role-plays" -> "Mock calls"); nothing else
    changes, and a word that only contains one ("role-playing") is left as it is."""
    return _ROLE_PLAY_TERM_RE.sub(_mock_call_term, text)


def names_role_play(text: str) -> bool:
    """``text`` names the exercise the old way (what ``mock_call_wording`` rewrites)."""
    return _ROLE_PLAY_TERM_RE.search(text) is not None


def _mock_call_texts() -> dict[str, str]:
    """The "-MC" twins: every line and "-NR" twin that names the exercise, in the new wording."""
    texts: dict[str, str] = {}
    for line_id, source in (*LINES.items(), *NO_SAY_READY_TEXTS.items()):
        if names_role_play(source):
            texts[f"{line_id}-MC"] = mock_call_wording(source)
    return texts


MOCK_CALL_TEXTS: dict[str, str] = _mock_call_texts()
# The id whose "-MC" twin is spoken while ``R1_MOCK_CALL_WORDING`` is on.  Applied by the session
# after ``say_ready_free_id`` (``mock_call_id``), so every older flag still picks which text is
# reworded and a "-NR" twin gets its own "-MC" twin; markers, the warm-up order, start questions and
# the transcript keep the caller's id.  No value is a key.
MOCK_CALL_LINES: dict[str, str] = {
    twin[: -len("-MC")]: twin for twin in MOCK_CALL_TEXTS
}

# Owner 2026-11-19, R1_INTERVIEWER_DEX: swap the name in each Christy line.
# No line has an interviewer pronoun; placeholders remain unchanged.
DEX_LINES: dict[str, str] = {
    line_id: text.replace(INTERVIEWER_NAME, INTERVIEWER_NAME_DEX)
    for line_id, text in LINES.items() if INTERVIEWER_NAME in text
}
# Owner 2026-11-27, R1_INTERVIEWER_LEXY: the same lines with Lexy's name.  Lexy is she/her, as
# Christy was, and no line has an interviewer pronoun anyway (each "she"/"her" is the learner's),
# so the name is the only change; placeholders remain unchanged.
LEXY_LINES: dict[str, str] = {
    line_id: text.replace(INTERVIEWER_NAME, INTERVIEWER_NAME_LEXY)
    for line_id, text in LINES.items() if INTERVIEWER_NAME in text
}
# The ids of the lines that name the interviewer: the keys of both maps above.
NAMED_LINE_IDS = frozenset(DEX_LINES)

# M032 S6: ``R1_TRANSITION_REPAIR=0`` (the rollback) speaks each of these lines as it was before
# S6, under its old text's id.  ``active_line_id`` is the one place that choice is made: the
# session's ``render_line`` and the role-play engine's coach aside both go through it, so the warm
# order, the cache and the transcript all follow the flag together.
ROLLBACK_LINES = {
    "L-TRANSITION": "L-TRANSITION-V20",
    "L-TRANSITION-BRIDGED": "L-TRANSITION-BRIDGED-V20",
    "L-PICKUP": "L-PICKUP-V20",
    "L-ASIDE-COACH": "L-ASIDE-COACH-V20",
}
_OFF_VALUES = frozenset({"0", "off", "false", "no"})


def transition_repair_enabled() -> bool:
    """``R1_TRANSITION_REPAIR`` (default on): M032 S6's brief and transition repair.

    The reworded brief and its replay and recap, the wider brief request, the presence answer,
    the rotated start question, the pickup bridge and line, and the coach aside's wording.  Read
    at use.  Rollback: ``fly secrets set R1_TRANSITION_REPAIR=0 -a project-hello-voice`` gives back
    content revision 21's lines and routing exactly.
    """
    return (os.getenv("R1_TRANSITION_REPAIR") or "1").strip().lower() not in _OFF_VALUES


def brief_variety_enabled() -> bool:
    """``R1_BRIEF_VARIETY`` (default on, only with ``R1_TRANSITION_REPAIR``; M032 diagnosis 3,
    D3-BRIEF1): the replay is re-explained (L-TRANSITION-AGAIN-PLAIN), the recaps rotate
    (L-TRANSITION-RECAP, then L-TRANSITION-RECAP-2), a repeat request after a recap gets the next
    recap, a presence check just after a start question gets L-TRANSITION-TAKE-TIME, and a brief
    request past every budget never gets a line it already heard.  Read at use.  Rollback:
    ``fly secrets set R1_BRIEF_VARIETY=0 -a project-hello-voice`` (content revision 28's lines and
    routing exactly).
    """
    return transition_repair_enabled() and (
        (os.getenv("R1_BRIEF_VARIETY") or "1").strip().lower() not in _OFF_VALUES
    )


def transition_presence_v2_enabled() -> bool:
    """``R1_TRANSITION_PRESENCE_V2`` (default on, only with ``R1_BRIEF_VARIETY``; M032 diagnosis 4,
    D4-TRANS-PRESENT1, given its own flag by the review of diagnosis 4, NO-ISOLATED-ROLLBACK): a
    presence check just after a start question gets ONE utterance (L-PRESENT-TAKE-TIME), and the
    pickup bridge says the press was heard (L-PICKUP-BRIDGE-2).  Read at use.  Rollback: ``fly
    secrets set R1_TRANSITION_PRESENCE_V2=0 -a project-hello-voice`` (revision 30's "Yes, I'm
    here." with L-TRANSITION-TAKE-TIME, and L-PICKUP-BRIDGE; the rest of the variety stays on).
    """
    return brief_variety_enabled() and (
        (os.getenv("R1_TRANSITION_PRESENCE_V2") or "1").strip().lower() not in _OFF_VALUES
    )


# D4-BRIEF2 (``R1_BRIEF_WORDING_V2``): the ids whose reworded text is spoken while the flag is on.
# The agendas follow the flag alone; the briefs need ``R1_TRANSITION_REPAIR`` too (their body is the
# repaired one).  Markers, the warm-up, the cache and the transcript keep the left-hand ids.
WORDING_LINES = {
    "L-OPEN-AGENDA": "L-OPEN-AGENDA-W2",
    "L-OPEN-AGENDA-PLAIN": "L-OPEN-AGENDA-PLAIN-W2",
    "L-OPEN-AGENDA-CONTINUE": "L-OPEN-AGENDA-CONTINUE-W2",
    "L-TRANSITION": "L-TRANSITION-W2",
    "L-TRANSITION-THANKS-A": "L-TRANSITION-THANKS-A-W2",
    "L-TRANSITION-THANKS-B": "L-TRANSITION-THANKS-B-W2",
    "L-TRANSITION-THANKS-C": "L-TRANSITION-THANKS-C-W2",
    "L-TRANSITION-BRIDGED": "L-TRANSITION-BRIDGED-W2",
    "L-TRANSITION-AGAIN": "L-TRANSITION-AGAIN-W2",
}
_OPENING_WORDING = frozenset({"L-OPEN-AGENDA", "L-OPEN-AGENDA-PLAIN", "L-OPEN-AGENDA-CONTINUE"})
# D5-AGENDA1 (``R1_AGENDA_W3``, only with ``R1_BRIEF_WORDING_V2``): the agendas' third wording.
AGENDA_W3_LINES = {
    "L-OPEN-AGENDA": "L-OPEN-AGENDA-W3",
    "L-OPEN-AGENDA-PLAIN": "L-OPEN-AGENDA-PLAIN-W3",
    "L-OPEN-AGENDA-CONTINUE": "L-OPEN-AGENDA-CONTINUE-W3",
}
# Owner 2026-11-24 (``R1_AGENDA_W4``, only with ``R1_AGENDA_W3``): the agendas' fourth wording.
AGENDA_W4_LINES = {
    "L-OPEN-AGENDA": "L-OPEN-AGENDA-W4",
    "L-OPEN-AGENDA-PLAIN": "L-OPEN-AGENDA-PLAIN-W4",
    "L-OPEN-AGENDA-CONTINUE": "L-OPEN-AGENDA-CONTINUE-W4",
}
# D4-TRANS-PRESENT1 (``R1_TRANSITION_PRESENCE_V2``): the pickup bridge that hears the press.
VARIETY_LINES = {"L-PICKUP-BRIDGE": "L-PICKUP-BRIDGE-2"}
# Owner 2026-11-24 (``R1_SPOKEN_LINES``): the spoken text of each id that ``active_line_id``
# selects today, applied AFTER that selection, so every older rollback flag still speaks its own
# text, and the flag off speaks revision 53's texts byte for byte.  Markers, the warm-up order,
# start questions and the transcript keep the caller's id; each -SP text keeps its base's
# placeholders, so ``is_candidate_free`` of the caller stays right for the text it renders.  No
# value is a key (nothing chains), and neither side is in ``MEET_LINES``.  Nothing mutates it.
SPOKEN_LINES: dict[str, str] = {
    "L-TRANSITION-W2": "L-TRANSITION-SP",
    "L-TRANSITION-THANKS-A-W2": "L-TRANSITION-THANKS-A-SP",
    "L-TRANSITION-THANKS-B-W2": "L-TRANSITION-THANKS-B-SP",
    "L-TRANSITION-THANKS-C-W2": "L-TRANSITION-THANKS-C-SP",
    "L-TRANSITION-BRIDGED-W2": "L-TRANSITION-BRIDGED-SP",
    "L-TRANSITION-AGAIN-W2": "L-TRANSITION-AGAIN-SP",
    "L-TRANSITION-AGAIN-PLAIN": "L-TRANSITION-AGAIN-PLAIN-SP",
    "L-TRANSITION-RECAP": "L-TRANSITION-RECAP-SP",
    "L-TRANSITION-RECAP-2": "L-TRANSITION-RECAP-2-SP",
    "L-RP-GOAL": "L-RP-GOAL-SP",
    "L-RP-STUCK": "L-RP-STUCK-SP",
    "L-TRANSITION-ASK-PAUSE": "L-TRANSITION-ASK-PAUSE-SP",
    "L-TRANSITION-REASK": "L-TRANSITION-REASK-SP",
    "L-TRANSITION-STEER": "L-TRANSITION-STEER-SP",
    "L-EXIT": "L-EXIT-SP",
    "L-ASIDE-COACH": "L-ASIDE-COACH-SP",
    "L-ASIDE-END-2": "L-ASIDE-END-2-SP",
    "L-ASIDE-WRAP": "L-ASIDE-WRAP-SP",
    "L-ASIDE-WRAP-AGAIN": "L-ASIDE-WRAP-AGAIN-SP",
    "L-ASIDE-EARLY-CLOSE": "L-ASIDE-EARLY-CLOSE-SP",
    "L-ASIDE-EARLY-CLOSE-TIME": "L-ASIDE-EARLY-CLOSE-TIME-SP",
}
# M034 S08 (``R1_MEET_VOICE_ENABLED``, default off): the ids whose Meet text a Google Meet session
# speaks.  Applied by the session after ``active_line_id``; markers, the warm-up, the cache and the
# transcript keep the left-hand ids.  Keys and values are disjoint from the six maps above, so
# ``active_line_id`` never remaps either side, and no value is itself a key.  Nothing mutates it.
MEET_LINES: dict[str, str] = {
    "L-OPEN": "L-OPEN-MEET",
    "L-OPEN-HELLO": "L-OPEN-HELLO-MEET",
    "L-OPEN-HI": "L-OPEN-HI-MEET",
    "L-OPEN-HELLO-AGAIN": "L-OPEN-HELLO-AGAIN-MEET",
    "L-TRANSITION-REASK-2": "L-TRANSITION-REASK-2-MEET",
    "L-SYSTEM-STOP": "L-SYSTEM-STOP-MEET",
    "L-CLOSE": "L-CLOSE-MEET",
    "L-CLOSE-SHORT": "L-CLOSE-SHORT-MEET",
    "L-SIL-NOAUDIO": "L-SIL-NOAUDIO-MEET",
}


def meet_line_id(line_id: str) -> str:
    """The id whose text a Google Meet session speaks for ``line_id``; applied by the session
    after ``active_line_id``.  An id without a Meet variant is returned unchanged."""
    return MEET_LINES.get(line_id, line_id)


def no_say_ready_enabled() -> bool:
    """``R1_NO_SAY_READY`` (default on; owner 2026-12-03): no scripted line tells the candidate to
    say the word "ready" (``NO_SAY_READY_LINES``); every line asks or invites in plain words, and
    each keeps its start-question kind.  Read at use.  Off speaks content revision 55's texts byte
    for byte.  Rollback: ``fly secrets set R1_NO_SAY_READY=0 -a project-hello-voice``.
    """
    return (os.getenv("R1_NO_SAY_READY") or "1").strip().lower() not in _OFF_VALUES


def say_ready_free_id(line_id: str) -> str:
    """The id whose text is spoken for an id ``active_line_id`` (and, in a Google Meet round,
    ``meet_line_id``) already chose: its "-NR" twin while ``R1_NO_SAY_READY`` is on, else itself.
    """
    if no_say_ready_enabled():
        return NO_SAY_READY_LINES.get(line_id, line_id)
    return line_id


def mock_call_wording_enabled() -> bool:
    """``R1_MOCK_CALL_WORDING`` (default on; owner 2026-12-04): the interviewer calls the exercise
    "the mock call", never "the role-play": every scripted line that names it (``MOCK_CALL_LINES``),
    her prompts, and her model replies (a last rewrite of what she says).  Legacy flow only.  Read
    at use.  Off speaks content revision 65's texts and prompts byte for byte.  Rollback:
    ``fly secrets set R1_MOCK_CALL_WORDING=0 -a project-hello-voice``.
    """
    return (os.getenv("R1_MOCK_CALL_WORDING") or "1").strip().lower() not in _OFF_VALUES


def mock_call_id(line_id: str) -> str:
    """The id whose text is spoken for an id ``say_ready_free_id`` already chose: its "-MC" twin
    while ``R1_MOCK_CALL_WORDING`` is on, else itself."""
    if mock_call_wording_enabled():
        return MOCK_CALL_LINES.get(line_id, line_id)
    return line_id


def brief_wording_v2_enabled() -> bool:
    """``R1_BRIEF_WORDING_V2`` (default on; M032 diagnosis 4, D4-BRIEF2): the opening agenda and
    every brief in a person's words (``WORDING_LINES``), with the same facts and the same consent
    rules.  Read at use.  Rollback: ``fly secrets set R1_BRIEF_WORDING_V2=0 -a project-hello-voice``
    (content revision 30's agenda and brief texts exactly).
    """
    return (os.getenv("R1_BRIEF_WORDING_V2") or "1").strip().lower() not in _OFF_VALUES


def wrap_offer_variant_enabled() -> bool:
    """``R1_WRAP_OFFER_VARIANT`` (default on; M032 diagnosis 5, D5-ASIDE-WRAP2): every offer to wrap
    up after the first in a session is L-ASIDE-WRAP-AGAIN, never L-ASIDE-WRAP word for word; the
    answer is handled exactly as before.  Read at use.  Rollback: ``fly secrets set
    R1_WRAP_OFFER_VARIANT=0 -a project-hello-voice`` (L-ASIDE-WRAP for every offer).
    """
    return (os.getenv("R1_WRAP_OFFER_VARIANT") or "1").strip().lower() not in _OFF_VALUES


def interviewer_dex_enabled() -> bool:
    """``R1_INTERVIEWER_DEX`` (default on; owner 2026-11-19): the R1 interviewer is no longer
    Christy.  It is Dex, a male interviewer, or Lexy while ``R1_INTERVIEWER_LEXY`` is on (the
    default since 2026-11-27; ``interviewer_persona``).  The name is spoken in every line that
    names the interviewer (``DEX_LINES``, ``LEXY_LINES``), and the interviewer's voice and wording
    read the same flags.  Read at use.  Off gives back content revision 46's Christy lines exactly,
    whatever ``R1_INTERVIEWER_LEXY`` says.  Rollback to Christy:
    ``fly secrets set R1_INTERVIEWER_DEX=0 -a project-hello-voice``.
    """
    return (os.getenv("R1_INTERVIEWER_DEX") or "1").strip().lower() not in _OFF_VALUES


def interviewer_lexy_enabled() -> bool:
    """``R1_INTERVIEWER_LEXY`` (default on, only with ``R1_INTERVIEWER_DEX``; owner 2026-11-27):
    the R1 interviewer is Lexy, a female interviewer (she/her), in place of Dex.  Her name is
    spoken in every line that names the interviewer (``LEXY_LINES``), every prompt names her, and
    the default interviewer voice is ``simran_en_conversation`` (``r1_tts``; owner 2026-11-30,
    ``roopa_en_conversational`` before): the name and the
    voice always switch together.  Read at use.  Off gives back Dex (content revision 54's lines,
    prompts and ``deven_en_conversation`` voice) byte for byte.  Rollback to Dex:
    ``fly secrets set R1_INTERVIEWER_LEXY=0 -a project-hello-voice``.
    """
    return interviewer_dex_enabled() and (
        (os.getenv("R1_INTERVIEWER_LEXY") or "1").strip().lower() not in _OFF_VALUES
    )


def interviewer_persona() -> str:
    """The active interviewer: ``PERSONA_LEXY`` (the default), ``PERSONA_DEX``
    (``R1_INTERVIEWER_LEXY=0``) or ``PERSONA_CHRISTY`` (``R1_INTERVIEWER_DEX=0``, whatever
    ``R1_INTERVIEWER_LEXY`` says)."""
    if not interviewer_dex_enabled():
        return PERSONA_CHRISTY
    return PERSONA_LEXY if interviewer_lexy_enabled() else PERSONA_DEX


_PERSONA_NAMES = {
    PERSONA_CHRISTY: INTERVIEWER_NAME,
    PERSONA_DEX: INTERVIEWER_NAME_DEX,
    PERSONA_LEXY: INTERVIEWER_NAME_LEXY,
}
_PERSONA_LINES = {PERSONA_DEX: DEX_LINES, PERSONA_LEXY: LEXY_LINES}


def interviewer_name() -> str:
    """Return the active interviewer name."""
    return _PERSONA_NAMES[interviewer_persona()]


def interviewer_pronouns() -> tuple[str, str, str]:
    """Return subject, object and possessive pronouns for the active interviewer."""
    return ("he", "him", "his") if interviewer_persona() == PERSONA_DEX else ("she", "her", "her")


def persona_text(line_id: str) -> str:
    """Return the active persona's text for a reviewed line (a "-NR" twin included; none of them
    names the interviewer).  A "-MC" twin gets the active name the way ``DEX_LINES`` and
    ``LEXY_LINES`` give it to its source (the name swapped and nothing else)."""
    if line_id in MOCK_CALL_TEXTS:
        text = MOCK_CALL_TEXTS[line_id]
        name = interviewer_name()
        return text if name == INTERVIEWER_NAME else text.replace(INTERVIEWER_NAME, name)
    named = _PERSONA_LINES.get(interviewer_persona())
    if named is not None and line_id in named:
        return named[line_id]
    if line_id in NO_SAY_READY_TEXTS:
        return NO_SAY_READY_TEXTS[line_id]
    return LINES[line_id]


def agenda_w3_enabled() -> bool:
    """``R1_AGENDA_W3`` (default on, only with ``R1_BRIEF_WORDING_V2``; M032 diagnosis 5,
    D5-AGENDA1): the opening agenda says the parts make up the whole in one sentence ("The whole
    interview takes about thirty minutes: a few minutes to get to know you, a sales role-play of up
    to twenty minutes, then time for your questions."), after "Lovely, thanks.".  Read at use.
    Rollback: ``fly secrets set R1_AGENDA_W3=0 -a project-hello-voice`` (revision 32's W2 agenda).
    """
    return brief_wording_v2_enabled() and (
        (os.getenv("R1_AGENDA_W3") or "1").strip().lower() not in _OFF_VALUES
    )


def agenda_w4_enabled() -> bool:
    """``R1_AGENDA_W4`` (default on, only with ``R1_AGENDA_W3``; owner 2026-11-24): the opening
    agenda in spoken sentences ("The whole interview takes about thirty minutes. That's a few
    minutes to get to know you, a sales role-play of up to twenty minutes, and then time for your
    questions.") and a first question that ends in "?".  The owner picked it by ear from four
    clips in Dex's production voice.  Read at use.  Rollback:
    ``fly secrets set R1_AGENDA_W4=0 -a project-hello-voice`` (revision 50's W3 agenda).
    """
    return agenda_w3_enabled() and (
        (os.getenv("R1_AGENDA_W4") or "1").strip().lower() not in _OFF_VALUES
    )


def spoken_lines_enabled() -> bool:
    """``R1_SPOKEN_LINES`` (default on; owner 2026-11-24): every scripted line in the W4 agenda's
    spoken style ("apply this fix for all scripted line as all of the scripted ones are sounding
    the same way"): the briefs, the replay and recaps, the start prompts, two field answers, the
    coach, end, wrap and early-close asides and the exit line (``SPOKEN_LINES``), with the same
    facts, placeholders, cue phrases and consent rules.  Read at use.  Off speaks content revision
    53's texts byte for byte.  Rollback:
    ``fly secrets set R1_SPOKEN_LINES=0 -a project-hello-voice``.
    """
    return (os.getenv("R1_SPOKEN_LINES") or "1").strip().lower() not in _OFF_VALUES


def transition_answers_enabled() -> bool:
    """``R1_TRANSITION_ANSWERS`` (default on, only with ``R1_TRANSITION_REPAIR``; M032 diagnosis 4,
    D4-TRANS-Q1): a short question about the role-play (who is who, which course, how long, prices,
    the goal, notes, getting stuck) gets its own scripted answer (L-RP-*) and the start question,
    never the brief again, and never counts toward the steer; the transition note no longer gives a
    phrase to copy; a turn that asks nothing never hears the hiring-team deflection; and "happy to
    go over ..." is said once a session.  Read at use.  Rollback: ``fly secrets set
    R1_TRANSITION_ANSWERS=0 -a project-hello-voice`` (content revision 30's transition exactly).
    """
    return transition_repair_enabled() and (
        (os.getenv("R1_TRANSITION_ANSWERS") or "1").strip().lower() not in _OFF_VALUES
    )


def active_line_id(line_id: str) -> str:
    """The id whose text is spoken for ``line_id`` now (``ROLLBACK_LINES`` while S6 is off, the
    reworded agenda and brief while ``R1_BRIEF_WORDING_V2`` is on, and the varied pickup bridge
    while ``R1_TRANSITION_PRESENCE_V2`` is), then its spoken text while ``R1_SPOKEN_LINES`` is on
    (``SPOKEN_LINES``, applied after that choice, so each older rollback keeps its own text)."""
    chosen = _selected_line_id(line_id)
    if spoken_lines_enabled():
        return SPOKEN_LINES.get(chosen, chosen)  # owner 2026-11-24
    return chosen


def _selected_line_id(line_id: str) -> str:
    """``active_line_id`` before the spoken lines: the routing of content revision 53."""
    if line_id in ROLLBACK_LINES and not transition_repair_enabled():
        return ROLLBACK_LINES[line_id]
    if line_id in AGENDA_W4_LINES and agenda_w4_enabled():
        return AGENDA_W4_LINES[line_id]  # owner 2026-11-24
    if line_id in AGENDA_W3_LINES and agenda_w3_enabled():
        return AGENDA_W3_LINES[line_id]  # D5-AGENDA1
    if line_id in WORDING_LINES and brief_wording_v2_enabled():
        if line_id in _OPENING_WORDING or transition_repair_enabled():
            return WORDING_LINES[line_id]
    if line_id in VARIETY_LINES and transition_presence_v2_enabled():
        return VARIETY_LINES[line_id]
    return line_id


# The learner's thinking filler rotates through three variants so a slow model never makes the
# learner say the same words twice in a row.  The first is ``L-FILLER-LEARNER``; the rotation
# starts at a point derived from the attempt id (``r1_text.pick_variant``).
LEARNER_FILLER_VARIANTS: tuple[str, ...] = (
    LINES["L-FILLER-LEARNER"],
    "Let me think for a second...",
    "Give me a moment...",
)
# When every variant above was already played, the filler is this one-word hum: under four words,
# so it is never a repeat in the sense of ``r1_text.repeat_kind`` (R1-Q round 1).
LEARNER_FILLER_SHORT = "One moment..."

# The exit line's first sentence is the cue the LLM must never imitate (``r1_guard``).
EXIT_CUE = "Let's pause the role-play here."
_NAME = re.compile(r"^[A-Za-z '-]{1,24}$")
# The placeholder the API sends for a name it could not use (``r1.ts``: "there").
PLACEHOLDER_NAME = "there"
# The ``{first_name}`` slot with the comma that leads into it: ", {first_name}" or " {first_name}".
_NAME_SLOT = re.compile(r",? \{first_name\}")
_FORMATTER = string.Formatter()


def safe_first_name(value: object) -> str:
    """A short display-safe first name, or the neutral greeting "there"."""
    name = str(value or "").strip()
    return name if _NAME.fullmatch(name) else PLACEHOLDER_NAME


def known_first_name(value: object) -> str:
    """The candidate's display-safe first name, or "" when the name is UNKNOWN.

    Unknown is an empty value, a value ``safe_first_name`` rejects, the API's placeholder
    "there" (any case), and a name with fewer than two letters (an initial is not a name to
    greet someone by).  ``line`` renders an unknown name by dropping the slot, never by
    speaking "there" into it.
    """
    name = str(value or "").strip()
    if not _NAME.fullmatch(name) or name.lower() == PLACEHOLDER_NAME:
        return ""
    return name if sum(char.isalpha() for char in name) >= 2 else ""


# A spoken self-introduction: "my name is X" and "my name's X" anywhere, "myself X" as the opener of
# a sentence ("I taught myself Python" is not one) and "this is X" as the opener of the turn
# ("this is Salesforce" mid-answer is not one), each after an optional greeting.  The name must
# start with a capital letter as the speech-to-text wrote it ("my name is not on it" and "this is
# great" are not names) and is letters only.
_HELLO = r"hi|hello|hey|" + INTERVIEWER_ADDRESS_ALT + r"|good (?:morning|afternoon|evening)"
_FILLER = r"yeah|yes|yep|so|um|uh|well|okay|ok|sure|alright"
_NAME_TAIL = r"\s+([A-Z][A-Za-z]{1,23})(?![A-Za-z0-9'-])"
_SPOKEN_NAME = (
    re.compile(r"(?i:\bmy name(?: is|'s|\u2019s))" + _NAME_TAIL),
    re.compile(
        r"(?:^|[.!?]\s+)(?i:(?:(?:" + _HELLO + "|" + _FILLER + r")[\s,.!-]*)*myself)" + _NAME_TAIL
    ),
    re.compile(r"^(?i:(?:(?:" + _HELLO + r")[\s,.!-]*)*this is)" + _NAME_TAIL),
)
# Capitalised words that follow those openers without being a name.
_NOT_A_NAME = frozenset(
    {
        "a", "an", "the", "and", "but", "or", "so", "um", "uh", "from", "not", "very", "really",
        "basically", "currently", "working", "just", "also", "actually", "honestly", "quite",
        "pretty", "sort", "kind", "one", "first", "new", "good", "great", "nice", "fine", "okay",
        "interesting", "important", "awesome", "amazing", "yes", "no", "sir", "madam", "maam",
        "my", "our", "your", "his", "her", "it", "its", "in", "on", "at", "to", "for", "with",
        "what", "why", "how", "when", "who", "which", "where", "that", "this", "there", "here",
        *INTERVIEWER_ADDRESS_NAMES, "interviewer", "interview", "kickstart",
    }
)
SPOKEN_NAME_MIN_LETTERS = 2
SPOKEN_NAME_MAX_LETTERS = 24


def spoken_first_name(text: object) -> str:
    """The first name a candidate introduced themselves with in ``text``, or "".

    Narrow on purpose: a wrong name spoken back to the candidate is worse than none.  Only the
    forms in ``_SPOKEN_NAME`` count, the first match wins, and a word from ``_NOT_A_NAME`` is
    skipped.  The result is letters only, 2 to 24 of them, in capital-then-lower case.
    """
    raw = str(text or "")
    for pattern in _SPOKEN_NAME:
        for match in pattern.finditer(raw):
            word = match.group(1)
            if word.lower() in _NOT_A_NAME:
                continue
            if not SPOKEN_NAME_MIN_LETTERS <= len(word) <= SPOKEN_NAME_MAX_LETTERS:
                continue
            name = word[:1].upper() + word[1:].lower()
            if known_first_name(name):
                return name
    return ""


def placeholders(line_id: str) -> frozenset[str]:
    """The placeholder names a line uses."""
    return frozenset(
        field for _, field, _, _ in _FORMATTER.parse(persona_text(line_id)) if field
    )


def is_candidate_free(line_id: str) -> bool:
    """True when the line carries no candidate PII, so it may be cached across sessions."""
    return "first_name" not in placeholders(line_id)


NAME_FREE_LINES = tuple(line_id for line_id in LINES if not placeholders(line_id))
CANDIDATE_FREE_LINES = tuple(line_id for line_id in LINES if is_candidate_free(line_id))


def line(line_id: str, *, staged: bool = False, **values: Any) -> str:
    """Render a reviewed line.  ``first_name`` is sanitised; unknown ids raise KeyError.

    The active interviewer persona supplies the spoken name.

    An unknown first name (``known_first_name`` is "": empty, rejected, or the placeholder
    "there") is not spoken: the slot is deleted with its comma, so "Thank you, {first_name}.
    We'll" reads "Thank you. We'll" and "Are you still with me, {first_name}?" reads "Are you
    still with me?".

    Persona placeholders must be supplied (``**persona.line_values``); a missing one is a
    programming error and raises KeyError rather than speaking a literal ``{lead_name}``.
    """
    text = persona_text(line_id)
    if staged:
        from r1_staged_content import staged_script_text
        text = staged_script_text(line_id, text)
    needed = placeholders(line_id)
    fields: dict[str, str] = {}
    if "first_name" in needed:
        first_name = known_first_name(values.get("first_name"))
        if first_name:
            fields["first_name"] = first_name
        else:
            text = _NAME_SLOT.sub("", text)
    for name in needed - {"first_name"}:
        fields[name] = str(values[name])
    return text.format(**fields)


def filler_line(voice: str) -> str:
    """The thinking filler for the interviewer or the learner voice (the first variant)."""
    return LINES["L-FILLER-LEARNER" if voice == "learner" else "L-FILLER-INTERVIEWER"]


def line_sha256(text: str) -> str:
    """Cache key for a synthesised line: the digest of its exact rendered text."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# --------------------------------------------------------------------------------------------------
# Design v2 packet A2 (owner 2026-12-18): Lexy's identity lines and the opening's small talk and
# read-aloud.  Frozen, code-built sentences only (never model text).  They live OUTSIDE ``LINES`` so
# the pinned line fixtures and the line cache are unchanged; ``r1_identity_episode`` and the opening
# speak them with ``_say_text`` and the markers below.

#: V8: first lines, repeats and thanks per kind (round-robin per kind, never the same
#: twice in a row)
IDENTITY_LINES: dict[str, dict[str, tuple[str, ...]]] = {
    "face": {
        "first": (
            "Sorry to cut in. The person on camera looks different from before. Is that still you?",
            "Quick check: I'm seeing a different face on camera. Can you confirm it's you?",
        ),
        "repeat": (
            (
                "I'm still seeing a different person on camera. Could the person I started with "
                "come back in view?"
            ),
            "It still doesn't look like the same person on camera. Can you check that for me?",
        ),
    },
    "voice": {
        "first": (
            "Sorry to cut in. I'm hearing a different voice. Can you confirm it's you speaking?",
            "Quick check: that voice sounds different from earlier. Is that you?",
        ),
        "repeat": (
            (
                "I'm still hearing a different voice. Can you confirm you're the only one "
                "answering?"
            ),
            "That voice still sounds different to me. Can you confirm it's you answering?",
        ),
    },
    "lips": {
        "first": (
            (
                "Quick check: I can hear speech, but your lips don't seem to be moving. Is someone "
                "else speaking?"
            ),
            (
                "Sorry to cut in. I'm hearing an answer, but it doesn't look like you're the one "
                "talking. Is that you?"
            ),
        ),
        "repeat": (
            (
                "I'm still hearing speech while your lips aren't moving. Can you confirm you're "
                "the only one answering?"
            ),
            (
                "I still can't see your lips moving with the answer. Can you confirm it's you "
                "speaking?"
            ),
        ),
    },
    "multi": {
        "first": (
            (
                "Sorry to cut in. I'm seeing and hearing someone different from before. Can you "
                "confirm it's you?"
            ),
        ),
    },
}
IDENTITY_ACK_LINES: tuple[str, ...] = (
    "Thanks, that's sorted. Let's carry on.",
    "Thank you, all good now.",
    "Thanks, looks fine now.",
)
#: V9: the mock-call frame around every identity line in the role-play (one utterance)
IDENTITY_FRAME_OPEN: tuple[str, ...] = (
    "Stepping out of the call for a second:",
    "Quick check before we go on:",
)
IDENTITY_FRAME_CLOSE: tuple[str, ...] = ("Back to it.", "Let's carry on.")
IDENTITY_MARKER = "L-IDENT-"

#: O3-O4: the small talk
SMALL_TALK_MARKER = "L-OPEN-SMALLTALK"
SMALL_TALK_QUESTIONS: tuple[str, ...] = ("How are you doing today?", "How's your day going so far?")
SMALL_TALK_NEGATIVE_WORDS: tuple[str, ...] = (
    "not good", "not great", "unwell", "sick", "tired", "bad day", "stressed", "theek nahi",
    "acha nahi",
)
SMALL_TALK_SORRY = "Sorry to hear that. I hope the day gets better."
SMALL_TALK_ACKS: tuple[str, ...] = (
    "Glad to hear it.",
    "Good to hear.",
    "Nice, thanks for sharing.",
)
SMALL_TALK_ACK_MARKER = "L-OPEN-SMALLTALK-ACK"

#: O6-O8: the read-aloud (the passages are ``READ_TEXTS``; parity fixture
#: tests/fixtures/r1_read_texts.json)
READ_MARKER = "L-OPEN-READ"
READ_REQUEST = (
    "Before we start, I'd like to get used to your voice so I can recognise you during the call. "
    "Could you read the short text on my tile out loud?"
)
READ_FALLBACK = "No problem. I'll say two short sentences; just repeat each one after me."
READ_THANKS = "Thank you, that's perfect."
READ_THANKS_SHORT = "Thanks."
READ_TEXTS: dict[str, str] = {
    "p1": (
        "Most mornings start the same way. I make a cup of tea, check the weather, and plan the day"
        " "
        "ahead. When it rains, the traffic is slow, so I leave a little earlier. On weekends I like"
        " to "
        "cook something new, call my family, and take a long walk in the evening. It is simple, but"
        " it "
        "keeps me steady."
    ),
    "p2": (
        "The market near my home opens early. By seven, the stalls are full of fresh vegetables, "
        "bright fruit, and flowers. I like to walk slowly, compare prices, and talk to the sellers "
        "I "
        "know. A short list helps me avoid buying too much. On the way back, I stop for a hot drink"
        " and "
        "watch the street wake up."
    ),
    "p3": (
        "Learning a new skill takes patience. At first every step feels slow, and small mistakes "
        "are "
        "common. With a little practice each day, things begin to feel natural. I keep short notes,"
        " "
        "review them at night, and try again the next morning. Progress is rarely fast, but it adds"
        " up "
        "over a few weeks."
    ),
    "p4": (
        "A good weekend trip needs very little planning. Pick a place a few hours away, pack light,"
        " and "
        "leave early to beat the traffic. Try the local food, walk around without a fixed plan, and"
        " "
        "talk to people you meet. Even two days away can feel like a real break from the usual "
        "routine."
    ),
}


def read_text_id(session_id: str) -> str:
    """O6: ``p<k>``, k = (first byte of sha256(session id) mod 4) + 1."""
    digest = hashlib.sha256(str(session_id).encode("utf-8")).digest()
    return f"p{digest[0] % 4 + 1}"


def read_sentences(text_id: str) -> tuple[str, str]:
    """O8: the first two sentences of a passage (the spoken fallback)."""
    parts = re.split(r"(?<=[.!?])\s+", READ_TEXTS[text_id].strip())
    return parts[0], parts[1]
