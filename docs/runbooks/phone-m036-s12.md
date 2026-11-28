# M036 S12 PHONE simulator

This is an offline PHONE harness, built before the bundle and run again on the
exact integrated release tree by S11. Its deterministic results are diagnostics,
not production-model, acoustic or release qualification. It does not authorize
candidate activation, merging or deployment. Production workers never import
these tools. No production runtime, Legal strings, candidate records, historical
assessments, browser/R1 files or SDK dependencies change in this slice.

## Flags and isolation

`PHONE_M036_BUNDLE` and `PHONE_M036_SIMULATION` both default to `off` in the voice
schema, example and phone manifest. Only trimmed, case-insensitive `on` enables a
flag. The public CLI requires both ON plus explicit `--mode` and `--out`. Master
OFF overrides child ON. The simulation child has no worker metadata route.

Harness authorization is separate from target profiles. The parent launches
OFF and ON in separate processes with a small environment allowlist and no
inherited model, API, database, cloud or ATS credentials. Target OFF has master
OFF; target ON has master ON. Both targets have simulation OFF. Existing flags
keep their production defaults; this checkout does not contain the complete
M036 child-flag release profile. An ON target here cannot establish integrated
all-ON or surgical-OFF qualification.

## Local deterministic run

From `app/voice-livekit`, with the bare Python 3.12 environment:

```powershell
$env:PHONE_M036_BUNDLE='on'
$env:PHONE_M036_SIMULATION='on'
C:\tmp\m017-py\Scripts\python.exe tools/m036_phone_simulator.py --mode deterministic --source-dir C:\tmp\rca-spa\calls --variants off,on --seeds 17,29 --out <fresh-protected-directory-outside-git>
```

Use a fresh protected output directory every time; previous failures are retained.
On POSIX the leaf is created with mode `0700`. On Windows it inherits its parent
ACL: inspect `Get-Acl <parent>` before using a real corpus and permit only the
owner, SYSTEM, Administrators and the authorized sandbox identity. The local
corpus run used the inspected private user TEMP parent. Inheritance is not an
automatic ACL audit of arbitrary future output paths.
Exactly 115 distinct source IDs are required. Both arms run with each of two
seeds: 460 corpus attempts. Invalid JSON, duplicate members or IDs, missing
plans, invalid progress, absent inputs or an incorrect file count stop the run.
Explicit null progress is retained as unavailable evidence, not silently
excluded. No source files are rewritten. Logs print counts and hashes only.

The manifest includes source hashes, question plans, candidate evidence and
provenance. Treat it and all per-call artifacts as sensitive: they remain outside
git. Residual names, employers and contact information have **not** been approved
for external inference. Never attach these artifacts to a PR. Repository tests
use synthetic exports only.

The extractive candidate preserves source words, garble and correction order.
Multiple same-key source fragments are currently aggregated into one reconstructed
answer, with individual provenance retained. This preserves literal order but
does not replay the historical exchanges between fragments or their correction
timing. Completed counts therefore mean aggregated reconstructed conversations,
not faithful historical A-to-Z replays.
Question associations reconstructed from progress ranges are labelled; ambiguous,
gate and unassigned turns remain in the manifest and cannot supply invented
answers. New probes receive unknown/decline rather than the next historical
answer. Synthetic gate consent is an explicit test control and cannot establish
consent in any historical source call.

The deterministic transport drives the real gate, native coordinator, prompt
assembler and streaming guard using in-memory API/CAS and SDK event proxies.
It captures fixed copy separately, including simulated delivery events, current
objective, boundaries, counters, fact provenance, failure outcomes and teardown.
An observed fake playout is an audible proxy only. A task cancelled by emergency
cleanup must not count as natural teardown. Completed text paths cannot certify
pickup acoustics, recording audibility or handset delivery.

## Evidence and later inference adapters

`tools/m036_simulator_evidence.py` supplies network-free adapter contracts:

- Teacher forcing uses exact captured system, user, assistant and developer
  messages and production speaker settings; two draws per eligible turn per arm.
  Exclusions require reasons. It measures wording, not the changed conversation
  path. Captured prompt/settings hashes allow comparisons without logging them.
- Two distinct judge adapters receive A/B transcripts with arm, model and verdict
  metadata removed. The second judge sees reversed order. Seven dimensions use
  concrete dimension guidance and five-point anchors. Both receive the same
  reviewed scrubbed, arm-neutral source/approved-role/evidence-limit reference
  packet; verdicts are disallowed reference kinds. Every reported error needs a
  valid transcript-turn citation; factual/evidence errors additionally require
  reference IDs from that packet.
  Human adjudication remains mandatory, including critical cases, changed scoring
  verdicts, disagreements and at least 20 worst new outputs.
- The non-writing scoring bridge requests both `buildScorecardPrompt` and
  `buildResumeIntegrityPrompt` for historical and simulated OFF/ON inputs. It
  requires builder/hash/zero-write evidence. It supplies no assessment-service,
  rescore, ATS or database endpoint. The actual S05 adapter is absent on this tree.
- A hard request budget validates the entire layer projection before its first
  request and charges failures before dispatch. It never reduces the corpus to
  fit a cap. Call-cluster bootstrap intervals resample calls, not correlated turns;
  missing and single-call denominators are INSUFFICIENT. Invoke the analysis
  separately for each required subgroup as well as the complete population.

These seams are tested with explicitly synthetic adapters. They do not implement
an authorized provider runner. `--mode provider`, `sdk` and `audio` currently stop
with `AdapterUnavailable` before reading an env file or importing test SDK stubs.
Do not substitute deterministic replies for a claimed production-model run.
Later integration must preserve the actual speaker factory, temperature 0.6,
effective model/endpoint/reasoning and production judge timeouts/fallbacks. The
orchestrator must confirm effective settings; judge model pins do not establish
speaker configuration. The owner-selected future voice is
`bulbul:v4-flash` / `simran_en_conversation`; this harness changes no voice defaults.

The later authorized run needs reviewed scrubbed inputs, provider-specific keys,
approved request projection/cap, account headroom, independent judge and scoring
settings and authorized audio clips. No Fly, database or ATS credentials belong
in that process. No external request is authorized by this implementation task.

## Timing and failure evidence

`tests/test_m036_timing_bank.py` shares one virtual clock for monotonic, wall and
event-loop deadlines. It covers 0.3/0.8/1.5/2.5-second resumptions, first-frame and
commit/watchdog boundary offsets of -1/0/+1 ms, both same-tick first-frame orders,
long/corrected/duplicate finals, protected requests, stale TTS generations, missing
VAD end, fresh quiet/new-turn recovery, missing/empty/non-interruptible handles,
drain failure/stall, TTS/output failure and disconnect cleanup. Timing is synthetic,
never recovered audio. The four inherited gate fixtures comprise **two anonymised
timelines and two synthetic shapes**; calling them four real traces would be wrong.

The current baseline can commit a correction under a duplicate old key when
first audio precedes its final at the same tick. The timing test preserves this
OFF/ON result as a known failure for the owning bundle slices. It is not a passing
ownership control. The missing-VAD-end baseline also recovers at its existing
ceiling while the speaking latch remains set; it does not satisfy the bundle's
no-recovery-over-confirmed-speech requirement. S12 changes no production policy
to hide these findings.

The CLI executes 21 limited synthetic challenge mechanisms in each arm with each
seed (84 runs) and emits all 24 labels for every arm/seed (96 rows). Silence,
reconnect-during-correction and slow/unavailable-judge mechanisms remain explicitly
unexecuted (12 rows). Every row retains its scope limits and INSUFFICIENT status;
cleanup checks cannot certify the broader scenario. The timing specifications
also distinguish listed from executed coverage. This does not replace the final
96 fully implemented adversarial sessions or real streamed cancellation, SDK and
audio evidence.

## Tests and CI

Run small groups from `app/voice-livekit`:

```powershell
C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_m036_phone_simulator tests.test_m036_simulator_evidence -v
C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_m036_simulator_scenarios -v
C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_m036_timing_bank tests.test_phone_disclosure_pinned -v
C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_event_replay_harness tests.test_phone_gate_replay -v
$env:GATE_SDK_CONTRACT_REQUIRED='1'
$env:ENDPOINTING_SDK_CONTRACT_REQUIRED='1'
C:\tmp\r1v\Scripts\python.exe -m unittest tests.test_gate_sdk_contract tests.test_endpointing_sdk_contract -v
```

This Windows sandbox creates Python 3.12 `mkdtemp(mode=0o700)` directories without
the sandbox SID. For fixture tests only, the following runner preserves inherited
temporary-directory ACLs; it changes no checked-in test or production code:

```powershell
C:\tmp\m017-py\Scripts\python.exe -c "import os,unittest; original=os.mkdir; os.mkdir=lambda path, mode=0o777, *, dir_fd=None: original(path, 0o777 if mode == 0o700 else mode, dir_fd=dir_fd); unittest.main(module=None)" tests.test_m036_phone_simulator tests.test_event_replay_harness tests.test_phone_gate_replay -v
```

From repository root with Node 22 on PATH:

```powershell
node scripts/check-env-contract.mjs
node scripts/check-env-contract.test.mjs
node scripts/validate-voice-worker-apps.mjs
node scripts/validate-voice-worker-apps.test.mjs
node scripts/quality-workflow.test.mjs
node scripts/ci-voice-test-scope.test.mjs
```

CI discovers all new test modules through the existing sharded worker inventory.
The unconditional compile list includes the four tools; they are intentionally
absent from the production Docker COPY/import closure. The existing required SDK
steps reject skips. Linux Python 3.12 with pinned SDK/plugins 1.6.4 remains the
authority. The supplied local SDK venv contains `local_inference` VAD/EOT stubs,
so its errors are unresolved verification failures, not successful SDK evidence.
Node subprocess self-tests can fail with sandbox `EPERM` even when direct
validators pass; retain that limitation for CI.

## Qualification decision

`report.json` retains all 38 frozen requirement rows and score-diff missingness.
No missing or zero denominator becomes PASS. Deterministic full-session counts
are separate from qualified provider sessions. The report remains INSUFFICIENT
and `release_authorized=false` until S11 supplies the complete integrated
measurements, independent judgments, scoring, human review and audio evidence.
There are no hidden allowances for known baseline failures or omitted sources.

## One adversarial review disposition

The requested review found split helper clients/uncaptured tool speech and false
full-session counts. The agent now binds tool callbacks and fixed speech to the
strict transport; tests cover booking success/failure and captured fixed copy.
Only completed paths with observed goodbye count as full reconstructed sessions;
named faults and incomplete paths remain separate. CLI incomplete/cleanup failures
return nonzero. Scenario cleanup checks also require natural coordinator teardown
and zero emergency cancellations, so cancelling leaked tasks cannot hide a fault
behind a final zero-live-tasks count. A negative regression test covers this.

Artifact privacy was fixed with POSIX owner-only output and an inspected Windows
protected-parent contract. Blind factual judging now requires neutral reference
evidence and valid citations. Integrated profiles and historical fragment timing
remain acceptance blockers, explicitly labelled rather than claimed complete.
The reviewer also identified missing provider/SDK/audio modes, production judge
execution, full timing/fact controls and end-to-end qualification adapters; these
remain INSUFFICIENT and require further integration work. No second review round
was scheduled.

## Local validation record (2026-11-28)

Commands below ran from `app/voice-livekit`, using the exact interpreters shown.
The inline runner only changes temporary-directory creation for tests.

| Command | Final local result |
|---|---|
| `C:\tmp\m017-py\Scripts\python.exe -c "import os,unittest; original=os.mkdir; os.mkdir=lambda path, mode=0o777, *, dir_fd=None: original(path, 0o777 if mode == 0o700 else mode, dir_fd=dir_fd); unittest.main(module=None)" tests.test_m036_phone_simulator -v` | 32 passed; includes 460 synthetic-source CLI sessions |
| `C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_m036_simulator_scenarios tests.test_m036_simulator_evidence -v` | 19 passed; includes 84 real-coordinator synthetic challenges |
| `C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_m036_timing_bank tests.test_phone_disclosure_pinned -v` | 30 passed |
| `C:\tmp\m017-py\Scripts\python.exe -c "import os,unittest; original=os.mkdir; os.mkdir=lambda path, mode=0o777, *, dir_fd=None: original(path, 0o777 if mode == 0o700 else mode, dir_fd=dir_fd); unittest.main(module=None)" tests.test_event_replay_harness tests.test_phone_gate_replay -v` | 50 passed; direct runner initially encountered the Windows temp ACL error |
| `C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_phone_stt_shadow_wiring -v` | 17 passed |
| `C:\tmp\m017-py\Scripts\python.exe -m unittest tests.test_phone_callback tests.test_phone_midcall_opt_out tests.test_phone_teardown tests.test_phone_teardown_edges -v` | 123 passed, 2 errors: Windows has no multiprocessing `fork` |
| `$env:GATE_SDK_CONTRACT_REQUIRED='1'; $env:ENDPOINTING_SDK_CONTRACT_REQUIRED='1'; C:\tmp\r1v\Scripts\python.exe -m unittest tests.test_gate_sdk_contract tests.test_endpointing_sdk_contract -v` | 9 passed, 16 errors: supplied `local_inference` VAD/EOT stubs; no skips |

From repository root, after
`$env:PATH='C:\tmp\node-v22.11.0-win-x64;'+$env:PATH`:

| Command | Local result |
|---|---|
| `node scripts/check-env-contract.mjs` | Valid |
| `node scripts/validate-voice-worker-apps.mjs` | Valid |
| `node scripts/quality-workflow.test.mjs` | 9 checks passed |
| `node scripts/ci-voice-test-scope.test.mjs` | 16 checks passed |
| `node scripts/check-env-contract.test.mjs` | Failed on subprocess `EPERM`; aborted assertion, child exit status null |
| `node scripts/validate-voice-worker-apps.test.mjs` | 49 failed assertions caused by subprocess `EPERM`/null status |
| `C:\tmp\m017-py\Scripts\python.exe -m py_compile app/voice-livekit/tools/m036_phone_simulator.py app/voice-livekit/tools/m036_simulator_coordinator.py app/voice-livekit/tools/m036_simulator_evidence.py app/voice-livekit/tools/m036_simulator_scenarios.py` | Passed |
| `git diff --check` | Passed |

The final real-source run, after the last reporting/cleanup fix, uses:

```powershell
$env:PHONE_M036_BUNDLE='on'
$env:PHONE_M036_SIMULATION='on'
C:\tmp\m017-py\Scripts\python.exe tools/m036_phone_simulator.py --mode deterministic --source-dir C:\tmp\rca-spa\calls --variants off,on --seeds 17,29 --out C:\Users\Rentorzo\AppData\Local\Temp\m036-s12-final-20261128-root
```

The final run completed 460/460 reconstructed paths, with zero incomplete/failed
runs, missing goodbyes, live tasks or fake API violations. All 230 matched OFF/ON
comparisons were identical across prompts, traces, streamed chunks, boundaries,
factory fingerprints, counters and fact diagnostics. The challenge bank had
84 executed and 12 unavailable rows with zero cleanup failures. No provider was
called. Manifest SHA-256:
`22ac4d11edc652206f9f4f92e026d9a7fcc4d164bedfa919328ae9243d5e8c76`.

The run found 132 assigned source turns unconsumed and 184 supplied source turns absent
from boundary text. These are unresolved diagnostics: the helper omits the outer
worker's transcript-item persistence, so boundary absence proves neither
production transcript loss nor preservation. All 1,968 candidate source turns
remain in protected provenance, including 951 unassigned turns. No raw-derived
content is included in this runbook.
