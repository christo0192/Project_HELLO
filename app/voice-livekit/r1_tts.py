"""R1 text-to-speech seams (plan 5.15): the early-flush node and the Sarvam voice settings.

The mechanism this exists for (livekit-agents 1.6.4, verified against the installed source):

* ``sarvam.TTS`` reports ``capabilities.streaming=True``, so the SDK's default ``tts_node``
  pushes the text stream straight into a ``sarvam.SynthesizeStream``.
* That stream runs its own sentence tokenizer, which emits a sentence to the Sarvam socket only
  once the NEXT sentence has begun or the input has ended (it cannot tell that the last
  sentence in its buffer is finished).  The R1 output guard already releases a sentence only
  after the next one has begun (``StreamGuard.feed``), so without help the first sentence of a
  reply waits for the end of the whole generation before any audio is requested.  That gap is
  the roughly 2.9 s the phone lane measured (``phone.py``, ``phone_tts_flush_min_chars``).
* ``end_input`` flushes the tokenizer.  So the first speakable fragment is synthesised ALONE
  (its own downstream call, ended at once) and the rest of the reply goes to ONE further call:
  at most two downstream syntheses per reply, never one per sentence.

This is the phone lane's first-fragment idea, copied and not imported (R1 never imports
``phone``), with the three differences R1's text needs:

* a boundary only counts when whitespace (or the end of the text) follows it, so the comma in
  "$9,000", the point in "3.5 years" and the dots of "e.g." never split a number or a word;
* a fragment is never cut inside a word: the length cap backs off to the last space, and
  where no cut leaves a natural fragment the text simply goes on to the next boundary;
* text is never dropped or reordered: the concatenation of everything handed downstream equals
  the input.

A fragment must contain a letter (Sarvam rejects a letter-free text with a 400), and a short
leading filler ("Mm,") merges forward into the first real clause, because Sarvam re-primes its
prosody per call and a two-letter first fragment sounds choppy.

R1's two voices (owner decision 2026-10-30) are resolved here too, in pure code:

* ``R1_TTS_PROFILE`` picks a WHOLE voice set, atomically.  The default since 2026-12-01
  (``v3duo``, owner decision) is Bulbul v3 in two voices, Lexy as ``simran`` and the learner as
  ``ritu`` (owner 2026-12-03; ``kavya`` before); speech recognition is a separate setting and
  stays on Saaras v4.  ``v4`` is Bulbul v4 Flash with Lexy as ``simran_en_conversation`` since
  2026-11-30 (``roopa_en_conversational`` from 2026-11-27; Dex as
  ``deven_en_conversation`` with ``R1_INTERVIEWER_LEXY=0``, Christy as ``simran_en_customer`` with
  ``R1_INTERVIEWER_DEX=0``) and the learner as ``zarina_en_conversation`` whoever the interviewer
  is; ``v3`` is the single-voice legacy set (``r1_tts_kwargs``, the browser screener's Simran)
  for both.
  A model and a speaker are never set apart, because each half-applied flip fails badly on
  plugin 1.6.4 (measured live 2026-10-29): bulbul:v3 with a v4 id raises ``ValueError`` when
  the TTS is built, and bulbul:v4-flash with ``simran`` fails EVERY utterance in-band with a
  400 that the plugin surfaces as a retryable status 500 (dead air, retried three times).
* The plugin does not validate speakers for a model it does not know (``bulbul:v4-flash`` is
  not in its compatibility table), so R1 allowlists its v4 ids itself (``V4_SPEAKERS``).  A
  stream's speaker is set after the plugin's own check, so R1 allowlists the v3 names too
  (``V3_SPEAKERS``, a copy of the plugin's table).
* Who is speaking is bound per speech, in a ``ContextVar`` of the speech's own TTS task
  (``bind_voice``): ``r1_sarvam.R1SarvamTTS.stream`` reads it, so concurrent speeches never
  cross voices and the session's TTS instance is never mutated.

``inworld`` (owner decision 2026-12-13) is the third two-voice set: Inworld TTS-2 for both roles
(``r1_inworld``), each role with its own voice, steering style and delivery mode; speech
recognition stays on Sarvam.  Its per-role settings are a separate kwargs shape (``provider``
``inworld``) that never reaches a Sarvam constructor; the Sarvam kwargs dicts are unchanged.
Rollout order (an old image does not know ``inworld``: it maps it to ``profile_unknown``, the
legacy single voice for both roles, and logs ``legacy_voice``): set ``R1_TTS_PROFILE=inworld``
only after the new image is live on every machine, and unset it BEFORE any image rollback.

The interviewer's name and voice always switch together: under Lexy or Dex the single-voice
``v3`` set must be paired with ``R1_INTERVIEWER_DEX=0`` (it is Christy's Simran), and a mismatch
(that legacy voice, a male voice for Lexy, a non-male voice for Dex) is logged by r1_session as
``r1_interviewer_voice_mismatch``.

This module logs nothing and imports no R1 module except the stdlib-only r1_script (the persona
flag). ``r1_session`` supplies the callbacks and turns the voice set's ``notes`` into log lines.
"""
from __future__ import annotations

import contextlib
import contextvars
import inspect
import os
from dataclasses import dataclass
from typing import Any, AsyncIterable, AsyncIterator, Callable, Mapping

from r1_script import PERSONA_DEX, PERSONA_LEXY, interviewer_persona

FLUSH_MIN_CHARS_DEFAULT = 60
FIRST_FRAGMENT_MIN_ALPHA = 14
SENTENCE_END = frozenset(".!?…")
CLAUSE_PAUSE = frozenset(",;:")


def flush_min_chars() -> int:
    """The early-flush length cap in non-space characters; 0 disables the node (the rollback).

    Read at the call site with the literal name so the env-contract scanner sees it.
    """
    raw = os.getenv("R1_TTS_FLUSH_MIN_CHARS")
    try:
        value = int(raw) if raw is not None and raw.strip() != "" else FLUSH_MIN_CHARS_DEFAULT
    except ValueError:
        return FLUSH_MIN_CHARS_DEFAULT
    return min(400, max(0, value))


def r1_tts_kwargs() -> dict[str, Any]:
    """R1's ROLLBACK voice (``R1_TTS_PROFILE=v3``): today's Sarvam settings, for both voices.

    The browser lane's variables and defaults, ``pace`` 1.0 and ``temperature`` 0.8.  Under v3
    the session's TTS is ``sarvam.TTS(**r1_tts_kwargs())`` byte for byte, and the line cache
    keys and synthesises with the same dict, so a cached line has exactly a live line's voice.
    """
    return {
        "model": os.getenv("SARVAM_TTS_MODEL", "bulbul:v3"),
        "speaker": os.getenv("SARVAM_TTS_VOICE", "simran"),
        "pace": 1.0,
        "temperature": 0.8,
    }


# ------------------------------------------------------------------------------- voices

INTERVIEWER = "interviewer"
LEARNER = "learner"
VOICES = (INTERVIEWER, LEARNER)

PROFILE_V4 = "v4"
PROFILE_V3 = "v3"
# Owner 2026-12-01: R1 speaks with Bulbul v3 again, in two voices (Lexy on Simran, the learner on
# Kavya; owner 2026-12-03: the learner on Ritu).  ``v4`` is the way back to the v4 voices;
# ``v3`` stays the single-voice legacy set.
PROFILE_V3_DUO = "v3duo"
PROFILE_DEFAULT = PROFILE_V3_DUO

V3_MODEL = "bulbul:v3"
V3_PACE = 1.0
V3_TEMPERATURE = 0.8
# Bulbul v3 voices are plain names (no styled variants such as "_en_conversation").  Owner
# 2026-12-03: the role-play learner speaks as Ritu ("kavya" before); ``R1_TTS_LEARNER_VOICE=kavya``
# gives the old learner voice back.
V3_LEXY_SPEAKERS: Mapping[str, str] = {
    INTERVIEWER: "simran",
    LEARNER: "ritu",
}
# The speakers plugin 1.6.4 lists for bulbul:v3 (``MODEL_SPEAKER_COMPATIBILITY``), by gender;
# ``test_r1_sdk_contract`` pins this copy to the installed plugin.
V3_FEMALE_SPEAKERS = frozenset({
    "amelia", "ishita", "kavitha", "kavya", "neha", "pooja", "priya", "ritu", "roopa", "rupali",
    "shreya", "shruti", "simran", "sophia", "suhani", "tanya",
})
V3_MALE_SPEAKERS = frozenset({
    "aayan", "aditya", "advait", "amit", "ashutosh", "dev", "kabir", "manan", "rahul", "ratan",
    "rohan", "shubh", "sumit", "varun",
})
V3_SPEAKERS = V3_FEMALE_SPEAKERS | V3_MALE_SPEAKERS

# The API model id.  There is no plain "bulbul:v4"; v4 Flash is the only v4 the API serves.
V4_MODEL = "bulbul:v4-flash"
V4_PACE = 1.0  # v4 accepts 0.5-2.0; R1 speaks at the v3 voice's pace
# Owner 2026-11-27 (R1_INTERVIEWER_LEXY): Lexy, on Roopa until the owner moved her to Simran
# conversation on 2026-11-30 (R1_TTS_INTERVIEWER_VOICE=roopa_en_conversational gives Roopa back);
# the learner keeps Zarina.
V4_LEXY_SPEAKERS: Mapping[str, str] = {
    INTERVIEWER: "simran_en_conversation",  # Simran: female, conversation.
    LEARNER: "zarina_en_conversation",  # "Zarina - A deep, full and flowing female voice"
}
V4_DEX_SPEAKERS: Mapping[str, str] = {
    INTERVIEWER: "deven_en_conversation",  # Deven: male, conversational.
    LEARNER: "zarina_en_conversation",  # "Zarina - A deep, full and flowing female voice"
}
# The default persona's (Lexy's) voices.
V4_DEFAULT_SPEAKERS: Mapping[str, str] = V4_LEXY_SPEAKERS
V4_CHRISTY_SPEAKERS: Mapping[str, str] = {
    INTERVIEWER: "simran_en_customer",  # "Simran - A confident and low female voice"
    LEARNER: "zarina_en_conversation",  # "Zarina - A deep, full and flowing female voice"
}
# Every English id the live server listed for bulbul:v4-flash on 2026-10-29 (the list came back
# inside a 400 and was cut short after ``simran_en_sales``), plus the server-listed ids the
# smoke test named beyond that cut.  ``simran`` (the v3 short name) is NOT here: v4 rejects it.
# A new id is a code change on purpose: the plugin does not validate v4 ids, and a wrong one is
# dead air on every line (an in-band 400, retried three times).
V4_SPEAKERS = frozenset(
    {
        "aditi_en_stories",
        "amelia_en_conversational",
        "aparna_en_companion",
        "aparna_en_edtech",
        "ashwin_en_sports",
        "ashwin_en_sports_energetic",
        "chandrika_en_stories",
        "dev_en_conversational",
        "dev_en_recovery",
        "deven_en_conversation",
        "ishita_en_customer",
        "ishita_en_medical",
        "ishita_en_numbers",
        "ishita_en_social",
        "ishita_en_stories",
        "kalpit_en_edtech",
        "nachiket_en_ads",
        "neha_en_customer",
        "neha_en_latenight",
        "nupur_en_kids",
        "ojas_en_social",
        "ritu_en_edtech",
        "ritu_en_latenight",
        "ritu_en_medical",
        "ritu_en_reels",
        "rohan_en_recovery",
        "roopa_en_conversational",
        "rustom_en_suspense",
        "sanchita_en_companion",
        "sanchita_en_insurance",
        "sanchita_en_market",
        "sanchita_en_recovery",
        "sanchita_en_social",
        "shabana_en_edtech",
        "shalini_en_companion",
        "shalini_en_customer",
        "shubh_en_ads",
        "shubh_en_audiobook",
        "shubh_en_narration",
        "shubh_en_narration_gentle",
        "shubh_en_numbers",
        "shubh_en_recovery",
        "shubh_en_sports",
        "simran_en_ads",
        "simran_en_automobile",
        "simran_en_conversation",
        "simran_en_customer",
        "simran_en_edtech",
        "simran_en_edtech_bot",
        "simran_en_narration",
        "simran_en_recovery",
        "simran_en_sales",
        "simran_enhi_customer",
        "sophia_en_conversational",
        "zarina_en_conversation",
    }
)

# Dex is male (owner 2026-11-19); an id missing here only logs a warning.
V4_MALE_SPEAKERS = frozenset({
    "deven_en_conversation", "dev_en_conversational", "dev_en_recovery",
    "ashwin_en_sports", "ashwin_en_sports_energetic", "kalpit_en_edtech",
    "nachiket_en_ads", "rohan_en_recovery", "rustom_en_suspense",
    *(speaker for speaker in V4_SPEAKERS if speaker.startswith("shubh_en_")),
})

# Lexy is female (owner 2026-11-27); an id missing here only logs a warning.
V4_FEMALE_SPEAKERS = frozenset(
    speaker for speaker in V4_SPEAKERS
    if speaker.split("_", 1)[0] in {
        "aditi", "amelia", "aparna", "chandrika", "ishita", "neha", "nupur", "ritu", "roopa",
        "sanchita", "shabana", "shalini", "simran", "sophia", "zarina",
    }
)

NOTE_PROFILE_UNKNOWN = "profile_unknown"
NOTE_DEX_LEGACY_VOICE = "legacy_voice"
NOTE_DEX_VOICE_NOT_MALE = "voice_not_male"
NOTE_LEXY_VOICE_NOT_FEMALE = "voice_not_female"

# ---------------------------------------------------------------------- Inworld TTS-2 set
# Owner decision 2026-12-13: R1 may speak with Inworld TTS-2 (``R1_TTS_PROFILE=inworld``);
# speech recognition stays on Sarvam.  The set is read here in pure code; ``r1_inworld`` builds
# the TTS from it.

PROFILE_INWORLD = "inworld"
# The kwargs of an Inworld voice carry this marker; a Sarvam kwargs dict never has the key
# (it is splatted into ``sarvam.TTS``), so ``provider`` alone tells the two shapes apart.
PROVIDER_INWORLD = "inworld"
# The steering model.  The plugin's own default (inworld-tts-1.5-max) is deprecated, so the model
# is always passed.  ``inworld-tts-2-flash`` ignores steering and is not used.
INWORLD_MODEL = "inworld-tts-2"

# >>> Inworld voice ids: the ONE place they live.  The owner named these three voices
# (2026-12-13); the ids are as the account's English voice list returned them that day
# (``tools/r1_inworld_smoke.py --list-voices``; all three are tagged american).  A new id is a
# code change on purpose: a wrong id is dead air on every line, so list the voices again first.
INWORLD_INTERVIEWER_VOICE = "Sarah"
INWORLD_LEARNER_VOICE = "Zoe"
INWORLD_SPEAKERS = frozenset({"Sarah", "Zoe", "Zadie"})
# <<< end of the Inworld voice ids.

INWORLD_DEFAULT_SPEAKERS: Mapping[str, str] = {
    INTERVIEWER: INWORLD_INTERVIEWER_VOICE,
    LEARNER: INWORLD_LEARNER_VOICE,
}
# All three are female voices (Lexy's female check passes; Dex on this set is a mismatch).
INWORLD_FEMALE_SPEAKERS = INWORLD_SPEAKERS
INWORLD_MALE_SPEAKERS: frozenset[str] = frozenset()

# One steering instruction per role, sent as ONE tag at the start of every Inworld context (a
# tag lasts only until the context ends, and a reply is up to two contexts).  Tuned by ear, so
# overridable (``R1_INWORLD_INTERVIEWER_STYLE`` / ``R1_INWORLD_LEARNER_STYLE``).  Inworld's own
# advice: English, lowercase, no punctuation, one clear instruction.
INWORLD_DEFAULT_STYLES: Mapping[str, str] = {
    INTERVIEWER: "speak in a warm friendly professional tone at a natural conversational pace",
    LEARNER: (
        "speak casually like a busy working professional on a phone call in a natural "
        "conversational tone"
    ),
}
INWORLD_STYLE_MAX_CHARS = 160
# ``R1_INWORLD_<ROLE>_STYLE=none`` sends no tag for that role.
INWORLD_STYLE_NONE = "none"
# A bracketed tag that names one of these sounds is played as that sound, not followed as an
# instruction, and the server's matching ignores case and spacing and accepts inflections
# (docs.inworld.ai steering, "Recognized sounds").  A style naming one would play it at the start
# of every context, so such a style is refused.
INWORLD_RECOGNIZED_SOUNDS = (
    "breathe", "sigh", "gasp", "pant", "huff", "grunt", "groan", "moan",
    "laugh", "chuckle", "giggle", "cackle", "snort", "scoff",
    "cry", "sob", "wail", "whimper", "whine", "sniffle", "sniff", "shriek", "squeal", "howl",
    "clear throat", "cough", "sneeze", "hiccup", "yawn", "burp", "snore", "choke", "gag",
    "swallow", "gulp", "spit",
    "tongue click", "mouth click", "mouth sound", "lip smack", "kiss", "shush", "raspberry",
    "whistle", "bleh",
    "chew", "slurp",
    "babble", "beatbox", "growl",
)

# deliveryMode (tts-2 only).  STABLE = "best when the output must match the input exactly", so
# the interviewer, whose wording is approved, speaks STABLE; the learner BALANCED (the server's
# default).  ``R1_INWORLD_DELIVERY_MODE`` sets one mode for both roles.
INWORLD_DELIVERY_MODES = frozenset({"STABLE", "BALANCED", "CREATIVE"})
INWORLD_DEFAULT_DELIVERY_MODES: Mapping[str, str] = {INTERVIEWER: "STABLE", LEARNER: "BALANCED"}
INWORLD_SPEAKING_RATE = 1.0
INWORLD_SAMPLE_RATE = 24000
INWORLD_LANGUAGE = "en-US"
# Numbers, prices, dates and times are expanded server-side ("$9,000"); the docs advise ON.
INWORLD_TEXT_NORMALIZATION = "ON"
# Bumped whenever the text R1 sends Inworld changes shape (the tag form, the sanitiser), so a
# clip cached on disk under an older form is never played (it is part of the line-cache key).
INWORLD_MARKUP_VERSION = 1

NOTE_DELIVERY_MODE_REJECTED = "delivery_mode_rejected"


def voice_role(voice: Any) -> str:
    """``voice`` as one of ``VOICES``; anything else is the interviewer (never raises)."""
    return voice if voice in VOICES else INTERVIEWER


@dataclass(frozen=True)
class R1VoiceSet:
    """Who R1's two voices are: one kwargs dict per role, both on ONE model.

    ``profile`` is ``v3duo``, ``v4``, ``v3`` or ``inworld``; ``notes`` are labels for settings
    that were refused (``profile_unknown``, ``interviewer_voice_rejected``,
    ``learner_voice_rejected``, and under ``inworld`` also ``<role>_style_rejected`` and
    ``delivery_mode_rejected``).  Two models can never be mixed: the plugin's socket pool is
    keyed on the model, and a set that tried would be a half-applied flip, so ``__post_init__``
    refuses it.

    A Sarvam set's kwargs are exactly the plugin's constructor kwargs.  An Inworld set's kwargs
    carry ``provider`` (``inworld``), ``model``, ``voice``, ``style``, ``delivery_mode``,
    ``speaking_rate``, ``language``, ``text_normalization``, ``sample_rate`` and ``markup`` (see
    ``inworld_voice_set``); the line cache keys on the whole dict, so every one of them separates
    a cached clip.
    """

    profile: str
    interviewer: Mapping[str, Any]
    learner: Mapping[str, Any]
    notes: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        object.__setattr__(self, "interviewer", dict(self.interviewer))
        object.__setattr__(self, "learner", dict(self.learner))
        object.__setattr__(self, "notes", tuple(self.notes))
        if self.interviewer.get("model") != self.learner.get("model"):
            raise ValueError("both R1 voices must use one TTS model")

    def kwargs(self, voice: Any = INTERVIEWER) -> dict[str, Any]:
        """A copy of the Sarvam kwargs of ``voice`` (an unknown role is the interviewer)."""
        return dict(self.learner if voice_role(voice) == LEARNER else self.interviewer)

    def speaker(self, voice: Any = INTERVIEWER) -> str:
        """The voice id of ``voice``: Sarvam's ``speaker``, or Inworld's ``voice``."""
        kwargs = self.kwargs(voice)
        if self.is_inworld:
            return str(kwargs.get("voice"))
        return str(kwargs.get("speaker"))

    @property
    def is_inworld(self) -> bool:
        """True for the Inworld TTS-2 set (``R1_TTS_PROFILE=inworld``)."""
        return self.interviewer.get("provider") == PROVIDER_INWORLD

    @property
    def model(self) -> str:
        return str(self.interviewer.get("model"))

    @property
    def distinct(self) -> bool:
        """True when the two roles really are two voices (v3duo, v4), False when they share one
        (the legacy v3 set)."""
        return self.interviewer != self.learner


def legacy_voice_set(notes: tuple[str, ...] = ()) -> R1VoiceSet:
    """The v3 set: BOTH roles are exactly ``r1_tts_kwargs()`` (today's voice, the rollback)."""
    kwargs = r1_tts_kwargs()
    return R1VoiceSet(PROFILE_V3, kwargs, dict(kwargs), notes)


def v3duo_default_voice_set(notes: tuple[str, ...] = ()) -> R1VoiceSet:
    """The default two-voice set from CODE defaults only (simran and ritu), no environment read.

    The Inworld build's fallback (``r1_sarvam.build_r1_tts``): ``r1_voice_set()`` would read
    ``R1_TTS_PROFILE`` (still ``inworld``) and the voice overrides, and an Inworld voice id there
    would be refused under v3duo.  Equal to ``r1_voice_set()`` with nothing set.
    """
    base = {"model": V3_MODEL, "pace": V3_PACE, "temperature": V3_TEMPERATURE}
    return R1VoiceSet(
        PROFILE_V3_DUO,
        {**base, "speaker": V3_LEXY_SPEAKERS[INTERVIEWER]},
        {**base, "speaker": V3_LEXY_SPEAKERS[LEARNER]},
        notes,
    )


def _words_of_sound(sound: str) -> tuple[frozenset[str], ...]:
    """Each word of a recognised sound with its common inflections (laugh: laughs, laughing,
    laughed, laughter; cry: cries, cried, crying; sob: sobbing; breathe: breathing, breathy)."""
    out = []
    for word in sound.split():
        # No "-er" form: "sober" and "clearer" are ordinary style words.
        forms = {word, word + "s", word + "es", word + "ed", word + "d", word + "ing",
                 word + "ter", word + "y"}
        if word.endswith("e"):
            stem = word[:-1]
            forms |= {stem + "ing", stem + "y", stem + "ed"}
        if word.endswith("y"):
            forms |= {word[:-1] + "ies", word[:-1] + "ied"}
        forms |= {word + word[-1] + "ing", word + word[-1] + "ed"}
        out.append(frozenset(forms))
    return tuple(out)


_SOUND_WORDS = tuple(_words_of_sound(sound) for sound in INWORLD_RECOGNIZED_SOUNDS)
_STYLE_CHARS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789 ")


def names_a_sound(style: str) -> bool:
    """True when ``style`` (lowercase words) names a recognised non-verbal sound: every word of
    some sound, in any inflection and any order, is among its words.  Deliberately loose, as the
    server's own matching is; a refused style only keeps the default."""
    words = set(style.split())
    return any(all(forms & words for forms in sound) for sound in _SOUND_WORDS)


def _inworld_style(role: str, raw: str | None, notes: list[str]) -> str:
    """``role``'s steering instruction (the words of the tag, no brackets), or "" for no tag.

    Unset or empty is the default.  ``none`` (any case) sends no tag.  Otherwise the stripped
    value must be 1 to ``INWORLD_STYLE_MAX_CHARS`` ASCII letters, digits and single spaces, and
    must not name a recognised sound; it is lowercased.  Anything else keeps the default and
    notes ``<role>_style_rejected`` (the value itself is never logged).
    """
    if raw is None or raw == "":
        return INWORLD_DEFAULT_STYLES[role]
    value = raw.strip().lower()
    if value == INWORLD_STYLE_NONE:
        return ""
    if (
        0 < len(value) <= INWORLD_STYLE_MAX_CHARS
        and all(ch in _STYLE_CHARS for ch in value)
        and "  " not in value
        and not names_a_sound(value)
    ):
        return value
    notes.append(f"{role}_style_rejected")
    return INWORLD_DEFAULT_STYLES[role]


def _inworld_delivery_modes(raw: str | None, notes: list[str]) -> Mapping[str, str]:
    """One delivery mode for both roles, or the per-role defaults (unset, empty or refused)."""
    if raw is None or raw == "":
        return INWORLD_DEFAULT_DELIVERY_MODES
    value = raw.strip().upper()
    if value in INWORLD_DELIVERY_MODES:
        return {INTERVIEWER: value, LEARNER: value}
    notes.append(NOTE_DELIVERY_MODE_REJECTED)
    return INWORLD_DEFAULT_DELIVERY_MODES


def inworld_voice_set() -> R1VoiceSet:
    """The Inworld TTS-2 set (``R1_TTS_PROFILE=inworld``), read from the environment.

    Voices: interviewer ``INWORLD_INTERVIEWER_VOICE``, learner ``INWORLD_LEARNER_VOICE``;
    ``R1_TTS_INTERVIEWER_VOICE`` / ``R1_TTS_LEARNER_VOICE`` may pick another id from
    ``INWORLD_SPEAKERS`` (anything else keeps the default and notes ``<role>_voice_rejected``).
    Styles from ``R1_INWORLD_INTERVIEWER_STYLE`` / ``R1_INWORLD_LEARNER_STYLE`` and one delivery
    mode from ``R1_INWORLD_DELIVERY_MODE``, validated as their helpers say.  The rest is fixed:
    ``inworld-tts-2``, speaking rate 1.0, 24000 Hz, ``en-US``, text normalisation ON.
    """
    notes: list[str] = []
    interviewer = _speaker(
        INTERVIEWER, os.getenv("R1_TTS_INTERVIEWER_VOICE"), notes, INWORLD_SPEAKERS,
        INWORLD_DEFAULT_SPEAKERS,
    )
    learner = _speaker(
        LEARNER, os.getenv("R1_TTS_LEARNER_VOICE"), notes, INWORLD_SPEAKERS,
        INWORLD_DEFAULT_SPEAKERS,
    )
    styles = {
        INTERVIEWER: _inworld_style(
            INTERVIEWER, os.getenv("R1_INWORLD_INTERVIEWER_STYLE"), notes
        ),
        LEARNER: _inworld_style(LEARNER, os.getenv("R1_INWORLD_LEARNER_STYLE"), notes),
    }
    modes = _inworld_delivery_modes(os.getenv("R1_INWORLD_DELIVERY_MODE"), notes)

    def settings(role: str, voice: str) -> dict[str, Any]:
        return {
            "provider": PROVIDER_INWORLD,
            "model": INWORLD_MODEL,
            "voice": voice,
            "style": styles[role],
            "delivery_mode": modes[role],
            "speaking_rate": INWORLD_SPEAKING_RATE,
            "language": INWORLD_LANGUAGE,
            "text_normalization": INWORLD_TEXT_NORMALIZATION,
            "sample_rate": INWORLD_SAMPLE_RATE,
            "markup": INWORLD_MARKUP_VERSION,
        }

    return R1VoiceSet(
        PROFILE_INWORLD,
        settings(INTERVIEWER, interviewer),
        settings(LEARNER, learner),
        tuple(notes),
    )


def v4_default_speakers() -> Mapping[str, str]:
    """Follow the persona: Lexy's voices (default), Dex's (``R1_INTERVIEWER_LEXY=0``) or Christy's
    (``R1_INTERVIEWER_DEX=0``).  The learner is ``zarina_en_conversation`` in all three."""
    return {PERSONA_LEXY: V4_LEXY_SPEAKERS, PERSONA_DEX: V4_DEX_SPEAKERS}.get(
        interviewer_persona(), V4_CHRISTY_SPEAKERS
    )


def _speaker(
    role: str, raw: str | None, notes: list[str], allowed: frozenset[str],
    defaults: Mapping[str, str],
) -> str:
    """An override of ``role``'s speaker, if the profile's model allows it; else the default.

    Unset or empty is the default with no note.  A value is stripped; one that is blank or not
    in ``allowed`` (a typo, or another model's id such as ``simran`` under v4 or
    ``simran_en_conversation`` under v3duo) keeps the default and notes ``<role>_voice_rejected``.
    """
    if raw is None or raw == "":
        return defaults[role]
    value = raw.strip()
    if value in allowed:
        return value
    notes.append(f"{role}_voice_rejected")
    return defaults[role]


def _v4_speaker(role: str, raw: str | None, notes: list[str]) -> str:
    """An override of ``role``'s v4 id, if it is allowlisted; otherwise the owner's default."""
    return _speaker(role, raw, notes, V4_SPEAKERS, v4_default_speakers())


def r1_voice_set() -> R1VoiceSet:
    """R1's voices for this session, read from the environment (once per session).

    ``R1_TTS_PROFILE`` unset, empty or ``v3duo`` is the default (owner 2026-12-01): Bulbul v3 in
    two voices, the interviewer on ``simran`` and the learner on ``ritu``, at today's pace and
    temperature.  ``v4`` is the Bulbul v4 Flash set, whose defaults follow the persona
    (``R1_INTERVIEWER_LEXY``, ``R1_INTERVIEWER_DEX``); it sends no temperature (the plugin never
    sends one for a non-v3 model).  ``v3`` is the single-voice legacy set (the browser screener's
    ``SARVAM_TTS_*`` voice for both roles), and any other value is that set too, noted
    ``profile_unknown`` (an unknown value is most likely a typo made during a rollback, so the
    known-good voice wins).  A name and voice that disagree are logged by r1_session as
    ``r1_interviewer_voice_mismatch``.

    The overrides ``R1_TTS_INTERVIEWER_VOICE`` and ``R1_TTS_LEARNER_VOICE`` apply to the two-voice
    sets only, each against its own model's speakers (``V3_SPEAKERS``, ``V4_SPEAKERS``).  Both
    sets keep the plugin's en-IN and 22050 Hz, and neither reads ``SARVAM_TTS_*``.

    ``inworld`` (owner decision 2026-12-13) is the Inworld TTS-2 set (``inworld_voice_set``).
    """
    profile = (os.getenv("R1_TTS_PROFILE") or "").strip().lower() or PROFILE_DEFAULT
    if profile == PROFILE_V3:
        return legacy_voice_set()
    if profile == PROFILE_INWORLD:
        return inworld_voice_set()
    if profile not in (PROFILE_V4, PROFILE_V3_DUO):
        return legacy_voice_set((NOTE_PROFILE_UNKNOWN,))
    notes: list[str] = []
    interviewer_raw = os.getenv("R1_TTS_INTERVIEWER_VOICE")
    learner_raw = os.getenv("R1_TTS_LEARNER_VOICE")
    if profile == PROFILE_V4:
        interviewer = _v4_speaker(INTERVIEWER, interviewer_raw, notes)
        learner = _v4_speaker(LEARNER, learner_raw, notes)
        return R1VoiceSet(
            PROFILE_V4,
            {"model": V4_MODEL, "speaker": interviewer, "pace": V4_PACE},
            {"model": V4_MODEL, "speaker": learner, "pace": V4_PACE},
            tuple(notes),
        )
    interviewer = _speaker(INTERVIEWER, interviewer_raw, notes, V3_SPEAKERS, V3_LEXY_SPEAKERS)
    learner = _speaker(LEARNER, learner_raw, notes, V3_SPEAKERS, V3_LEXY_SPEAKERS)
    base = {"model": V3_MODEL, "pace": V3_PACE, "temperature": V3_TEMPERATURE}
    return R1VoiceSet(
        PROFILE_V3_DUO,
        {**base, "speaker": interviewer},
        {**base, "speaker": learner},
        tuple(notes),
    )


def interviewer_voice_mismatch(voice_set: R1VoiceSet) -> str | None:
    """The reason the interviewer's name and voice do not match, or None (always None for Christy).

    ``legacy_voice``: Lexy or Dex on the v3 set (``R1_TTS_PROFILE=v3``, an unknown profile, or the
    v4 build fallback), which is Christy's Simran; ``voice_not_female``: Lexy (the default) on an
    interviewer override outside ``V4_FEMALE_SPEAKERS``; ``voice_not_male``: Dex
    (``R1_INTERVIEWER_LEXY=0``) on one outside ``V4_MALE_SPEAKERS``.  The voice is never changed
    here; the v3 rollback is paired with ``R1_INTERVIEWER_DEX=0``.
    """
    persona = interviewer_persona()
    if persona not in (PERSONA_LEXY, PERSONA_DEX):
        return None
    if voice_set.profile == PROFILE_V3_DUO:
        female, male = V3_FEMALE_SPEAKERS, V3_MALE_SPEAKERS
    elif voice_set.profile == PROFILE_V4:
        female, male = V4_FEMALE_SPEAKERS, V4_MALE_SPEAKERS
    elif voice_set.profile == PROFILE_INWORLD:
        # All three allowed Inworld voices are female: Dex on this set is ``voice_not_male``.
        female, male = INWORLD_FEMALE_SPEAKERS, INWORLD_MALE_SPEAKERS
    else:
        return NOTE_DEX_LEGACY_VOICE
    speaker = voice_set.speaker(INTERVIEWER)
    if persona == PERSONA_LEXY:
        return None if speaker in female else NOTE_LEXY_VOICE_NOT_FEMALE
    return None if speaker in male else NOTE_DEX_VOICE_NOT_MALE


# Whose line the TTS of THIS task is speaking.  Set by ``r1_session`` at the top of its
# ``tts_node`` (which the SDK calls synchronously inside each speech's own TTS task), so it is
# local to that speech: a concurrent speech has its own task context and its own value.
_BOUND_VOICE: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "r1_tts_voice", default=None
)


def bind_voice(voice: Any) -> None:
    """Bind ``voice`` (a role, or None) to the current task's context from here on."""
    _BOUND_VOICE.set(voice if voice in VOICES else None)


def current_voice() -> str | None:
    """The voice bound in this task's context, or None when nothing bound one."""
    return _BOUND_VOICE.get()


def speakable(text: str) -> bool:
    """True when ``text`` carries a letter, the least Sarvam accepts as speech."""
    return any(ch.isalpha() for ch in text)


class FirstFragmentScanner:
    """Find the end of the first speakable fragment of a text that arrives in chunks.

    ``feed`` returns ``(fragment, rest)`` as soon as the fragment is settled, where ``rest``
    is the unread tail of the chunk just fed (the caller continues with the stream after it);
    ``finish`` returns everything buffered when the text ended first.
    """

    def __init__(self, min_chars: int) -> None:
        self._min_chars = min_chars
        self._buffer = ""
        self._dense = 0  # non-space characters buffered
        self._alpha = 0  # letters buffered
        # The last character is a boundary that still needs one character of lookahead.
        self._pending = False

    def finish(self) -> str:
        text, self._buffer = self._buffer, ""
        return text

    def feed(self, chunk: str) -> tuple[str, str] | None:
        for position, ch in enumerate(chunk):
            if self._pending:
                self._pending = False
                if ch.isspace():
                    return self.finish(), chunk[position:]
                # Not followed by whitespace: a digit separator, a decimal point, an
                # abbreviation.  Not a boundary; this character is processed normally.
            self._buffer += ch
            if not ch.isspace():
                self._dense += 1
            if ch.isalpha():
                self._alpha += 1
            if self._alpha == 0:
                continue  # digits and punctuation before the first letter merge forward
            if ch in SENTENCE_END or (ch in CLAUSE_PAUSE and self._alpha >= FIRST_FRAGMENT_MIN_ALPHA):
                self._pending = True
                continue
            if self._min_chars > 0 and self._dense >= self._min_chars:
                cut = self._word_cut()
                if cut is not None:
                    head, tail = self._buffer[:cut], self._buffer[cut:]
                    self._buffer = ""
                    return head, tail + chunk[position + 1 :]
        return None

    def _word_cut(self) -> int | None:
        """Where the length cap may cut: just after the last space, if that leaves a good head."""
        last_space = max((i for i, ch in enumerate(self._buffer) if ch.isspace()), default=-1)
        if last_space < 0:
            return None
        head = self._buffer[: last_space + 1]
        if sum(1 for ch in head if ch.isalpha()) < FIRST_FRAGMENT_MIN_ALPHA:
            return None
        return last_space + 1


async def aiter_text(text: Any) -> AsyncIterator[str]:
    """Normalise a TTS-node text source (async iterable, iterable or ``str``) to str chunks."""
    if isinstance(text, str):
        yield text
        return
    if hasattr(text, "__aiter__"):
        async for chunk in text:
            if chunk:
                yield chunk if isinstance(chunk, str) else str(chunk)
        return
    for chunk in text:
        if chunk:
            yield chunk if isinstance(chunk, str) else str(chunk)


async def _once(text: str) -> AsyncIterator[str]:
    yield text


async def _chain(head: str, source: AsyncIterator[str]) -> AsyncIterator[str]:
    """``head`` first, then whatever ``source`` has not produced yet."""
    if head:
        yield head
    async for chunk in source:
        yield chunk


@contextlib.asynccontextmanager
async def _closing(obj: Any) -> AsyncIterator[Any]:
    """Close an async generator when its consumer stops early (a barge-in tears this down)."""
    try:
        yield obj
    finally:
        aclose = getattr(obj, "aclose", None)
        if callable(aclose):
            with contextlib.suppress(Exception):
                await aclose()


SynthFn = Callable[[AsyncIterable[str]], Any]


async def flush_tts(
    text: Any,
    synth: SynthFn,
    *,
    min_chars: int,
    on_first_text: Callable[[], None] | None = None,
    on_first_frame: Callable[[], None] | None = None,
) -> AsyncIterator[Any]:
    """Drive ``synth`` (the SDK's default ``tts_node``) with the first fragment flushed early.

    ``synth(stream)`` returns the downstream node's frames (an async iterable, or an awaitable
    of one).  ``min_chars <= 0`` hands the whole stream to ONE call unchanged, the rollback.
    ``on_first_text`` fires when the first text reaches this node and ``on_first_frame`` when
    the first audio frame leaves it; both fire at most once, and a failing callback never
    disturbs the audio.
    """
    seen = {"text": False, "frame": False}

    def note_text(chunk: str) -> None:
        if chunk and not seen["text"]:
            seen["text"] = True
            _call(on_first_text)

    def note_frame() -> None:
        if not seen["frame"]:
            seen["frame"] = True
            _call(on_first_frame)

    async def frames_of(stream: AsyncIterable[str]) -> AsyncIterator[Any]:
        result = synth(stream)
        if inspect.isawaitable(result):
            result = await result
        async with _closing(result) as frames:
            async for frame in frames:
                note_frame()
                yield frame

    source = aiter_text(text)
    try:
        if min_chars <= 0:

            async def noted() -> AsyncIterator[str]:
                async for chunk in source:
                    note_text(chunk)
                    yield chunk

            async with _closing(frames_of(noted())) as frames:
                async for frame in frames:
                    yield frame
            return

        scanner = FirstFragmentScanner(min_chars)
        found: tuple[str, str] | None = None
        async for chunk in source:
            note_text(chunk)
            found = scanner.feed(chunk)
            if found is not None:
                break
        if found is None:
            # The text ended before any boundary: ONE call, and only if it can be spoken.
            whole = scanner.finish()
            if speakable(whole):
                async with _closing(frames_of(_once(whole))) as frames:
                    async for frame in frames:
                        yield frame
            return

        first, rest = found
        async with _closing(frames_of(_once(first))) as frames:
            async for frame in frames:
                yield frame

        # The remainder: only after the first fragment's audio is out, so waiting for more
        # text here costs the first audio nothing.  A remainder with no letter in it (the
        # trailing space after a closed sentence, a lone "2019.") is joined with what follows
        # and is never sent on its own.
        if not speakable(rest):
            async for chunk in source:
                rest += chunk
                if speakable(rest):
                    break
        if speakable(rest):
            async with _closing(frames_of(_chain(rest, source))) as frames:
                async for frame in frames:
                    yield frame
    finally:
        aclose = getattr(source, "aclose", None)
        if callable(aclose):
            with contextlib.suppress(Exception):
                await aclose()


def _call(callback: Callable[[], None] | None) -> None:
    if callback is None:
        return
    try:
        callback()
    except Exception:  # noqa: BLE001 - instrumentation must never disturb the audio
        pass
