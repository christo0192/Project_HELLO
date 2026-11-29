# M036 S10: atomic Bulbul v4 phone voice

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice ships dark. Local unit and SDK contracts use synthetic in-memory
HTTP/WebSocket audio only; they do not establish audibility, pronunciation,
first-audio latency or provider health and do not authorize activation.
Qualify and release the complete M036 bundle together.

## Flags and rollback

| Flag | Default | Effective ON behavior |
| --- | --- | --- |
| `PHONE_M036_BUNDLE` | `off` | Master prerequisite (declared by S12/S05). |
| `PHONE_BULBUL_V4` | `off` | Phone TTS becomes one atomic `bulbul:v4-flash` profile. |
| `PHONE_BULBUL_V4_VOICE` | `simran_en_conversation` | Allowlisted v4 voice for the ON profile. |
| `PHONE_BULBUL_V4_PACE` | `1.2` | The ON profile's own speaking rate (0.5-2.0). |

Only trimmed, case-insensitive `on` enables a flag; unset, empty, `off`,
`false` and invalid values disable it. Master OFF overrides child ON.

- OFF: the phone constructor receives exactly the legacy kwargs
  (`SARVAM_TTS_MODEL`, `SARVAM_TTS_VOICE`, `phone_tts_pace()`, temperature
  `1.0`). The browser/WebRTC constructor never enters the phone factory and
  keeps temperature `0.8`. R1 voices (`r1_tts.py`) are not read or mutated.
- ON: model `bulbul:v4-flash`, speaker from `PHONE_BULBUL_V4_VOICE`,
  `en-IN`, 22050 Hz mono, pace from `PHONE_BULBUL_V4_PACE` (default 1.2; the v3
  knob `PHONE_TTS_PACE` keeps the v3 path and the rollback), no temperature (the pinned plugin
  sends temperature only for v3). Stale `SARVAM_TTS_MODEL`/`SARVAM_TTS_VOICE`
  overrides cannot mix into the profile. One ordinary `sarvam.TTS` per session.
- Invalid voice (not in the four-id allowlist: the `simran_en_conversation`
  default, `simran_en_customer` (the Simran v4 id proven in live R1 use), and
  the `roopa_en_conversational` / `zarina_en_conversation` comparison voices),
  an invalid pace (a `PHONE_BULBUL_V4_PACE` that is empty, not a number or
  outside 0.5-2.0) or a v4 constructor failure selects the known v3 profile
  (`bulbul:v3`, `simran`, temperature `1.0`, `en-IN`, 22050 Hz mono) and logs
  `phone_tts_profile` at **warn** level with a `release_blocked_*` category.
  Any fallback is a release failure. If v3 also fails to construct the session
  fails closed before audio.

Rollback is the complete bundle's dark profile with the master OFF. Fly
secrets can override manifest values; check the effective configuration: the
`selected_v4` row names the live model (`model`), voice id (`schema`) and pace
(`phase`, e.g. `pace_1.20`). Switching between the four allowlisted voice ids
is a single config value (`PHONE_BULBUL_V4_VOICE`); any other id is a reviewed
code change. If the rehearsal rejects the owner's default, the proven
`simran_en_customer` is the config-only fallback.

## Limits

The pinned plugin skips speaker validation for unknown models, so v4 ids are
not checked before audio; the local allowlist is the only pre-audio gate.
In-band faults (cold socket, 429, invalid voice, socket death, no-frame stall)
propagate from the ordinary SDK stream with no retry added here. S02's bounded
recovery controller owns those paths (first-audio watchdog 4.0 s). The
35-character early flush and the 22050-to-SIP narrowband path are unchanged.

Log categories (allowlisted `error_type=phone_tts_profile`, `error_category`):
`selected_v4` (info), `release_blocked_invalid_profile`,
`release_blocked_constructor`, `release_blocked_fallback` (all warn). Each row
except `release_blocked_fallback` carries the profile that will speak:
`model`, `schema` (an allowlisted voice id or v3 `simran`, never the raw
configured value) and `phase` (`pace_N.NN`). No text, URL, configured
invalid value or exception content is logged.

Bundle qualification (S11) must FAIL when it sees any `phone_tts_profile`
row with a `release_blocked_*` category, or a session TTS carrying
`phone_tts_release_blocked=True`, and must confirm the `selected_v4` row
names the intended voice.

## Offline verification

From `app/voice-livekit`:

```text
python -m unittest tests.test_m036_bulbul_v4 tests.test_phone_gate tests.test_phone_disclosure_pinned tests.test_codex_a_tts_first_fragment -v
PHONE_BULBUL_V4_SDK_REQUIRED=1 <venv with livekit-agents 1.6.4> -m unittest tests.test_m036_bulbul_v4_sdk -v
```

CI runs the SDK module in `quality-voice` with skips rejected.

## Release evidence still required (not produced by this slice)

BLOCKING before any bundle activation: a streamed rehearsal of v4 Simran
(`simran_en_conversation`), cold and warm, REST and WebSocket. The plugin does
not validate v4 speakers and the phone session has one shared TTS, so a server
rejection of the voice would be dead air on every line, watchdog fallback
lines included.

Rehearse v3 Simran, v4 Simran and the Roopa/Zarina comparison voices on the
exact fixed lines and ordinary questions, REST plus real streaming with early
flush, at least 10 cold and 10 warm repetitions per line and profile. Zero
empty, error, missing-word, duplicate-fragment or new clipping output; a
duration ratio outside 0.8-1.25 triggers review; consent intelligibility at
least v3; first-output p50/p90 no worse than v3 + 0.3 s; every healthy
fallback first output within 2 s. After release the owner listens on a real
handset within the existing gate/day/cycle/window limits.

## Speaking pace (2026-11-29)

At the v3 pace (1.0) the v4 voice spoke noticeably slower than today's bot: the rig
measured the Legal opener at 12.6 s against 9.0 s, and calls ran about 19% longer.
A direct probe of the same six lines (Legal opener text unchanged) through the plugin's
WebSocket streaming path, the path a live line uses:

| profile | six lines, total | Legal opener | read-back (saaras:v3) |
| --- | --- | --- | --- |
| `bulbul:v3` `simran`, pace 1.0 (today) | 31.7 s | 8.75 s | 5 of 6 word-exact ("role" heard as "rule") |
| `bulbul:v4-flash` `simran_en_conversation`, pace 1.0 | - | 12.90 s (+47%) | "Christy" heard as "Christie" |
| same, pace 1.2 (shipped default) | 32.9 s (+3.7%) | 9.01 s (+3%) | 6 of 6 word-exact |
| same, pace 1.3 / 1.45 (opener only) | - | 7.78 s / 6.56 s | word-exact |

The non-streaming REST endpoint does not show the gap (v4 at 1.0 was only +9.6% there),
so measure pace on the streaming path. v4 durations vary from run to run; re-measure on
the rig before changing the value. First audio on v4 arrived about 0.1 s later than v3
(0.34-0.39 s vs 0.25-0.28 s). Narrowband (8 kHz) playback was not part of the probe.
