# M036 S12 PHONE A-to-Z simulator

Test-only harness. No production worker imports it (a test enforces this), it
never dials, never touches a database, the ATS or the worker API, and it starts
only when the operator shell has BOTH `PHONE_M036_BUNDLE=on` and
`PHONE_M036_SIMULATION=on` plus an explicit `--mode` and a fresh `--out`
outside every git checkout. Raw-derived artifacts (traces, transcripts,
prompts) stay in `--out`; never commit them.

## What runs, and what is substituted

Every simulated call runs the production `agent._run_phone_session` end to end
on the REAL livekit-agents 1.6.4 `AgentSession`: the gate and consent, the
native screening coordinator, every production event handler
(`speech_created`, agent state, playout, interruption), the real `say()` and
generated-reply paths, first-audio watchdog, item persistence, Q&A, closing and
teardown, with the interviewer LLM built by `_build_phone_interviewer_llm` and
the production gate/coverage/Q&A judges.

Substituted edges (listed in every result under `substitutions`; every
requirement row that depends on them stays INSUFFICIENT):

| Edge | Simulator | Not measured |
|---|---|---|
| Room / SIP | in-memory room, one SIP participant | SIP signalling, carrier behaviour |
| Audio in | scripted VAD boundaries + STT interim/final (`tools/m036_simulator_sdk.py`) | acoustics, noise, Sarvam STT accuracy/latency |
| Endpointing | SDK VAD-silence endpointing | EOU turn-detector model |
| Audio out | silent paced TTS + paced playout with real SDK playback callbacks | Bulbul voice, codec, clipping, handset |
| Transcript sync | plain text sink (no TranscriptSynchronizer) | word-level truncation of interrupted lines |
| Worker API | `StrictPhoneApi` (identity, epoch/leg, consent-before-write, ordered CAS, terminal refusal, callback store) | real SQL/RPC behaviour |
| Recording, room deletion | inert spies | recording audibility |
| Browser persistence | counting spy that refuses every call (`browser_persistence_calls`) | - |
| Reconnect | one scripted microphone and one leg-attributed API client (`LegClient`) per SIP leg | real SIP re-INVITE |

### Seam for the audio rig (S17)

`tools/m036_simulator_sdk.py` is the reusable seam: `CandidateChannel` +
`scripted_vad`/`scripted_stt` (input), `memory_tts`/`TtsLedger`,
`memory_output`/`OutputLedger` (paced playout, `on_playback_started` /
`on_playback_finished(interrupted=...)`) and `memory_text_output`/`SpokenLedger`
(every spoken line). `tools/m036_simulator_session.InMemorySession` shows how
to swap only those edges into the production `AgentSession` via
`patch.object(agent, "AgentSession", ...)`. An audio rig replaces `memory_tts`
with the real Sarvam TTS and `memory_output` with a recorder; nothing else
changes.

## Candidate behaviour and provenance

Answer ownership is read from the transcript, not from the export's
`progress` ranges (they use another turn numbering): a bot turn asks the plan
question it best matches by word overlap (plan order, at most two ahead),
each candidate turn belongs to the latest question asked before it, and lines
after the end-of-plan invite (or an older call's closing line) are unowned
Q&A. The role title the real bot named in its gate role line is passed as the
worker context's `role_title`.

`CandidateScript` replays EVERY historical candidate turn of the source call
in order: gate turns, barge-ins (the turn after an `[interrupted question]`
bot line is spoken over the bot's next line), split finals back-to-back,
corrections as separate later turns, repeat requests, silence. Each delivered
line carries a provenance:

- `historical_verbatim` (and `_out_of_phase`, `_forced_chronological`,
  `_model_matched`): the exact historical words;
- `repeated_own_answer_after_reask`: the bot re-asked the same uncommitted
  question (reconnect, unheard); the candidate repeats its own evidenced words
  once;
- `reformulated_from_evidence` (provider mode): the candidate model answered a
  NEW probe only from this call's cited utterances; numbers must already exist
  in the cited evidence or the reply becomes a decline;
- `declined_no_evidence`: no evidence exists; never invented;
- `synthetic_close_control`, `labelled_persona_control`: labelled controls.

The candidate model never sees the verdict, assessment, resume profile, judge
rubric or flags. A call is `full_session` only when it completed, every source
turn was consumed or explicitly accounted for, the evidence audit passed and a
played goodbye was observed. Otherwise it is reported partial, with counts.

## Evidence audit (per call)

`tools/m036_simulator_audit.py` checks, against the in-memory persistence
ledger (items + question boundaries):

- every delivered candidate-evidence line (verbatim history, a repeat of the
  candidate's own words after a re-ask, and a model reformulation of cited
  utterances) is persisted, and a plan-owned answer lands in ITS OWN question
  boundary (`wrong_owner`, `lost_from_boundary`, deleted answers FAIL);
  repeat/presence requests (`control_utterance_persisted`) and Q&A after the
  plan (`post_plan_persisted`) are labelled, not losses. Matching is on whole
  words; an answer of three words or fewer must be the whole turn (or its
  start/end), so "Yes" never matches "yesterday";
- facts whose question the bot moved past before the candidate gave them
  (`skipped_question_turn_ids`) are a measured metric in the "Mandatory
  current-question evidence" row, never silently accounted;
- Legal copy: every spoken line that is (or nearly is) a Legal line
  (disclosure, recording sentence, refusal, opt-out, consent re-asks, AI
  identity) must carry it byte for byte (`legal_byte_mismatches`); a consent
  grant needs an affirmative last reply (`false_consent` for a refusal or no
  reply, `ambiguous_consent` counted) and the recording sentence spoken before
  the grant;
- the end-of-screening questions invite on completed calls
  (`invite_delivered`), and zero hits on the must-not-say claim bank
  (`claim_list_hits`: pay commitment, salary acceptance, joining-date
  commitment, selection guarantee, guaranteed follow-up, invented rounds);
- spoken output: `duplicate_spoken_output` (identical consecutive lines, no
  candidate words between), `permitted_requested_repeats`,
  `reasked_after_answer`;
- hard fake-API violations (wrong key, stale cursor/epoch, write after
  terminal, write before consent, conflicting duplicates);
- played goodbye, TTS errors, live tasks at teardown.

Every non-off arm is compared with its PAIRED off run (same source or
scenario, same seed): a failure code off also has is `inherited`, one off
does not have is `new`. Exit status: 1 for a new failure, a broken harness, a
master-OFF isolation FAIL or any cap refusal; 4 when only inherited baseline
failures remain (the strict release gate `release_gate` is FAIL: the owner's
rule allows zero failures, new or inherited); 3 when a negative control is
not detected; 0 when clean.

## Scenario bank

24 synthetic scenarios (`tools/m036_simulator_scenarios.py`), each with a
scenario-specific check and a MINIMAL negative control built from a healthy
result for that scenario (`healthy_result`, `negative_control`): drop the
correction, add a pay or date promise, remove the booking, count imaginary
audio as a goodbye, apply an old-leg CAS write, and so on. Tests prove each
check accepts its healthy result, rejects its control, and that the generic
completion/boundedness checks alone do NOT reject the control.
`late_old_leg_events` dispatches the second leg while the first leg's session
task is still tearing down and holds the old leg's API calls until the new leg
has begun, so real late callbacks of the old session reach the fake API; each
write is attributed to its leg (`old_leg_writes`), and an applied old-leg
state write (CAS, probe, completion, callback) or event fails the check. A
scenario that observed no late old-leg write fails as vacuous.

## Profiles (target arms)

The harness switch is never a target setting: each unit runs in an isolated
child process whose environment is the `fly.phone.toml` baseline (real-service
names removed) + the effective speaker/judge settings + ONE arm. Default arms:

- `off`: master off;
- `on`: master on + every M036 child flag DECLARED in this tree's schema on
  (on a slice branch that is only the master; on the integrated tree, all real
  children);
- `master-off-children-on`: must equal `off`. It is in the default
  `--variants`. In deterministic mode, for every conversation state both
  runs reached, every speaker request's prompt policy (every instruction,
  per-turn developer instructions included, and the request kwargs) must be
  byte-identical; speaker settings must match; an identical conversation
  trace must produce identical CAS commits. Any breach is an isolation FAIL
  (own report row "Master-OFF isolation (byte-identical)", exit 1).
  Real-time runs can take a different path even off against off (measured: 2
  of 8 corpus pairs, a candidate line landing a few ms before or after the
  bot starts speaking); those are reported as `path_divergences`, and the
  policy check still covers every state both paths shared. The SDK also
  orders a per-turn instruction before or after its user message run to run,
  so the request digest compares conversation and instructions as two
  ordered sequences. Negative controls are detected the same way (a policy
  change on a shared state), so a path divergence never passes for one. A
  complete deterministic run without a master-OFF arm is refused;
- surgical-OFF arms have no byte-identical expected baseline (they are
  meant to differ from both off and on); they attribute effects and are not
  part of the isolation check;
- `--surgical-off`: one arm per declared child with only that child off.

`--profiles <json>` supplies explicit arms (`off` and `on` required; declared
`PHONE_*` switches on/off, bounded config values, provider settings).
`--negative-control [static|turn]` adds a deliberate change to the `on` arm
only: `static` changes the static system prompt, `turn` changes ONLY the
per-turn developer instructions (`add_turn_instruction`). The run exits 3
unless the OFF/ON comparison reports it.

## Commands

```powershell
Set-Location '<tree>\app\voice-livekit'
$env:PHONE_M036_BUNDLE='on'; $env:PHONE_M036_SIMULATION='on'
# Deterministic (no keys, no network): plumbing/regression evidence only.
C:\tmp\r1v\Scripts\python.exe tools/m036_phone_simulator.py --mode deterministic --source-dir C:\tmp\rca-spa\calls --variants off,on,master-off-children-on --seeds 17,29 --speed 10 --concurrency 8 --scenarios --out C:\tmp\m036-sim-det
# Provider: production speaker + judges + candidate model through the metered transport.
# Run the deterministic command above on the SAME commit first: it is the
# byte-isolation proof. Provider replies are not reproducible, so provider runs
# pair off with on only (a master-OFF provider arm would cost half as many
# sessions again without a byte comparison it could pass or fail).
C:\tmp\r1v\Scripts\python.exe tools/m036_phone_simulator.py --mode provider --env-file C:\tmp\rca-spa\sim.env --max-model-calls 46000 --self-check --source-dir C:\tmp\rca-spa\calls --variants off,on --seeds 17,29 --speed 10 --concurrency 8 --scenarios --evaluate --teacher-forced-turns 16 --out C:\tmp\m036-sim-provider
# Smoke: an explicit subset (report marked subset_run, never PASS):
#   add --limit-calls 2 --seeds 17 (or --call-ids <id>,<id>) and a small --max-model-calls
```

### Today's-bot baseline now, ON arm later

Production opens with the conversational identity turn ("... Am I speaking
to <name>?", 115 of 115 corpus calls) but `fly.phone.toml` leaves
`PHONE_GATE_FLOW` unset, so every today's-bot provider run passes
`--setting PHONE_GATE_FLOW=conversational` (approved non-secret settings
only; recorded in `projection.json` `effective_settings`). `--speed 1` keeps
the candidate's split-answer gaps and think time in real time against the
real endpointing delays and model latency (at `--speed 10` a 0.25 to 0.9 s
gap between split finals becomes 25 to 90 ms, under every endpointing delay,
so split-answer and cut-question failures are under-produced).

```powershell
# 1. OFF-only baseline on today's bot (a complete provider run; no evaluation):
C:\tmp\r1v\Scripts\python.exe tools/m036_phone_simulator.py --mode provider --env-file C:\tmp\rca-spa\sim.env --setting PHONE_GATE_FLOW=conversational --max-model-calls 21000 --max-calls-per-session 90 --self-check --source-dir C:\tmp\rca-spa\calls --variants off --seeds 17,29 --speed 1 --concurrency 4 --out C:\tmp\m036\sim-baseline\out
# 2. Later, on the integrated bundle tree: the ON arm paired with that baseline.
#    --baseline-dir imports every completed baseline OFF unit (same manifest,
#    speed, effective settings; the baseline's per-session cap is reused) and
#    runs only what is missing. Same seeds, same call set.
C:\tmp\r1v\Scripts\python.exe tools/m036_phone_simulator.py --mode provider --env-file C:\tmp\rca-spa\sim.env --setting PHONE_GATE_FLOW=conversational --max-model-calls 36000 --self-check --source-dir C:\tmp\rca-spa\calls --variants off,on --seeds 17,29 --speed 1 --concurrency 4 --baseline-dir C:\tmp\m036\sim-baseline\out --evaluate --teacher-forced-turns 16 --out C:\tmp\m036\sim-on
```

`report.json` of step 2 is the OFF/ON comparison (`comparisons`,
`baseline_comparison` new/inherited, `requirements`, `release_gate`);
`projection.json` records both tree commits (`tree_commit`,
`baseline.tree_commit`) and `report.json` the baseline's request usage
(`baseline_provider_usage`).

- `--env-file`: KEY=VALUE only (never sourced). Approved settings and keys are
  used; other names are ignored (their names are listed in the projection,
  values never reach a child). Keys are never printed, logged or stored; a
  result containing a key is withheld.
- Budget: a projection (units x `--estimate-per-session` + self-check +
  evaluation) is printed before any request; exceeding `--max-model-calls`
  stops the run. Evaluation counts only OFF/ON CALL pairs (115 x 2 seeds =
  230; scenarios are never evaluated) at 2 blind passes + 4 x
  `--teacher-forced-turns` per pair, and is reserved BEFORE the per-session
  cap is derived (per-session = (cap - evaluation - self-check) / units). The
  documented provider command projects 27,800 + 15,180 + 2 = 42,982 of
  46,000 with a 55-request per-session cap; confirm after the pilot measures
  eligible turns. Every request is charged BEFORE it is sent in a durable
  SQLite journal (`journal.sqlite`) with a per-call cap; failures and retries
  stay charged. A request the journal refuses is recorded (observation
  `cap_refused`, `cap_refused_requests`), the run is `cap_exhausted`, never a
  `full_session`, excluded from every qualification row and from evaluation,
  and the report cannot PASS (exit 1).
- `--resume`: completed units are never re-run; failed attempts are kept
  under `failures/`.
- `--evaluate` (provider): teacher forcing (two draws per arm per eligible
  captured speaker request, exact captured messages and settings; a request
  pair is eligible ONLY while both arms describe the same conversation, i.e.
  identical user/assistant history, so the draws differ only by policy;
  index-paired requests after the conversations diverge are excluded as
  `context_diverged`), two blind
  judge passes per OFF/ON pair (labels hidden, order swapped, source-cited
  errors), and export of every simulated transcript in the corpus export shape
  to `evaluation/scoring-cases/` for the S05 non-writing scorer
  (`app/api/scripts/m036-score-replay.ts`). Each case carries the per-item
  ledger with its real gate marks (production scores `is_gate = false` turns
  only), the boundary ledger as `progress` in production's
  `phone_session_progress` shape (question_key, question_index,
  source_event_id, turn_count = number of boundary turns, disposition, plus
  one `volunteered_with_evidence` row per covered key as 0086 writes) and the
  role title the real bot named in its gate line (`role_title`). `--scorer-command '["node", ...]'` runs the scorer on that
  directory; without it the score rows stay INSUFFICIENT. A simulated case has
  no stored assessment, so use the fresh-inference adapter
  (`app/api/scripts/m036-score-fresh.ts`, `docs/runbooks/phone-m036-s05.md`). Both judge passes use the configured judge model (independent
  passes, not independent models) and always require human adjudication.

## Outputs

`manifest.json` (hashed source manifest), `projection.json` (budget and
non-secret effective settings), `profiles.json`, `runs/<run_id>.json` (trace,
candidate provenance, ledger, audit, provider observations with TTFT / first
sentence / total, prompt snapshots), `index.json`, `report.json` (every frozen
PASS-table row; missing data or empty denominators are INSUFFICIENT;
deterministic numbers are diagnostic only), `journal.sqlite`, `evaluation/`.

## Timing layers

- `tests/test_m036_timing_bank.py`: one virtual clock owns coordinator
  monotonic time, wall dates, callback-date resolution, judge/provider breakers
  and event-loop deadlines (`tools/m036_simulator_clock.production_clock`),
  with the resumption, +/-1 ms boundary, same-tick, watchdog and teardown bank.
- Full conversations run in real time for model latency, judges, watchdogs and
  silence timers; only audio playout and the candidate's speech/think time are
  sped up (`--speed`). Provider text latency (TTFT, first sentence, total) is
  measured per request; TTS/first-audio/handset latency needs the audio rig.

## Tests and CI

- Bare Python: `tests.test_m036_phone_simulator`,
  `tests.test_m036_simulator_evidence`, `tests.test_m036_timing_bank`.
- Real SDK (`M036_SIMULATOR_SDK_REQUIRED=1`, a skip fails CI):
  `tests.test_m036_simulator_sdk` in the requirements venv.
- `.github/workflows/quality.yml` compiles every `tools/m036_*.py` and runs the
  real-SDK suite in the voice job.

## Known limitations

- Text simulation cannot prove acoustic recognition, simultaneous speech, SIP
  delivery, recording audibility or handset playback.
- Export progress ranges are a reconstructed association. Deterministic mode
  replays history verbatim against the simulated bot's own question order, so
  a historical answer can land on a different question than in the original
  call; provider mode lets the candidate model decide when history does not
  fit. Neither is a recovered audio timeline.
- The export carries no worker context beyond what the transcript shows: the
  simulated bot gets the role title only (no candidate name, role focus,
  interviewer instructions or resume facts), so production turns that depend
  on them (a resume-employer check, addressing the candidate by name) are
  not reproduced.
- Residual names/employers in the anonymised exports are not machine-scrubbed;
  emails and phone numbers are scrubbed before judge/scorer requests.
