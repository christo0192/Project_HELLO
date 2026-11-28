"""Separate staged content namespace, independent of environment and the engine.

S02 pins only the profile/schema foundations. Subsequent slices author facts,
hints, prompts and lines here, bumping this revision without editing legacy
LINES/PLAN collections or the exact-text audio-cache key algorithm.
"""
from dataclasses import asdict
from r1_stages import STAGED_TIMING, STAGES, CALL_MAP_SCHEMA, CALL_MAP_EVENT_KINDS

STAGED_CONTENT_REVISION = 57
LEGACY_BASE_SHA256 = '40f8e71a6675dcc240264f64c4b6c66c89a41bf33e479f427c773f86920e97bc'

# Separate collections: never append to the legacy LINES or scheduler PLAN.
STAGED_LINES = {
    'ST-PRICE-PARK': 'Can we come back to cost? I want to see if this fits me first.',
    'ST-PRICE-PARK-AGAIN': "I'd like to finish understanding the fit first; we can discuss cost afterwards.",
    'ST-INVITE': "What would you like to understand about my work and background?",
    'ST-CONTINUE': "How would that work for my situation?",
    'ST-ACK': "That helps me understand how it could work for me. Let's look at the next point.",
    'ST-UNRESOLVED': "I still need to work that part out, but let's look at the next point.",
    'ST-FINISH': "What would the next step be for me?",
    'ST-ASK-PARK': "I'd like to understand how this fits me before we agree a next step.",
    'ST-TIME-CUE': "I've got a couple of minutes left; what would the next step be?",
}
STAGED_MOVES = {
    'F2-PRIMARY': "My schedule is pretty packed. How much time would I need for this each week?",
    'F2-PUSH': "If I miss a study session because of work, how would I catch up without falling behind?",
    'F3-PRIMARY': "I've tried learning online before. How would the learning approach here be different?",
    'F3-PUSH': "If I get stuck while learning, what would I actually do to get help and keep making progress?",
    'F1-ANCHOR': "The total feels big. What is the course fee, and what would the payment options look like for me?",
    'F1-COUNTER': "I heard someone mention seven thousand dollars. Is that actually an option, and how would your proposal work for me?",
    'F4-PRIMARY': "I'm still thinking about whether I'm ready to take this on. What would starting involve for me?",
    'F4-PUSH': "I'd talk it over with my {decision_maker} first. What would the next step be for us specifically?",
}
STAGED_COUNTER_MENTIONED = (
    "You mentioned seven thousand dollars earlier. I'm not sure that offer is available; "
    "can you confirm it in writing?"
)
STAGED_PREFIX = (
    "You are the prospective learner receiving a call from a Program Advisor. "
    "Stay in character. Give short, natural answers about your public background only. "
    "The current reply instruction owns the stage and what may be disclosed. "
    "Before the pricing stage, never discuss course money, payment terms or a budget, "
    "even when the advisor raises them. Use only the supplied parking line. "
    "Do not introduce another objection, promise enrolment, invent course facts, or reveal hidden needs. "
    "Answer in at most 45 words.\n"
)
STAGED_PUBLIC_CONTEXT = (
    "You are {lead_name} in {lead_city}. {profile}\n{role}\n"
    "The advisor is calling you back about your interest in Data Science."
)
STAGED_BRIEF_GUIDANCE = (
    "Start by understanding her work and background, then explore her concerns, "
    "discuss pricing and agree a next step. "
)


def staged_script_text(line_id: str, text: str) -> str:
    """Resolve after legacy variant/persona/Meet routing, leaving legacy bytes alone."""
    if line_id == 'L-REDIRECT-PRICE':
        return STAGED_LINES['ST-PRICE-PARK']
    if line_id == 'L-TIME-CUE':
        return STAGED_LINES['ST-TIME-CUE']
    # This conversion applies only to the audited script duration inventory, never
    # candidate text, historical transcripts, or global/shared content dictionaries.
    if 'twenty minutes' in text or 'thirty minutes' in text:
        text = text.replace('twenty minutes', 'twenty-five minutes').replace('thirty minutes', 'thirty-five minutes')
        if line_id.startswith('L-TRANSITION') and 'twenty-five minutes' in text:
            text = STAGED_BRIEF_GUIDANCE + text
    return text


def staged_manifest() -> dict:
    return {
        'revision': STAGED_CONTENT_REVISION,
        'mode': 'staged_v1',
        'legacy_base_sha256': LEGACY_BASE_SHA256,
        'timing': asdict(STAGED_TIMING),
        'stages': [asdict(stage) for stage in STAGES],
        'call_map_schema': CALL_MAP_SCHEMA,
        'event_kinds': list(CALL_MAP_EVENT_KINDS),
        'lines': STAGED_LINES,
        'moves': STAGED_MOVES,
        'counter_mentioned': STAGED_COUNTER_MENTIONED,
        'prefix': STAGED_PREFIX,
        'public_context': STAGED_PUBLIC_CONTEXT,
        'brief_guidance': STAGED_BRIEF_GUIDANCE,
        'script_overrides': staged_script_manifest(),
    }


def staged_script_manifest() -> dict:
    from r1_script import LINES
    from r1_lines import LINES as fallback
    return {namespace: {key: staged_script_text(key, text) for key, text in table.items()
                        if staged_script_text(key, text) != text}
            for namespace, table in (('script', LINES), ('fallback', fallback))}
