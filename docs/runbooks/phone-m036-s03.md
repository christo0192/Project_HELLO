# M036 S03: atomic Saaras v4 and streamed STT rehearsal

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice ships dark. Local unit and SDK contracts do not establish streamed
accuracy or authorize activation. Qualify and release the complete M036 bundle
together; do not activate this slice separately.

## Flags and rollback

| Flag | Default | Effective ON behavior |
| --- | --- | --- |
| `PHONE_M036_BUNDLE` | `off` | Master prerequisite for both children. |
| `PHONE_SAARAS_V4` | `off` | Select Saaras v4 and its checked phone config atomically. |
| `PHONE_STT_FINAL_METRICS` | `off` | Emit text-free main-lane final diagnostics. |

Only trimmed, case-insensitive `on` enables a flag. Unset, empty, `off`, `false`
and invalid values disable it. Master OFF overrides children ON. OFF preserves
the existing `SARVAM_STT_MODEL` override semantics and provider kwargs. The
release baseline must clear stale overrides and explicitly use `saaras:v3`.
Fly secrets can override manifest values; check effective configuration during
the complete bundle release. The full profile enables both children. Rollback
uses the complete bundle's dark profile with the master OFF.

## Isolation and compatibility

The phone adapter uses a private config copy and private stream URL helper.
It never edits installed packages or the SDK's process-global `MODEL_CONFIGS`.
Browser/R1 constructors retain their original behavior in either initialization
order. An SDK-native v4 entry is preserved. The copied v3 profile is checked
against the pinned Sarvam plugin 1.6.4 and its private function shapes before
use. Native v4 must also support the inherited language. Unsupported versions/shapes
select the explicit known v3 profile and produce a release-blocking diagnostic;
if a safe v3 profile cannot be established, construction fails closed.

Keep the existing language and phone VAD settings: threshold `0.55`, negative
frames `22`, window `28`. The actual v4 phone URL must include
`mode=transcribe` and these parameters. URL inclusion proves transmission only;
it does not prove the provider applies these parameters. No keyterms, shadow
stream, endpointing/interruption changes, or SDK upgrade are included.

The private adapter remains local during connection-method re-entry and when
the owner recreates a stream. The pinned SDK exits its connection method on an
`update_options` event; the tests do not claim an automatic reconnect loop.

Diagnostics observe session-delivered events only. `final` counts delivered
finals (including empty finals), `empty_final` counts delivered blank finals,
and `fragment` counts additional nonempty finals within one observed speech
segment. `no_final` counts a segment with no nonempty final when the next
segment starts or teardown begins. Duplicate states and repeated teardown do
not double count; late callbacks are ignored. No timers or tasks are created.
The SDK drops empty provider transcript payloads before session delivery, so a
zero `empty_final` count does not prove the provider produced none. State/final
ordering and missing speech markers also limit this segment proxy. Counters
never feed consent or turn ownership. Diagnostic callback failures are isolated.
Logs reuse allowlisted `error_type`, `error_category` and `option_count` fields.

## Offline verification and release evidence

Run the focused suites from `app/voice-livekit`:

```text
python -m unittest tests.test_m036_saaras_v4 tests.test_m036_phone_stt_wiring -v
python -m unittest tests.test_r1_stt_ab -v
python -m unittest tests.test_phone_disclosure_pinned tests.test_phone_gate_turn_barrier -v
PHONE_SAARAS_V4_SDK_REQUIRED=1 python -m unittest tests.test_m036_saaras_v4_sdk -v
```

The required SDK suite uses real SDK objects without contacting a provider.
CI runs it on Linux Python 3.12 with the production dependencies and rejects
skips. Run environment/worker contract scripts and the container import-closure
validator after stacking this slice with S12.

The later authorized streamed rehearsal must compare distinct arms for v3,
v4 with phone parameters and v4 without parameters, sequentially, on about 200
human-labelled authorized clips. Include short consent, yes/no, negative,
numeric, quiet and fan-noise cases. Use numbers-only output for review evidence;
never put raw transcripts, audio, names, credentials or full URLs in the repo.
REST accuracy is not streamed phone accuracy. Scripted candidate/LLM fixtures
are deterministic software tests, not production-model simulations.

The explicit laboratory invocation is `python tools/r1_stt_ab.py <authorized.wav>
--phone --json <private-output.json>`. It fixes three distinct arm IDs (`v3`,
`v4-phone-params`, `v4-without-params`), forces sequential runs, includes all three
arms in the audio budget, replaces clip names with ordinal IDs and suppresses
SDK logs. The unpatched v4 arm is a negative control: the pinned SDK omits mode
and tuned VAD fields there. Output includes parameter-transmission status,
median/p90 latency, delivered empty finals, missing-final clips, and extra
nonempty finals per clip. That last proxy is not utterance-level fragmentation.
The nearest-rank p90 and all error rates need sample-size uncertainty review.
There is no automatic semantic-error or false-consent-grant adjudication.
The ordinary R1 mode retains its existing models, kwargs and reports.
Phone-mode preflight and report-write failures emit fixed error categories,
including malformed WAV, sidecar encoding and credential-file errors. Identifying
paths and payloads are not printed. A nonfinite/nonpositive audio budget is
rejected before provider construction.

Release requires zero false grants or newly lost clear short answers; no worse
material errors, empty-final or fragment rates; and final latency p50/p90 no
more than v3 plus 0.3 seconds. Report sample uncertainty, missing finals and
inactive/ineffective parameters. Required later checks include the assembled
all-ON/prerequisite/surgical-OFF battery, Linux SDK and hosting/container checks,
quality, secret-scan and applicable evidence validation. Any compatibility
fallback blocks release even if the remaining local tests pass.

This local build does not call providers or databases, mutate candidate data,
or change Legal wording. Owner-number acceptance remains governed by the
existing halt, admission, day/cycle/window limits and complete bundle gates.

## Builder verification and review disposition (2026-11-28)

No production/provider/database calls were made. Synthetic fixtures only; no
real call data was copied into the checkout. The existing unfinished S03 commit
was retained and completed against base `cd876da7`. Further changes are uncommitted.

One adversarial review found two P2 issues, both corrected with regression
coverage: a native v4 config incompatible with the inherited language now
falls back to known v3 and blocks release without overwriting that config;
phone rehearsal input/report failures now suppress identifying paths/payloads.
The affected bare, rehearsal and required SDK suites pass after these fixes.
No second review round was scheduled.

Local Python results: 21 adapter controls, 7 runtime/placement controls,
29 rehearsal-tool tests, 118 disclosure/gate-barrier/shadow-wiring regressions,
43 phone architecture regressions and 12 real-SDK R1 provider regressions pass.
The required Saaras SDK suite passes 8 tests with zero skips. These results
are software contracts, not streamed accuracy or release qualification.

Environment contract validation and its three negative fixtures pass; worker
manifest validation and its 92 negative cases plus region/agreement/posture
controls pass. CI graph and scope pins pass 9 and 16 checks. Python compilation
and the static Docker import closure pass; the closure includes `phone_stt`.

The Windows restricted token cannot use Python's mode-0700 temp-directory ACLs
or Node's child-process named-pipe stdio. Local ignored runners under `tmp/`
use inherited ACLs only for workspace test temp directories and file-backed
child stdio. Test bodies, child commands, arguments, exit codes and captured
outputs remain unchanged. Direct commands initially failed for these sandbox
reasons; the fixture suites passed with those local runners. No package or
repository-wide test infrastructure was changed for this workaround.

`bash scripts/validate-container.sh` cannot start locally: Git Bash fails with
`CreateFileMapping` / Win32 access error 5. Linux container/hosting, complete
quality/secret-scan/evidence CI, stacked S12/S11 integration and the authorized
roughly-200-clip three-arm human-labelled rehearsal remain required. No local
result proves zero false grants/material errors, provider-side empty-final
rate, or the production p50/p90 latency gate. Keep the complete bundle dark.

## Review-fix verification (2026-11-28)

The supplied `s03-review.last.md` identified two further minor rehearsal-tool
findings. Both were verified and fixed; neither was rejected:

- Audio budget: stream preflight now sums the actual framed PCM sample counts,
  including lead/tail silence and the final padded frame, across all arms.
  Exact fractions are summed before conversion for the budget comparison.
  Regression tests cover one sample (9.030 seconds across the phone arms),
  whole/partial frames, 22050 Hz, and limits immediately below, at and above
  the transmitted duration. Ordinary stream mode has a boundary control too.
- Malformed RIFF: `read_wav` converts the parser's `RuntimeError` for an oversized
  unknown chunk to `UsageError`. Synthetic oversized-JUNK coverage checks both
  direct parsing and the fixed phone input-error category, with no provider
  calls, report file, identifying path or payload. A valid JUNK chunk still reads.

The four new test methods reproduced five failing subtests and two uncaught
errors against the unfixed implementation. After the fixes, the following
commands passed from `app/voice-livekit` (small groups, no full discovery):

| Interpreter / command | Result |
| --- | --- |
| `python -m unittest tests.test_m036_saaras_v4 tests.test_m036_phone_stt_wiring -v` | 28 passed |
| `python ..\..\tmp\run_unittest.py tests.test_r1_stt_ab -q` | 33 passed, zero skips |
| `python -m unittest tests.test_phone_disclosure_pinned tests.test_phone_gate_turn_barrier -v` | 101 passed |
| `PHONE_SAARAS_V4_SDK_REQUIRED=1`, then `C:\tmp\r1v\Scripts\python.exe -m unittest tests.test_m036_saaras_v4_sdk -v` | 8 passed, zero skips |

The rehearsal command uses the existing ignored local runner described above
for Windows temp-directory ACLs. Node 22.11.0 direct environment/worker validators
passed. Their direct fixture suites failed under the sandbox's child-process
stdio restriction, then passed using `node --require ./tmp/node-file-stdio.cjs`
with `scripts/check-env-contract.test.mjs` (three negative fixtures) and
`scripts/validate-voice-worker-apps.test.mjs` (92 negative cases plus the region,
agreement and orchestration controls). These runners are local only.
`node scripts/quality-workflow.test.mjs` passed nine checks and
`node scripts/ci-voice-test-scope.test.mjs` passed 16 checks.
`python scripts/docker_import_closure.py app/voice-livekit`, compilation and
`git diff --check` passed. No second adversarial review was scheduled.

These changes remain uncommitted for the orchestrator. Linux CI, container/hosting
checks, complete-bundle integration and the authorized roughly-200-clip labelled
provider rehearsal remain outstanding. No provider/database calls, candidate-data
edits, Legal wording changes, pushes, PRs, merges or deployments were performed.
