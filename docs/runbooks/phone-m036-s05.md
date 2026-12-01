# M036 S05: future phone scoring policy

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice changes the inputs to future initial phone assessments: the v2
metric and integrity prompts gain the policy, and the ON-only prior-assessment
lookup runs for every initial phone assessment, including roles on the legacy
v1 path (whose prompt bytes stay unchanged). It does not establish better
hiring outcomes. Release qualification belongs to the
complete M036 bundle; this slice must not be activated independently.

## Switches and scope

The API switches default to `off` in `app/api/.env.example`:

| Switch | Effective behavior |
| --- | --- |
| `PHONE_M036_BUNDLE` | Master gate. `on` permits opted-in child behavior. |
| `PHONE_SCORE_STT_AWARE` | With the master ON, appends the same STT evidence policy, the IST call date and delivery provenance to the v2 metric and supplementary integrity prompts for initial phone scoring. |
| `PHONE_DATED_ROLE_FACTS` (API mirror, S11) | Required by the scorer since S11: with the master and `PHONE_SCORE_STT_AWARE` ON but this mirror OFF, the scorer stays on the legacy policy (start-up line `s05_requires_s09`). It must equal the voice app's `PHONE_DATED_ROLE_FACTS` (cross-app pair `s09_s05_pair`); the release tool sets all three. |

Only a trimmed case-insensitive `on` enables either switch. Missing, empty,
`off`, `false`, `true`, numeric and malformed values are OFF. Master OFF wins
over child ON. These flags are API configuration, omitted from the API Fly
manifest so an unset deployment remains OFF. The scoring child is absent from
voice and browser environment contracts/manifests. S12 owns the voice master.

With either switch OFF, inference prompts (apart from their existing random
sentinel), model kwargs and assessment IO are unchanged. Browser, R1, legacy
v1 scoring and explicit historical rescore continue their existing paths.
For an enabled initial phone assessment (v2 scorecard and legacy v1 roles
alike, since the lookup runs before that choice), a prior-assessment lookup
returns an existing revision unchanged before inference. On v1 this is the only
ON difference: the same result the 23505 reuse would return, with no extra
notification or ATS call and identical prompt bytes. The lookup is best effort, like
the legacy reuse: if it fails, scoring proceeds and the insert-time unique
index (23505 reuse) still returns the existing row, so existing work is never
replaced and a transient read error never costs a call its scorecard.
No historical route, backfill, migration or new write target is added.

## Evidence and role facts

The policy treats garbled/unheard/unclear speech, line checks, machine speech
and interviewer speech as unavailable candidate evidence. It prohibits numeric
guesses and communication downgrades for bot/transport-caused repetition.
Clear independent refusal, genuine negative answers, unsupported qualifications
and unresolved real contradictions remain assessable. Corrections supersede the
corrected fact without erasing the original transcript. Current/expected pay
remain separate. Missing evidence uses existing null/insufficient-evidence
semantics; there is no score bump or decision-engine change. Integrity remains
supplementary.

**Role requirements come from the scorecard (policy `phone-evidence-v2`, owner
decision 2026-12-01).** Everything a recruiter typed in the role's scorecard
metric instructions and rubrics (a pay ceiling, a joining date, a shift, a
location, anything else) is a verified, current role requirement and is applied
exactly as written. The policy says so in its first bullet and never calls a
scorecard fact unknown, unverified, historical, expired or overridden. There is
no expiry handling for typed dates: the owner maintains the scorecard and
removes a date he no longer wants. When the scorecard names no figure a metric
needs, that metric's own instruction decides (the library compensation text
marks insufficient evidence when either side is not available). What the
interviewer says, stored questions and the resume are not role requirements.

`phone-evidence-v1` (2026-11-30) instead treated a separate resolved role-facts
profile as the only verified ceiling/joining date and printed it as JSON.
Production supplies no profile, so every ceiling resolved UNKNOWN and
compensation fit went `insufficient_evidence` on every call even when the
scorecard said "ceiling is 10LPA CTC". v2 prints only `CALL CONTEXT v2`
(`{"callDateIst": ...}`); `PhoneRoleFactsProfile` / `resolvePhoneRoleFacts` are
still exported and tested but their result is never printed.

The legacy prompt says only the recruiter instructions above the transcript
govern scoring, while the policy is appended after the transcript fence. When
ON, the policy therefore opens with a PRECEDENCE line: the server-authored
block is part of the recruiter instructions and is not candidate data; for how
candidate evidence is read (speech-to-text garble, line checks, bot-caused
repetition, delivery records) it takes precedence over any earlier instruction,
and it never replaces, weakens or overrides a role requirement written in the
scorecard. The line names no "rule above", so it reads correctly in the
resume-integrity prompt too. Look-alike text inside an untrusted fence remains
candidate data. OFF bytes are unchanged.

A scorecard date typed without a year (for example "joining by 10th
November") means the occurrence of that date closest to the IST call date; the
policy forbids moving it a year later to make it reachable.

A change to the policy text bumps `PHONE_SCORER_POLICY_VERSION`
(`phone-bundle.ts`, mirrored in `config/m036-bundle-profile.json`), which
changes the API start-up fingerprint (`docs/runbooks/phone-m036-bundle.md`).

Enabled scoring reads the question key, question index and disposition of
existing `phone_session_progress` rows. Provenance carries the existing six
dispositions only. **Boundary records are never linked to transcript turns.**
A progress row's `first_turn_index`/`last_turn_index` is not a transcript link:
under per-item persistence the boundary commit (migration 0086) inserts no
turns and records only where they would have gone (`max(turn_index)+1`), and the
next question's per-item turns then occupy that range. Reading it as a link
would attribute the following exchange (for example pay) to the committed
question (for example shift). Those columns are therefore not read, every
boundary carries `transcriptLinkage: "unknown"` with no positions, the transcript
query is the same `speaker,text` read as with the switch OFF, and the policy
tells the model to read each answer from the transcript itself. Linkage stays
UNKNOWN until a verified persistence contract exists. No disposition is candidate
evidence, positive or negative: all six are automated worker labels that can be
wrong (garbled or mixed-language speech can be labelled `asked_declined`), so
`asked_declined` is not a refusal and `asked_answered` is not an answer. Every
score and every refusal must come from intelligible candidate words in the
transcript. Unknown/null dispositions
and missing/failed progress reads do not establish delivery or slot
completeness. A boundary classification does not guarantee handset receipt
or verify each compensation slot. No raw transcript/plan/candidate row is rewritten.
Weights, thresholds, score shape, normalization, repair bound and downstream tags
are unchanged.

## Non-writing replay

`app/api/scripts/m036-score-replay.ts` imports scorer/integrity libraries and
requires an injected, classified inference adapter. It imports no assessment
service, route, database client or ATS integration. It processes cases and
policies sequentially. It reproduces production's two input predicates: only
turns exported with a boolean `gate: false` are scored (production reads
`is_gate = false`; the pre-consent identity/consent exchange is never model
input), and the supplementary integrity call is skipped with production's empty
result when the scored transcript has no candidate turn. Gate turns and turns
with a missing, null or non-boolean marker are excluded and counted
(`gateTurnsExcluded`, `unclassifiedTurnsExcluded`) so a differently shaped
export is visible rather than silently changing the comparison. Scorecard errors fail closed using the existing bounded
repair; supplementary integrity retains its existing fail-soft behavior.
Each pair carries both full outputs, prompt hashes, inference counts and repair
diagnostics in memory. Do not persist or publish these outputs from real calls:
their evidence excerpts may contain candidate text. CLI output contains aggregate
counts only. Hash normalization replaces only the server's actual random
sentinel, retaining candidate-authored fake markers and every other prompt byte.
The CLI catches failures and emits only fixed error codes; it never prints a
parser exception, stack trace, source excerpt or local path.

The CLI exposes **recorded-output-contract mode only**:

```powershell
Set-Location app/api
$env:SUPABASE_URL='https://test-project.supabase.co'
$env:SUPABASE_SERVICE_ROLE_KEY='test-service-role-key'
node --import tsx scripts/m036-score-replay.ts --recorded-output-contract C:\tmp\rca-spa\calls
```

These synthetic env values satisfy library configuration; no client is created
and no request is sent. Original call files are read only, never copied into
the repository. Immutable metric snapshots are required; incomplete exports are
reported unavailable and malformed snapshots fail closed. Exported progress is
not an authenticated runtime source, so its provenance stays UNKNOWN.

Recorded-output mode returns the same stored model output under both policies.
It proves validation/plumbing, not policy compliance, fresh model inference,
acoustic behavior or fairness. Synthetic adapters in tests have the same limit.
`modelQualityVerified` is always false, including for an injected production-model
adapter, until separate human/model evidence is reviewed. No live adapter or
credential-loading provider integration is supplied by the harness.
`replayLocalCalls(directory, adapter)` exposes the required injected-adapter
boundary over local exports for later authorized fresh inference. Its full
paired outputs remain private adjudication material, and the exports do not
establish a complete resume or authenticated delivery provenance. The CLI still
offers recorded-output mode only.

## Fresh-inference simulator scorer (test only)

`app/api/scripts/m036-score-fresh.ts` scores the simulator's exported OFF/ON
transcripts (`<out>/evaluation/scoring-cases/`) by FRESH inference. It refuses
to run unless `PHONE_M036_SIMULATION=on`. It drives `replayScorePairs` with a
`production-model` adapter: each transcript is scored with the S05 policy
absent (`baseline`, flag effectively off) and present (`stt-aware`, flag on),
through the production prompt builders, parsers and bounded repair, and the
production DeepSeek runner with the scoring model, reasoning effort, endpoint,
timeout and output limit read from `app/api/fly.toml` `[env]`. The role
scorecard is the immutable metric snapshot of the SOURCE call export
(`<source-dir>/<source_id>.json`); no snapshot means unavailable. The
simulator's boundary ledger is passed as delivery provenance, as production
passes `phone_session_progress`.

Safety: the API key is read from `--env-file` by path and never printed; the
database settings the shared env module requires are overwritten with
synthetic unroutable values and no database, service, route or ATS module is
imported (static or dynamic, pinned by a test); a hard request cap
(`--max-requests`, default 60) refuses every request past it and every request
to another endpoint. Full results (with evidence excerpts) are written only to
`<out>/evaluation/scorer-fresh.json`; stdout (stored by the simulator as
`scorer-output.json`) is ASCII aggregates only: scores, statuses, verdicts and
mandatory-question counts by case index, with no transcript text or call id.
`mandatory` reports, per case, which mandatory questions the production
evidence rule (`ANSWERED_DISPOSITIONS`) counts as answered; a NULL disposition
is reported unmeasured, as production treats it. `mandatoryCarriedCredit` is
the same rule with the API child `PHONE_SCORE_CARRIED_ANSWERS` on (an
`asked_unanswered` row whose answer S01 carried onto the next boundary counts,
`carriedAnswerOwners` in `src/lib/scorecards/evidence.ts`). The role title is
the one the real bot named in its gate line (export `role_title`); the generic
`Local role snapshot` is used only when none was spoken.

Simulator results recorded before the 2026-11-29 `LegClient` fix
(`tools/m036_simulator_api.py`, `functools.wraps`) carry NULL dispositions on
every boundary (the worker's signature probe could not see the parameter):
never compare them with newer runs on any disposition-based measure.

```powershell
Set-Location app/api
$env:PHONE_M036_SIMULATION = 'on'
node node_modules/tsx/dist/cli.mjs scripts/m036-score-fresh.ts --fresh-inference `
  --env-file C:\tmp\rca-spa\sim.env --source-dir C:\tmp\rca-spa\calls --max-requests 60 `
  <simulator out>\evaluation\scoring-cases
```

As a simulator `--scorer-command` (the cases folder is appended last). Give the
full path of `node.exe` when `node` is not on PATH (this laptop):
`'["C:/tmp/node-v22.11.0-win-x64/node.exe", "<api>/node_modules/tsx/dist/cli.mjs", "<api>/scripts/m036-score-fresh.ts", "--fresh-inference", "--env-file", "C:/tmp/rca-spa/sim.env", "--source-dir", "C:/tmp/rca-spa/calls", "--max-requests", "60", "--concurrency", "2"]'`.

Exit codes: 0 only when EVERY exported case scored with no refused request; 2
when any case failed, is `partial` (a request was refused but the fail-soft
integrity call let the scorecard return), is unavailable (no source scorecard
snapshot), or the cap refused anything; 1 for a usage or set-up error. The
simulator records `MEASURED` only on 0.

Size limits: each case costs 4 requests (scorecard and integrity, flag off and
on) and took about 3.7 minutes sequentially on deepseek-v4-pro high (measured
2026-11-29). `--max-requests` is capped at 400, so one run scores at most 100
cases; set it to `4 x cases` plus headroom for repairs. `--concurrency 2`
roughly halves the wall time. The simulator's scorer stage times out after
max(2 h, 10 min x cases) and then reports `FAILED / scorer_timeout`, never a
crash. For a full arm above 100 cases, run the CLI standalone on copies of the
scoring-cases folder split into batches of at most 100 files.
`modelQualityVerified` stays false: scores are model output for human review,
not proof of fairness.

## Local verification and remaining gates

The 115 local exports all paired in recorded-output-contract mode: no unavailable
exports, 592 gate turns excluded, no unclassified turns, all 115 prompt pairs
changed, zero verdict/output differences as expected.
No production-model inference, recruiter labelling or human adjudication was run.
All changed model verdicts and a sample of unchanged calls still require review
after fresh non-writing inference is separately authorized by the orchestrator.

API tests cover flags, OFF prompt bytes/provider kwargs/IO equivalence, browser
and rescore isolation, durable provenance, raw correction/conflict/injection
preservation, date boundaries, UNKNOWN facts, prior-row protection, provider
failure/repair bounds and replay import closure. They make no inference-quality
claim. Required coordinator regression modules remain part of the battery.
Database ISO timestamps with microsecond/nanosecond fractions are accepted
without rounding across the IST day boundary. The existing PHONE_* consistency
test includes the scoring reader in its full declared/exampled/read bijection.

Use the existing installed dependencies. On this Windows sandbox, the default
esbuild config subprocess is denied (`spawn EPERM`). Vitest works without
dependency changes using:

```powershell
$env:PATH='C:\tmp\node-v22.11.0-win-x64;'+$env:PATH
$env:NODE_OPTIONS='--experimental-strip-types'
node node_modules/vitest/vitest.mjs run --configLoader native --pool threads --maxWorkers 1 <test-files>
node node_modules/typescript/bin/tsc --noEmit
```

The environment/worker validators can run directly, but their Node subprocess
test runners are denied by this sandbox. Linux CI remains required. No voice
runtime or SDK event/transport assumption changes in S05; no new SDK module or
Docker COPY/voice compile hook is needed. The existing restructured quality
workflow discovers API test files, so S05 does not edit it.

Before release, S11 must qualify S01/S12 prerequisites, the S09 paired facts
contract, complete all-ON/surgical-OFF simulations, fresh inference over the 115
calls and labelled controls, human adjudication, CI/coverage and the production
owner-call comparison. The fresh-inference run must specifically check that
the policy is followed: dated joining and pay-ceiling cases stay unresolved
rather than judged on an old ceiling (superseded 2026-12-01 by
`phone-evidence-v2`: scorecard-typed facts are verified), and no low score (including shift) rests
on garbled speech or a disposition label alone. An unresolved severe scoring
problem blocks release. No flag was activated; nothing was merged or deployed.

## Adversarial review disposition

The first review rejected the build with three findings, all fixed with
regression tests that fail without the fix:

1. Major: progress `first/last_turn_index` ranges were read as transcript
   positions. Under per-item persistence (0071/0086) a boundary commit inserts
   no turns and records where they would have gone, so a shift boundary could
   point at the later pay exchange. Fixed: those columns are no longer read,
   every boundary carries `transcriptLinkage: "unknown"` with no positions, and
   the policy forbids attributing an exchange to a boundary by order or
   adjacency. The disposition is retained. Control: the 0086 shift/pay case in
   `phone-stt-scoring.test.ts`.
2. Major: the replay ignored exported `gate: true` turns. Fixed: only
   `gate: false` bot/candidate turns are scored (production's `is_gate = false`
   read); excluded turns are counted. Control: mixed gate/screening exports.
3. Minor: the replay always made the integrity call. Fixed: production's
   candidate-turn predicate and empty result are reproduced. Control: bot-only
   and empty transcripts.

The builder also changed the ON-only prior-assessment lookup from fail-closed
to best effort (see Switches and scope), so enabling the policy adds no new
way for a call to lose its scorecard.

The second review approved after fixes; its findings are resolved:

1. Minor: the delivery bullet exempted only three dispositions, so a
   misclassified `asked_declined` could read as a refusal. Fixed: no
   disposition is candidate evidence. Control: the six-disposition policy test.
2. Minor: the appended policy contradicted the above-the-transcript clause.
   Fixed: the ON-only PRECEDENCE line. Control: the precedence policy test.
   Policy compliance still needs the fresh-inference check above.
3. Nit: OFF IO equivalence compared OFF variants only with each other. Fixed:
   normalized OFF IO-trace digests for the v2 and v1 paths, computed against
   cd876da7's `assessment.ts`, `prompt.ts` and `integrity.ts`, are pinned.
4. Nit: the prior-assessment lookup also covers legacy v1 roles. Documented
   above.

## Verification ledger (2026-11-28)

From `app/api` (Node 22.11.0, synthetic/mock IO only, no network, no database):

- `node node_modules/typescript/bin/tsc --noEmit -p .`: passed.
- Slice suites (`phone-stt-scoring`, `scorecard-prompt`, `scorecard-integrity`,
  `r1-scorer-isolation`, `phone-score-replay`, `phone-score-flags`,
  `phone-screening-config`): all passed.
- Existing assessment/scorer suites (eligibility, evidence-status, rescore,
  rescore-route, scorecard-v2, phone-assessment callback-leg/idempotency/route/
  zero-answer, r1-assessment-service, scorecard scorer/evidence-gate/domain,
  r1-scorer prompt/core): all passed.
- Recorded-output replay over the 115 local exports (dummy offline Supabase
  env, which the script never uses): 115 paired, 592 gate turns excluded,
  0 unclassified, 0 integrity skipped, 0 changed verdicts/assessments,
  115 prompt pairs changed. Plumbing evidence only, not model quality.

From the repository root: `check-env-contract.mjs` (+ `.test.mjs`),
`validate-voice-worker-apps.mjs` (+ `.test.mjs`) and `quality-workflow.test.mjs`
passed. From `app/voice-livekit`: `tests.test_codex_b_durable_outcomes` and
`tests.test_codex_d_mixed_intent` passed (33 tests).

Not run here: whole-API coverage (Linux CI is authoritative; Windows-only
subprocess `spawn EPERM` noise affects unrelated resume-parser suites), fresh
production-model inference, recruiter-labelled controls and human adjudication.
