# Phone M036 S17: live-like audio test rig

Test-only. The rig plays a scripted caller (synthesised speech, 8 kHz phone band,
optional line noise, pauses and barge-ins) into the real phone conversation code and
measures what the bot actually said and when. It never dials, never opens a LiveKit
room or SIP leg, and never writes to a database. It never calls the worker API either:
the call record lives in an in-memory ledger built on S12's strict client.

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
In a checkout that does not yet have the S03 (`phone_stt.build_phone_stt`) or S10
(`phone_tts.build_phone_tts`) seams, the new arm uses a labelled constructor shim. That
shim adds a warning, and plain saaras:v4 on plugin 1.6.4 does not put the phone VAD
parameters on the wire. In the bundle the seams are present, and the production code picks
the new profile itself from the flags.

Labelled fallbacks (each adds a warning, and any warning turns PASS into INSUFFICIENT):
- **Windows host.** `livekit-local-inference` (Silero VAD and the turn-detector-v1-mini
  EOU) crashes on Windows; `C:\tmp\r1v` carries a stub. On such a host the rig uses an
  energy VAD (50 ms start, 250 ms end, the same as Silero's defaults) and VAD-silence
  endpointing. Production's audio EOU can only wait longer than this, so latencies
  measured on Windows are a **lower bound**. On Linux (CI, Fly) the real Silero and
  v1-mini run, and the rig detects this.
- The consent answer is classified with the keyword classifier
  (`agent.classify_answer_text`) on the committed turn, not with the LLM gate judge, so
  the consent latency excludes the judge's round trip.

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

## Measured smoke (2026-11-28, Windows host, `smoke` scenario, concurrency 1)

These figures predate the playout fix: bot audio was paced with relative 20 ms sleeps,
which ran about 1.5x slower than real time on Windows and inserted silence into the bot
track. Bot line lengths and call wall times below are inflated; the reply latencies
(caller speech end to first bot audio) are not affected. Re-measure before quoting them.

| | today (v3 / bulbul:v3 simran) | new (v4 / bulbul:v4-flash simran_en_conversation) |
|---|---|---|
| self-check | tts, stt, llm OK | tts, stt, llm OK |
| call wall time | 54 s | 61 s |
| reply latency (caller speech end to first bot audio) | 1.95 s, 2.19 s | 2.22 s, 2.36 s |
| consent answer to next bot audio | 1.66 s | 1.64 s |
| caller speech end to STT final | 0.75 s, 0.84 s | 0.77 s, 0.69 s |
| STT final to LLM first token | 0.84 s, 1.14 s | 1.25 s, 1.48 s |
| LLM first token to first bot audio | 0.36 s, 0.20 s | 0.20 s, 0.19 s |
| Legal disclosure re-transcribed word-exact | yes | not checked (`--verify none`, audio budget) |
| verdict | INSUFFICIENT (Windows VAD/EOU fallback only) | INSUFFICIENT (fallback, S03/S10 shims, no verify) |

These are two turns per arm: they prove that the rig works, not that one arm is better.
The LLM time dominates the gap between the arms and changes from call to call.

## Runtime and cost per 10 scenarios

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

## Integration point for S12's in-memory session seam

`m036_live_providers.sdk_io()` is the only transport the rig hands to `AgentSession`: an
`io.AudioInput` that sends real-time 20 ms caller frames, and an `io.AudioOutput` that
reports audible playout (first frame, end, cut on `clear_buffer`). If S12 gains a shared
real-`AgentSession` in-memory IO seam, replace `sdk_io()` with it as long as that seam
keeps real-time caller frames and playout timing. `RealProviders._run` and the evidence
code do not change.
