"""Separate staged content namespace, independent of environment and the engine.

S02 pins only the profile/schema foundations. Subsequent slices author facts,
hints, prompts and lines here, bumping this revision without editing legacy
LINES/PLAN collections or the exact-text audio-cache key algorithm.
"""
from dataclasses import asdict
from r1_stages import STAGED_TIMING, STAGES, CALL_MAP_SCHEMA, CALL_MAP_EVENT_KINDS

STAGED_CONTENT_REVISION = 56
LEGACY_BASE_SHA256 = '40f8e71a6675dcc240264f64c4b6c66c89a41bf33e479f427c773f86920e97bc'


def staged_manifest() -> dict:
    return {
        'revision': STAGED_CONTENT_REVISION,
        'mode': 'staged_v1',
        'legacy_base_sha256': LEGACY_BASE_SHA256,
        'timing': asdict(STAGED_TIMING),
        'stages': [asdict(stage) for stage in STAGES],
        'call_map_schema': CALL_MAP_SCHEMA,
        'event_kinds': list(CALL_MAP_EVENT_KINDS),
    }
