"""Atomic phone-only Bulbul profiles, with no provider or persona mutation.

Construction is not a streaming health check: the pinned plugin skips speaker
validation for bulbul:v4-flash, so the local allowlist below is the only
pre-audio check. A known-v3 fallback blocks release. In-band faults (cold
socket, 429, invalid voice, socket death, frame-before-output stall) are NOT
retried here; they propagate from the ordinary SDK stream to the exchange
recovery controller.

M036 S02 INTEGRATION POINT: S02's bounded recovery controller owns in-band TTS
failure handling (one attempt plus bounded fault handling, first-audio watchdog
4.0 s). This module deliberately adds no timers, retries or watchdog state.
"""
from __future__ import annotations

import math
import os
from typing import Any


V4_MODEL = "bulbul:v4-flash"
DEFAULT_V4_VOICE = "simran_en_conversation"
# Deliberately narrow, independently owned phone allowlist: female English
# voices used by the release rehearsal (owner default, the two comparison
# voices, and simran_en_customer, the Simran v4 id already proven in live R1
# use, so a rehearsal failure of the default is a config switch, not a code
# change). Every id is server-listed for bulbul:v4-flash. A new id is a
# reviewed code change: the plugin does not validate v4 speakers and a wrong
# one is dead air on every line.
V4_VOICES = frozenset({
    DEFAULT_V4_VOICE, "simran_en_customer", "roopa_en_conversational",
    "zarina_en_conversation",
})
# Qualified rollback baseline: the deployed phone v3 voice and tuning.
V3_MODEL = "bulbul:v3"
V3_VOICE = "simran"
V3_TEMPERATURE = 1.0
# The existing synthesis rate; the SIP leg resamples to narrowband downstream.
SAMPLE_RATE = 22050
# The v4 profile's own speaking rate (lane D, 2026-11-29). At the v3 pace
# (1.0) bulbul:v4-flash over the live WebSocket path read the Legal opener in
# 12.9 s against 8.75 s for today's v3 Simran (rig: 12.6 s vs 9.0 s; calls
# ~19% longer). Six probe lines at 1.2 total +3.7% of the v3 time, Legal
# opener +3%, and the checking STT read all six back word-exact. Pace parity
# with today's bot is the default; the owner chose the voice, not a slower one.
DEFAULT_V4_PACE = 1.2


def v4_pace_setting() -> float:
    """PHONE_BULBUL_V4_PACE, read only for the v4 profile. Unset: the default.

    Anything that is not a finite number in [0.5, 2.0] (empty, a word, a
    comma decimal) is returned as NaN, so `build_phone_tts` treats it like an
    invalid voice: one known v3 rollback and a release-blocking diagnostic,
    never a silently different rate.
    """
    raw = os.getenv("PHONE_BULBUL_V4_PACE")
    if raw is None:
        return DEFAULT_V4_PACE
    try:
        value = float(raw.strip())
    except ValueError:
        return float("nan")
    return value if math.isfinite(value) and 0.5 <= value <= 2.0 else float("nan")


def _emit(diagnostic: Any, status: str, **identity: str) -> None:
    if diagnostic is not None:
        try:
            diagnostic(status, **identity)
        except Exception:
            # Never emit arbitrary exception/provider/configuration content.
            pass


def _identity(model: str, voice: str, pace: float) -> dict:
    # Content-free live-profile identity: model and voice come only from the
    # fixed constants/allowlist above (never a raw env value); pace is a
    # bounded finite number rendered as a short safe identifier.
    return {"model": model, "schema": voice, "phase": f"pace_{float(pace):.2f}"}


def profile_logger(log: Any) -> Any:
    """Diagnostic sink for build_phone_tts: release blocks log at warn level.

    Any `release_blocked_*` row is a release failure: bundle qualification
    must fail when it sees one (or `phone_tts_release_blocked=True`).
    `selected_v4` stays info and carries the live model/voice/pace identity,
    so an operator can tell which allowlisted voice is speaking after a
    secret change.
    """
    def diagnostic(status: str, **identity: str) -> None:
        emit = log.warn if status.startswith("release_blocked") else log.info
        emit("unknown_event", error_type="phone_tts_profile",
             error_category=status, **identity)
    return diagnostic


def _mark(result: Any, profile: str, blocked: bool) -> Any:
    # Text-free provenance on the provider instance; never changes delivery.
    try:
        result.phone_tts_profile = profile
        result.phone_tts_release_blocked = blocked
    except (AttributeError, TypeError):
        pass
    return result


def build_phone_tts(provider: Any, *, enabled: bool, model: str, speaker: str,
                    pace: float, temperature: float, diagnostic: Any = None,
                    v4_pace: Any = None, **kwargs: Any) -> Any:
    """OFF forwards legacy kwargs; ON resolves one whole profile before TTS.

    Exactly one ordinary TTS is returned. A failed v4 constructor gets one known
    v3/Simran construction attempt, never a mixture of old and new voice fields.
    No stream retries, subclassing, global options or SDK tables are installed.
    ``pace`` is the v3 rate (and the rollback's); ``v4_pace``, when given, is
    the v4 profile's own rate (lane D). Not given: v4 uses ``pace`` as before.
    """
    if not enabled:
        return provider.TTS(model=model, speaker=speaker, pace=pace,
                            temperature=temperature, **kwargs)

    voice = os.getenv("PHONE_BULBUL_V4_VOICE", DEFAULT_V4_VOICE).strip()
    valid_pace = (type(pace) in (int, float) and math.isfinite(pace)
                  and 0.5 <= pace <= 2.0)
    selected_pace = pace if v4_pace is None else v4_pace
    valid_v4_pace = (type(selected_pace) in (int, float) and math.isfinite(selected_pace)
                     and 0.5 <= selected_pace <= 2.0)
    # Atomic rollback uses qualified tuning, not stale model/voice/temperature
    # overrides. Both profiles retain the existing synthesis-to-SIP audio path.
    rollback = dict(kwargs, model=V3_MODEL, speaker=V3_VOICE,
                    target_language_code="en-IN", speech_sample_rate=SAMPLE_RATE,
                    num_channels=1, pace=pace if valid_pace else 1.0,
                    temperature=V3_TEMPERATURE)
    status = "release_blocked_invalid_profile"
    if voice in V4_VOICES and valid_v4_pace:
        # No temperature: the pinned plugin sends it only for v3/v3-beta, and
        # passing it would make the v4 profile look tuned when it is not.
        selected = dict(kwargs, model=V4_MODEL, speaker=voice,
                        target_language_code="en-IN", speech_sample_rate=SAMPLE_RATE,
                        num_channels=1, pace=selected_pace)
        try:
            result = provider.TTS(**selected)
        except Exception:
            status = "release_blocked_constructor"
        else:
            _emit(diagnostic, "selected_v4", **_identity(V4_MODEL, voice, selected_pace))
            return _mark(result, "v4", False)

    _emit(diagnostic, status, **_identity(V3_MODEL, V3_VOICE, rollback["pace"]))
    try:
        result = provider.TTS(**rollback)
    except Exception:
        _emit(diagnostic, "release_blocked_fallback")
        raise RuntimeError("phone TTS release blocked: known v3 profile unavailable") from None
    return _mark(result, "v3_fallback", True)
