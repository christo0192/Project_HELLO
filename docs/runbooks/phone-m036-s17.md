# Phone M036 S17: live-like audio test rig

Test-only. The rig plays a scripted caller (synthesised speech, 8 kHz phone band,
optional line noise, pauses and barge-ins) into the real phone conversation code and
measures what the bot actually said and when. It never dials, never opens a LiveKit
room or SIP leg, and never writes to a database. It never calls the worker API either:
the call record lives in an in-memory ledger built on S12's strict server ledger
(`tools.m036_simulator_api.StrictPhoneApi`, see "Ledger" below).

Code: `app/voice-livekit/tools/m036_live_rig.py` (CLI), `m036_live_providers.py`
(SDK wiring), `m036_live_audio.py` (caller audio, timeline, stereo recorder),
`m036_live_scenarios.py` (scenario bank and corpus converter), `m036_live_evidence.py`
(metrics, verdicts, compare). Tests: `tests/test_m036_live_rig.py` (bare Python) and
`tests/test_m036_live_rig_sdk.py` (real livekit-agents 1.6.4 session, fake vendors).

## What is real and what is not

Real in every provider run:
- `AgentSession` from livekit-agents 1.6.4, built by production's
  `agent._build_provider_session(phone_mode=True, turn_mode="toolless")`. That means the
  same STT/TTS/LLM constructors, endpointing and interruption settings, and the phone VAD
  tuning (0.55/22/28).
- The settings come from the deployed `[env]` in `app/voice-livekit/fly.phone.toml`. The
  rig drops the operational keys first: `API_BASE`, `SUPABASE_*`, `LIVEKIT_*`, `WORKER_*`,
  `SCORING_*` and the agent name. The `--env-file` adds only the keys the profile does not
  pin, which means the credentials and the Fly-secret LLM settings. Any key it tries to
  override is ignored and listed by name.
- The phone `Agent` class (`phone.phone_agent_class`), `phone.run_phone_gate` (it speaks
  the fixed Legal disclosure) and `agent._run_native_phone_screening`.
- The per-question endpointing adapter (`endpointing_phase.PhoneEndpointingPhase`) and the
  screening max-delay raise, rebuilt with production's arguments.
- Sarvam streaming STT on the caller audio, the interviewer LLM (`_build_phone_interviewer_llm`),
  and Sarvam streaming TTS for every bot line.
- Full duplex audio. The caller hears the bot's audio as it plays (20 ms frames), so a
  barge-in or backchannel lands at a set offset from the bot's first audible frame.

The arms:

| arm | STT | TTS | master |
|---|---|---|---|
| `today` | saaras:v3 | bulbul:v3 `simran` (temperature 1.0) | `PHONE_M036_BUNDLE=off` (forced, even if a child flag is ON) |
| `new` | saaras:v4 | bulbul:v4-flash `simran_en_conversation` (no temperature) | `PHONE_M036_BUNDLE=on`, `PHONE_SAARAS_V4=on`, `PHONE_BULBUL_V4=on` |

After construction the rig reads back the model ids that were actually built. If they are
not the arm's, it refuses the run before any audio is sent (`ProfileMismatch`).
On the new arm (production S10 seam, no shim) it also reads back the constructed TTS pace
and refuses the run unless it equals the profile's `PHONE_BULBUL_V4_PACE` (default 1.2;
`--profile-env` may set another value for an experiment). Both numbers are in the result:
`effective_configuration.providers.tts_pace` and `effective_configuration.configured_v4_pace`.
In a checkout that does not yet have the S03 (`phone_stt.build_phone_stt`) or S10
(`phone_tts.build_phone_tts`) seams, the new arm uses a labelled constructor shim. That
shim adds a warning, and plain saaras:v4 on plugin 1.6.4 does not put the phone VAD
parameters on the wire. In the bundle the seams are present, and the production code picks
the new profile itself from the flags.

Labelled fallbacks (each adds a warning, and any warning turns PASS into INSUFFICIENT):
- **Windows host, end of turn.** `livekit-local-inference` (the native runtime behind
  production's Silero VAD and the turn-detector-v1-mini EOU) crashes on Windows;
  `C:\tmp\r1v` carries a stub that other sessions depend on (never un-stub it). Production
  phone runs `PHONE_TURN_DETECTION=local` with no explicit `turn_detection`, so
  `AgentSession` builds the default `inference.TurnDetector()`, which resolves to v1-mini
  on a self-hosted worker. That model decides the wait after VAD end of speech: the
  phase's min delay when it scores the turn complete, the max delay (2.0 s on screening
  turns, 1.0 s gate, 0.5 s consent) when it scores it incomplete. The rig cannot load
  v1-mini here and replaces it with VAD-only endpointing, which ALWAYS commits at the min
  delay. So on Windows reply latency is a **lower bound**, and the bot replying into a
  mid-answer pause (talk-over, cut-ins) is an **upper bound**: production waits longer
  on exactly those turns. Production's own evidence (115 calls, per-call medians):
  speech end to turn callback median 1.07 s, p90 2.0 s; reply latency median 2.6 s,
  p90 3.26 s. On Linux (CI, Fly) the real v1-mini runs, and the rig detects this.
- **Windows host, VAD.** With `livekit-plugins-silero==1.6.4` (and onnxruntime)
  installed, the rig runs the same Silero model on onnxruntime, loading the plugin's
  bundled `silero_vad.onnx` (a plain `silero.VAD.load()` at 16 kHz would delegate to the
  stubbed native runtime), with production's `inference.VAD(model="silero")` defaults
  read from the SDK (0.05 s start, 0.25 s end, 0.5 activation, 0.35 deactivation, 0.5 s
  prefix padding). This is reported as a limitation, not a parity warning. Without the
  plugin the rig falls back to an energy VAD with the same start/end durations and a
  parity warning.
- The consent answer is classified with the keyword classifier
  (`agent.classify_answer_text`) on the committed turn, not with the LLM gate judge, so
  the consent latency excludes the judge's round trip.

Chat-item clock (fix integration 3): every rig call (`RealProviders.run`, the whole
session lifetime) runs under the simulator's `tools.m036_simulator_sdk.strict_chat_item_clock()`.
On a Windows host `time.time()` ticks every 15.6 ms, so the candidate's line and the turn
hook's per-turn instruction often share a `created_at` stamp, and the SDK then sent the
instruction BEFORE the line (about 39% of turns), an order production on Linux never sends.
The strict clock stamps chat items strictly increasing, so the rig now sends the line first,
as production does; it is re-entrant across concurrent calls and restores the SDK's own stamp
on exit. Windows rig results from before this change are not comparable on turn order.
Test: `tests.test_m036_live_rig_sdk.RigChatItemClock` (real SDK; a 1 s tied clock with and
without the wrapper).

What the rig cannot prove: the phone network leg, the SIP codec and jitter, handset
loudness and echo, the RNNoise input filter, LiveKit room transport and reconnect
hand-off, the outer `_run_phone_session` closures (watchdog, persistence), the
conversational identity check and the S05 scorer. The session handlers' call state is
mirrored from production (a cut line is stored with the interrupted label, the turn
policy resets after an authorized reply, the endpoint-delay stamp is consumed), and the
revocation and Q&A judge windows are wired and fed every STT final, like production;
`tests/test_m036_live_rig.py` fails if production's handler shapes drift. Only the owner's live
manual call covers those.

## Commands (orchestrator; PowerShell; from `app\voice-livekit`)

```powershell
$py = "C:\tmp\r1v\Scripts\python.exe"
$envf = "C:\tmp\rca-spa\sim.env"          # never print it
$out = "C:\tmp\m036\rig"                   # must be OUTSIDE the repository

# 0. Offline estimate (no SDK, no key, no provider):
& $py tools\m036_live_rig.py --scenarios invented --sample 10 --preflight-only --out "$out\preflight"

# 1. Self-check: ONE tiny TTS + STT + LLM request per arm (about 1 s of audio each).
& $py tools\m036_live_rig.py --self-check --arm today --env-file $envf --out "$out\self-check-today"
& $py tools\m036_live_rig.py --self-check --arm new   --env-file $envf --out "$out\self-check-new"

# 2. Baseline arm on today's models (invented bank, 10 balanced scenarios):
& $py tools\m036_live_rig.py --arm today --scenarios invented --sample 10 --env-file $envf `
    --out "$out\today" --cache-dir "$out\caller-cache" --concurrency 1 --max-minutes 40

# 3. New arm, same scenarios (the bundle's children ON via a non-secret PHONE_* file):
& $py tools\m036_live_rig.py --arm new --scenarios invented --sample 10 --env-file $envf `
    --profile-env "$out\bundle-children.env" `
    --out "$out\new" --cache-dir "$out\caller-cache" --concurrency 1 --max-minutes 40

# 4. Before/after table, failing calls with links to audio.wav and result.json:
& $py tools\m036_live_rig.py compare --today "$out\today" --new "$out\new" --out "$out\compare"
```

Other selections: `--scenarios clean,interrupt_every_line` (names), `--scenarios smoke`
(one question, about 55 s of call audio), `--scenarios C:\tmp\rca-spa\calls --sample 12
--scrubbed-corpus` (the 115 anonymised real calls). The sample is balanced across
verdict (Select/Borderline/Reject) and audio category (reconnect / cut-heavy / garbled /
clean). These labels are for selection only and never reach a provider. Use
`--scrubbed-corpus` only after you have checked the anonymised text for leftover personal
details.

A scenario SET file (a JSON list of scenario objects, `--scenarios <file>.json`) runs in
its saved order; save one per baseline so a later arm runs the identical selection (the
2026-11-28 baseline set is `C:\tmp\m036\rig-baseline\scenario-set.json`, built by
`C:\tmp\m036\rig-baseline\tools\build_set.py`, with self-stated candidate names replaced
by a pseudonym after the residual-PII review).

`--eou-bound min|max` (only matters where v1-mini cannot load): `min` (default) commits
every turn at the phase's min delay; `max` runs a constant "incomplete" turn detector
through the SDK's own EOU path, so every turn waits the phase's max delay (on screening
turns that is 1.75 s after the VAD end event, which matches production's
`local_vad_end_to_turn_callback` of ~1748 ms on calls where v1-mini scored turns
incomplete). Production lies between the two: quote turn-taking FAILs from `min` only
after they reproduce under `max`. The bound is part of the configuration fingerprint.

`--partial-budget` starts a selection whose whole reservation exceeds
`--max-audio-minutes`: calls run in order while each still fits the cap and the rest are
written `NOT RUN (audio budget)` for a later `--resume`. The cap is never relaxed.

`--resume` skips scenarios already finished under the identical scenario and
configuration (models, profile, source fingerprint). A different configuration refuses to
mix results: use a fresh `--out`. `--concurrency` defaults to 2 (1 to 3 allowed). Live
calls share the Sarvam account (20 sockets), and each rig call holds two sockets, so use 1
while live calls run. `--verify all|fixed|none` re-transcribes the played bot audio
(saaras:v3 REST, the same oracle for both arms). `fixed` checks only the Legal lines, so
the goodbye and unsupported-claims checks are not measured and no call can PASS; `none`
also leaves the Legal check unmeasured. Use `all` for any run quoted as evidence.

`--max-minutes` caps the run's wall clock. `--max-audio-minutes` (default 30) caps billed
provider audio: streamed STT for each whole call, TTS for every synthesized bot frame and
uncached caller clip, and the re-transcribed bot audio. The preflight refuses a selection
whose reservation exceeds either cap. While running, a call starts only if the audio
already used plus the in-flight reservations plus its own still fits; otherwise it is
written as `NOT RUN (audio budget)` and `--resume` runs it later. Already finished
scenarios are not reserved again on `--resume`.

`bundle-children.env` is a plain `PHONE_X=on` list. Credential-looking names are refused.
The arm keys (master, STT/TTS model and voice) are owned by the rig.

Exit codes: 0 every call PASS (or, for compare, MEASURED with at least one improvement);
2 usage, budget or setup error; 3 anything else.

## Outputs (per scenario, under `--out`)

- `audio.wav`: stereo, one shared clock, caller left, bot right (16 kHz).
- `result.json`: the verdict, metrics, a per-turn timeline (caller speech end, STT
  final, LLM first token, TTS first frame, first audible bot audio, bot audio end), any
  cut, cancel or fallback, the coordinator's own log records and ownership trace, the
  in-memory ledger (boundaries and events), the bot audio as re-transcribed, the
  effective configuration (model ids, VAD/EOU kind, shims) and the limitations.
- `report.json` per run (with `audio_minutes_used` and `not_run`), and `preflight.json`.
- `compare` writes `comparison.json` / `comparison.md`: a per-call transition table
  (today -> new: `fix`, `regression`, `unproven`, `same`), per-metric deltas and the calls
  still failing on the new arm. The status is FAIL on any regression (a call that passes
  today and not on new, a new failure kind, a worse paired count, or p50/p90 latency more
  than 0.3 s slower), INSUFFICIENT if any call is unpaired or unproven, else MEASURED;
  `improved` is true only for MEASURED with at least one fix or lower count.
  `new_arm_all_pass` says whether every new-arm call passed.
- Keys are redacted from every file, and the trace never holds a key.

Verdicts: each scenario declares its expected outcomes: latency max 7 s, no dead air over
4 s or 7 s, talk-over and cut limits, no lost or misattributed answers, no unjustified
follow-ups or repeats, the fixed Legal lines heard word-exact, a goodbye at the end, no
provider errors, and a terminal intent or gate outcome where relevant. Dead air also
counts a silent gap inside the bot's side of the call (one bot line ends, the next starts,
no caller audio between) and a playout underrun. Bot follow-ups are capped at 1 per
question and 2 per call, and a repeat is also counted when the re-transcribed audio of a
screening line re-asks an earlier one, whatever the coordinator's label says. Each caller
line has an oracle role: only an `answer` must land in its question's boundary; a
`request` (repeat please, a counter-question), a `terminal` line (opt-out, callback) and a
`non_answer` (refusal, hostility, backchannel, noise) need no owner, and the caller waits
for the bot's reaction before going on. The status is FAIL on any breach, and
INSUFFICIENT if a measurement is missing or a per-run parity warning applies (energy VAD,
EOU fallback, S03/S10 shim). It is PASS only if everything was measured. The declared
harness limitations (listed below and in each scenario) are reported next to the verdict
as `limitations` with `qualified: false`; they do not block PASS, so a clean call on a
production-parity host (Linux with real Silero and v1-mini) can PASS. A heard Legal line that does not match
is held as INSUFFICIENT with the diff (`legal_mismatches`), because STT error is not proof
that the TTS dropped a word. Listen to the audio.

Bot-name allowance in the Legal read-back (2026-11-29). The checking STT spells the
bot's own name "Christie" where the Legal text says "Christy". Re-checked on the full
2026-11-29 runs: the new arm had 43 Legal read-back mismatches, 39 of them only this name;
the baseline arm had 14, 5 of them only this name. The other 4 new-arm mismatches are real
word differences and still hold the call INSUFFICIENT ("Kickstart" heard as "Geekstart",
"your" as "a", "I'll let you" as "I will let you", and one call with both "Christie" and
"is" heard as "for"): someone must listen to those calls. The text sent to TTS is still
compared byte for byte by the simulator and the Legal pins; only the read-back comparison
tolerates it. The allow-list is `LEGAL_NAME_HOMOPHONES` in `tools/m036_live_evidence.py`:
`christy` may be heard as `christie`, in the same word position, and nothing else. Any
other word difference (a plural, a replaced, inserted or dropped word, a title such as
"Mrs.", another spelling such as "Kristy", the name heard anywhere else) still holds the
call INSUFFICIENT. Accepted homophones are counted per call as `legal_name_homophones`, so
a report shows how often the allowance was used. Widening the list is a reviewed code
change with a test, never a runtime setting.

## Measured with real providers (2026-11-28 night, Windows host, today arm)

today arm = saaras:v3 + bulbul:v3 `simran`, every M036 fix off, `--verify all`, Silero on
onnxruntime, EOU `min` bound (VAD-only endpointing). Every call is INSUFFICIENT for the
EOU parity warning alone; the breaches below are real FAIL conditions.

| | smoke (1 question, concurrency 1) | interrupt_every_line (concurrency 2) | real call f0f90f23, 15 lines (concurrency 2) |
|---|---|---|---|
| reply latency, caller speech end to first bot audio | 2.12, 2.11 s | p50 2.16 s, p90 2.98 s (4 turns) | p50 1.82 s, p90 2.85 s (12 turns) |
| caller speech end to STT final | 0.70, 0.90 s | 0.69 to 0.83 s | 0.56 to 0.86 s typical |
| STT final to LLM first token | 1.03, 1.03 s | 0.57 to 2.13 s | 0.52 to 1.59 s typical, one 3.2 s |
| LLM first token to first bot audio | 0.38, 0.19 s | 0.18 to 0.43 s | 0.20 to 0.51 s, one 1.42 s |
| speech end to turn callback (SDK log) | 0.90, 1.00 s | 0.79 to 0.89 s | 0.78 to 0.94 s (one 1.19 s) |
| Legal disclosure re-transcribed word-exact | yes | STT heard "Hi, Mrs. Christie" (held INSUFFICIENT, listen) | yes |
| barge-in | none | 4 of 4 lines cut, each only when the caller's STT FINAL arrived (0.7 to 0.8 s after the caller stopped); talk-over 4.74 s | 2 bot lines cut in Q&A: the bot replied to a mid-utterance final ("Yeah" ... "Yes the world") |
| playout underruns | 0 | 0 (before the event-loop fix: 8, up to 1.2 s, inside the Legal opener) | one 0.24 s |

Production comparison (115 real calls, per-call medians from the export): reply latency
median 2.60 s (p90 3.26 s), speech end to turn callback 1.07 s (p90 2.00 s), speech end to
STT final 0.87 s, LLM first signal 0.76 s. The same call f0f90f23 in production: latency
median 2.77 s, speech end to turn callback 2.00 s. Most of the rig's ~1 s gap is the EOU
fallback (production waited the 2.0 s max on that call's turns; the rig commits at the
min), the rest is the missing SIP/LiveKit transport. The STT and LLM stages match
production closely.

Barge-in finding (production code on real STT, so it carries over): Sarvam streaming STT
emits FINAL transcripts only, and production gates a barge-in on 3 words
(`PHONE_MIN_INTERRUPTION_WORDS`), so the bot keeps talking over a candidate who barges in
until Sarvam closes the caller's segment (about 0.7 s of caller silence).

## Runtime and cost per 10 scenarios

Measured 2026-11-28 with real providers (absolute playout pacing): a two-line invented
scenario runs about 50 s and bills about 2.0 audio minutes (STT 0.75, TTS 0.8 including
the caller clips, re-transcription 0.5); a 15-line real call runs about 3.8 minutes and
bills about 8 audio minutes (STT 3.8, TTS 2.1, re-transcription 2.1), with about 12
interviewer and 4 judge LLM requests. The preflight reservation is about twice these
figures. The older estimates below predate the pacing fix.

The audio runs in real time. In the smoke run (with the old, slow playout pacing, see
above, so these are upper bounds) a one-question call took about 55 to 60 s, each
generated bot line played for about 11 s, and the gate (disclosure and consent) took
about 17 s. A
two-question invented scenario runs about 1.5 to 2.5 minutes, so 10 scenarios take
**about 20 to 25 minutes of wall time at concurrency 1** (about 12 at concurrency 2). Real
corpus calls have 13 to 21 lines and run 5 to 10 minutes each.

Provider usage per 10 invented scenarios (measured rates):
- **Sarvam streaming STT:** about 20 to 25 minutes, because the whole call is streamed.
  Re-transcription adds about 8 to 10 minutes; `--verify fixed` adds about 2.5.
- **Sarvam TTS:** about 8 to 10 minutes of bot speech, plus caller speech once (it is cached
  across arms and runs).
- **LLM:** about 4 to 6 calls per scenario, so 40 to 60 calls of at most 16k tokens each.

`--preflight-only` prints a conservative reservation, and the run refuses to start if the
reservation exceeds `--max-minutes`. Multiply the minutes and tokens by the account
tariff: the rig does not invent a currency figure.

## Ledger (bundle integration)

`rig_client_class` is the bundle's S12 `StrictPhoneApi` for one call (attempt =
session = `RIG_IDENTITY`, dispatch epoch `RIG_EPOCH`). It accepts exactly production's
`phone.PHONE_WORKER_EVENTS` (so a live call's truthful `assessment.aborted` applies),
enforces consent before assessment, ordered CAS on the plan keys, identity and epoch
fences, and records every refusal or unmodelled endpoint (dial, database, ...) in
`violations` as a code without text, failing closed like the real server. `result.json`
carries `api_events` (posted worker events), `api_calls` (ordered operations) and
`api_violations`; any violation on the call's own leg is a FAIL
(`api ledger violations: N`). It replaced the superseded S12 scaffold's
`strict_client_class` (whose refusals raised inside production code).

## Integration point for S12's in-memory session seam

`m036_live_providers.sdk_io()` is the only transport the rig hands to `AgentSession`: an
`io.AudioInput` that sends real-time 20 ms caller frames, and an `io.AudioOutput` that
reports audible playout (first frame, end, cut on `clear_buffer`). If S12 gains a shared
real-`AgentSession` in-memory IO seam, replace `sdk_io()` with it as long as that seam
keeps real-time caller frames and playout timing. `RealProviders._run` and the evidence
code do not change.
