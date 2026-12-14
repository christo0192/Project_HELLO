# Phone lane — Canary-0 and the halt drill

**Scope.** How to rehearse the phone screening lane without calling anybody, and
how to stop it when it is calling somebody. Read
[`ADR-0013`](../adr/0013-phone-screening-runtime.md) first for *why*; this file
is *how*.

**Companions.** [`phone-runtime.md`](phone-runtime.md) (the seven loops, the
health surface, the knobs), [`phone-safe-dialer.md`](phone-safe-dialer.md) (the
disclosure gate and the purge path),
[`phone-assessment-resume.md`](phone-assessment-resume.md) (persistence and
resume), [`phone-webhook-ingress.md`](phone-webhook-ingress.md) (the ingress),
[`phone-canary1.md`](phone-canary1.md) (the owner's own-number test call — see
§7, whose position this file used to hold and now explicitly reverses).

> **The lane is off.** `PHONE_SCREENING_ENABLED`, `PHONE_RUNTIME_ENABLED` and
> `PHONE_DIAL_MODE` all ship at their refusing defaults, and nothing in this
> runbook turns them on. Turning them on for a real candidate needs TEL-01
> through TEL-07 sign-off — see §7.

---

## 1. What Canary-0 is

A deterministic rehearsal of **every outcome the phone state machine can
produce**, run against a real local Postgres carrying `0001..0045`, driven
entirely by synthetic ingress events.

It is not a mock of the substrate. It calls the real
`admit_phone_attempt`, `apply_phone_event`, `start_phone_assessment`,
`commit_phone_question_boundary`, `attach_phone_attempt_recording`,
`heartbeat_phone_attempt_by_epoch`, `reclaim_phone_attempt_leases`,
`schedule_phone_appointment`, `expire_phone_appointments`, `set_phone_halt` and
`clear_phone_halt`, and asserts what the database actually did.

What is synthetic is the **wire**: the run reaches no carrier, binds no trunk,
reads no number and loads no telephony SDK. That is a statement about this
harness, not about what exists at the provider — see §7 TEL-02.

## 2. Running it

```bash
# Bring up a local Postgres with every migration applied.
bash scripts/supabase-local.sh start

# Run the canary. Prints the manifest to stdout when --out is omitted.
node scripts/phone-canary/canary0.mjs --out /tmp/canary0.json

# Against a differently-named container:
node scripts/phone-canary/canary0.mjs --container my_pg --out /tmp/canary0.json
#   …or PHONE_CANARY_CONTAINER=my_pg

# Skip the two-session lock race (it needs two concurrent psql sessions):
node scripts/phone-canary/canary0.mjs --no-race
```

Exit `0` **only** when every scenario passed, the manifest validated, the
measured network-call count was zero, and the trap positive control fired.
Anything else exits non-zero and names the reason on stderr.

**It refuses to run without Docker and a running container.** That is
deliberate: "no database" and "everything passed" must never look the same.

**One disclosure caveat.** The *manifest* is sanitized by grammar and carries
nothing identifying. The *failure path* is different: when the SQL suite aborts,
the runner writes psql's stderr through so the failure is debuggable, and a
PL/pgSQL `raise` can carry a row id. That output goes to stderr, never to the
manifest — but treat a failed CI log for this step as you would any other
database error log, rather than as publishable evidence.

**It clears the local control row before it starts.** The halt scenario asserts
`already_halted: false` on its first `set_phone_halt`, so a previous run that
died part-way through the race would otherwise redden it for an unrelated
reason. This is an explicit setup step on a local test database with no dialer
attached, taken *before* the run — it is not, and must not become, the
`finally`-clear that §5 rule 2 forbids in production.

The offline half needs nothing at all:

```bash
node scripts/phone-canary/canary0.test.mjs
```

### File layout

| file | role |
|---|---|
| `fixtures.sql` | the `_phone_canary` schema, the report tables, and the fixture/teardown helpers. Idempotent; drops nothing. |
| `canary0.sql` | the nine SQL scenarios. Creates and drops nothing; truncates the report tables at the start. |
| `teardown.sql` | drops the schema and the canary role. Run last. |
| `canary0.mjs` | the runner: applies the three SQL files in order, drives the tenth (race) scenario, arms the network traps, builds and validates the manifest. |
| `manifest.mjs` | the sanitized manifest — builder, schema validator, tamper detector. |
| `netguard.mjs` | the zero-PSTN traps and their positive control. |
| `db.mjs` | the only module that talks to a database; local-only by construction. |
| `exec.mjs` | the single `node:child_process` boundary for the directory. |
| `halt-drill.mjs` | the emergency-stop drill (§5). |
| `PROTOCOL.md` | the verdict grammar `canary0.sql` and `manifest.mjs` share. |

## 3. The ten scenarios

| scenario | what it proves |
|---|---|
| `human_screening_end_to_end` | the consenting path: dial → join → classify human → **disclosure** → recording bound → assessment started → every question boundary committed → scored → engagement `completed`. Includes the two ordering negatives (recording and assessment both refused *before* disclosure), a boundary re-commit proving idempotency, and a control proving `assessment.completed` is refused `assessment_missing` — writing **no** ledger row — when no score exists. |
| `voicemail_no_recording_no_score` | a voicemail charges one no-answer attempt, ends the attempt, and produces **no** recording, **no** plan, **no** progress and **no** assessment. |
| `refusal_purge_and_suppression` | `disclosure.refused` terminates as `opted_out`, writes a digest-keyed suppression in the same transaction, the purge RPCs are idempotent, and a **second application by the same candidate is refused `suppressed`**. |
| `disconnect_then_reconnect_same_session` | a mid-call drop grants exactly one reconnect; 120 s later the reconnect is admitted, lands back in `in_call`, resumes the **same session at the same cursor**, and `reconnects_used` is **not** refilled. |
| `three_no_answer_ist_days_then_terminal` | three no-answers across three distinct IST days (rolled by the production sweep) exhaust the budget into `abandoned_no_answer`; a fourth admission is refused `engagement_terminal`; and a second cold call on one IST day is refused. (Since 0195 `abandoned_no_answer` has a second writer, three pre-consent hang-ups in a row with reason `pre_consent_hangup_limit`; Canary-0 does not exercise it, `app/supabase/tests/phone_hangup_cap_assert.sql` does.) |
| `appointment_lifecycle` | book, supersede under `p_expected_version` (`version_conflict`), fulfil at the dial, expire into `missed` and back to `eligible`; plus the shape refusals. |
| `halt_admission_fail_closed` | halt refuses admission; a second, **stronger** halt escalates the reason in force while keeping the **original** instant, and a weaker one changes nothing (§5, precedence); an **unattributed** clear is refused `actor_required` and leaves the halt in force (0114); an attributed clear restores service; and a **missing control singleton** reads as halted everywhere — admission, `phone_backlog`, and `clear_phone_halt`, which refuses to invent a cleared row. |
| `attempt_lease_heartbeat_and_reclaim` | the heartbeat extends the lease **beyond** its original end; a stale dispatch epoch is still accepted (the `>=` fence) and a future one is not; an un-renewed lease is reclaimed to `abandoned` **charging no budget**; a post-reclaim heartbeat answers `lease_lost`. |
| `cross_engagement_candidate_guard` | one candidate with two engagements: guard A refuses a second call while one is in flight, guard B refuses a second cold call the same IST day, and the next IST day is admitted — a pace, not a latch. |
| `halt_race` (runner-driven) | a halt raised **while an admission is already blocked on the admission lock** still refuses that admission, and no attempt row is written. |

The race is the one scenario SQL cannot express. Its determinism comes from
`pg_stat_activity`, never from sleeping: the halt is raised only once the
admitting session is *observed* waiting on a Lock. If the RPC ever stopped
taking that lock, the wait would time out and the scenario would fail — which
is the point.

## 4. The manifest

```jsonc
{
  "schema": "phone-canary-0/v1",
  "generated_at_utc": "2026-08-24T07:06:13Z",
  "git_sha": "…", "git_dirty": true,
  "suite_sha256": "…", "runner_sha256": "…",
  "zero_pstn": { "sdk_importable": false, "network_calls": 0,
                 "trap_positive_control": "fired" },
  "scenarios": [ { "name": "…", "status": "pass",
                   "checks_passed": 26, "checks_failed": 0,
                   "checks": [ { "name": "…", "status": "pass", "code": "ok" } ],
                   "counts": { "questions_committed": 4 } } ],
  "totals": { … },
  "digest": "…"
}
```

**It is sanitized by grammar, not by redaction.** Every string in it is either a
member of a closed set or matches `^[a-z][a-z0-9_]*$`. A uuid, an E.164 number,
a room name, an object key, an email or a transcript fragment cannot be
*expressed*, so there is nothing to strip. A second, independent leak scan runs
over the finished document anyway, and every one of its patterns has a positive
control in the offline suite.

**`digest` detects editing, not forgery.** Anybody holding the file can
recompute it; what it catches is a manifest that travelled through a hand or a
diff and came out different. A tamper that re-seals the digest is caught
separately, by the internal-consistency checks (`checks_passed` must equal the
passing checks, `scenarios_declared` must equal what the SQL itself announced).

**`git_dirty` is recorded, never enforced.** A manifest produced from a dirty
tree is a real fact about that run.

Validate one you were handed:

```bash
node -e "import('./scripts/phone-canary/manifest.mjs').then(async m=>{
  const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
  console.log(m.validateManifest(d));})" /tmp/canary0.json
```

## 5. The halt drill

`scripts/phone-canary/halt-drill.mjs`. Four rules, all enforced by code and
asserted by the offline suite:

1. **Defaults do nothing.** `--target` defaults to `local`; nothing mutates
   without `--execute`.
2. **Halt and clear are two invocations, never one.** There is no `--and-clear`,
   no rollback, and **no `finally` block in the file at all**. Lifting a kill
   switch because a process was ending is a fail-open on the one control that
   stops calls to real people.
3. **Credentials arrive on stdin or in `PHONE_HALT_ADMIN_TOKEN`, never in
   argv.** `--token` is explicitly *refused*, with the reason, rather than
   merely unrecognised.
4. **Nothing identifying is printed.** Every line is a boolean, a bounded count
   or a stable code; anything else prints as `unprintable`.

```bash
# Read the control state. Read-only; refuses --execute.
node scripts/phone-canary/halt-drill.mjs probe

# Dry run, then act. The precondition is mandatory, never defaulted.
node scripts/phone-canary/halt-drill.mjs halt --reason operator_pause --expect-halted false
node scripts/phone-canary/halt-drill.mjs halt --reason operator_pause --expect-halted false --execute

# Clearing NAMES the halt currently in force. Read it with `probe` first.
node scripts/phone-canary/halt-drill.mjs clear --expect-reason operator_pause --execute
```

Reasons: `operator_pause`, `provider_incident`, `cost_control`, `legal_hold`,
`emergency_stop` — the five `0042` allows, drift-checked against the migration.

### Reason precedence (0110)

A halt carries **one** reason, and since `0110` it is the **most restrictive**
reason raised while the halt has been in force — not the first one:

```text
emergency_stop  >  legal_hold  >  provider_incident  >  cost_control  >  operator_pause
```

| `set_phone_halt` while halted with… | requested | reason in force after | `reason_escalated` | `halt_actor_id` |
|---|---|---|---|---|
| `operator_pause` | `legal_hold` | `legal_hold` | `true` | the escalating actor |
| `legal_hold` | `operator_pause` | `legal_hold` | `false` | unchanged |
| `cost_control` | `provider_incident` | `provider_incident` | `true` | the escalating actor |
| `provider_incident` | `cost_control` | `provider_incident` | `false` | unchanged |
| anything | `emergency_stop` | `emergency_stop` | `true` unless already `emergency_stop` | the escalating actor |
| any reason | the same reason | unchanged | `false` | unchanged |

* **`halted_at` never moves** while a halt is in force, so "how long has dialing
  been frozen" still measures the real outage.
* An escalation re-attributes the halt to the escalating actor (the system actor
  when none is given, exactly as an anonymous halt is attributed). A weaker or
  equal request changes nothing on the row.
* Not halted → the requested reason is recorded, exactly as before `0110`.
* The RPC returns `{status, already_halted, halt_reason, reason_escalated}`,
  where `halt_reason` is the reason **in force after the call**. Its own
  `audit_events` row keeps `reason` = the requested reason and adds
  `previous_reason`, `reason_in_force` and `reason_escalated`.
* `POST /api/phone/halt` answers `reason` = the reason **in force** (from the
  RPC, `null` only if the database predates `0110`) and `requested_reason` = what
  was asked. A pause requested during a legal hold answers `reason: legal_hold`.

**Why it matters.** Before `0110` the first reason stuck: a `legal_hold` raised
during an `operator_pause` reached `audit_events` and nowhere else, the control
row still said `operator_pause`, and Mission Control's **Resume calling**
button — offered only while the reason in force is `operator_pause` — lifted
the legal hold with the pause. Now the row says `legal_hold`, Resume is not
offered, and `/halt/clear` with `operator_pause` answers `409
halt_reason_mismatch`. Clearing still lifts the **whole** halt, so clear a
stronger stop only when **every** reason raised during it is resolved.

**The owner-test gate** bypasses only `operator_pause`
([`phone-owner-test-gate.md`](phone-owner-test-gate.md)). Because a stronger
reason now replaces the pause on the row, a stop raised *after* the pause also
refuses the gate — `arm_phone_test_gate` answers `test_gate_halt_not_permitted`
and an already-armed gate cannot dial (`admit_phone_test_attempt` and the due
pass read the same column).

### Attribution and direct writes (0114)

Since `0114` (C10b) every change to the kill switch is attributable:

* **`clear_phone_halt` refuses an unattributed clear.** A `NULL` actor answers
  `{status: 'actor_required'}` as the function's **first** statement: no read,
  no write, no audit row, and the halt stays exactly as it was. Resuming calls
  to people must name who did it. `/halt/clear` always passes the signed-in
  admin; local tools (`halt-drill.mjs clear`, `canary0.mjs`, `canary0.sql`,
  `phone_halt_precedence.sql`) pass the **drill sentinel**
  `00000000-0000-4000-8000-0000000000d1`. Canary-0 asserts the refusal
  (`halt_admission_fail_closed` / `unattributed_clear_refused`).
* **An unattributed halt is still allowed** (a halt is never refused), but its
  audit row now says `actor_type: system` and `attributed: false` instead of
  posing as a recruiter. Both RPCs' audit metadata gain `attributed`,
  `db_session_user` and a sanitised `application_name` (a bounded
  `[A-Za-z0-9 _./:-]` prefix).
* **Raw writes are audited.** An `AFTER INSERT OR UPDATE OR DELETE` trigger on
  `phone_control` writes one `admin_session_override` row with
  `metadata.override = 'phone_control_direct_write'` (system actor,
  `attributed: false`, `operation`, `state_before` / `state_after` in
  `absent|clear|halted`, `previous_reason`, `reason_after`, `caller`,
  `db_session_user`, `application_name`) for any INSERT, DELETE, or UPDATE of
  `halted_at` / `halt_reason` / `halt_actor_id` that was **not** issued by
  `set_phone_halt`, `clear_phone_halt` or the owner-test gate
  (`admit_phone_test_attempt`, whose pause lift/restore is expected). The
  trigger reads the writer from the PL/pgSQL call stack; `caller` names the
  calling PL/pgSQL function (`inline_code_block` for a `DO` block, `none` for a
  plain client statement). An UPDATE of `updated_at` alone is not audited. A
  raw write in the same transaction as an RPC is still audited.
* **The audit never blocks the write.** If the audit insert fails, the trigger
  logs a `WARNING` (SQLSTATE only) and the halt or lift stands.

Find out-of-API changes:

```sql
select created_at, metadata->>'operation' as op, metadata->>'state_before' as before,
       metadata->>'state_after' as after, metadata->>'reason_after' as reason,
       metadata->>'caller' as caller, metadata->>'db_session_user' as db_user,
       metadata->>'application_name' as app
  from screening_v2.audit_events
 where target_type = 'phone_control'
   and metadata->>'override' = 'phone_control_direct_write'
 order by created_at desc limit 20;
```

**Limits, stated.** This gives honest operators visibility. It is not a
security boundary (only `service_role` and the owner can write the table): a
`DO` block that embeds a fake call-stack line in its statement text, or a
same-named function created by someone with DDL rights, is not audited.
`TRUNCATE` is statement-level and is not covered. The design called for a
function-level `SET screening_v2.phone_control_writer`; Postgres refuses that
to a non-superuser and Supabase migrations run as `postgres`, so the call
stack is used instead.

### Production mode

```bash
printf '%s' "$ADMIN_TOKEN" | node scripts/phone-canary/halt-drill.mjs halt \
  --target production --reason emergency_stop --expect-halted false \
  --api-base https://api.example --execute --confirm "STOP THE PHONE DIALER"
```

> **Prerequisite that is NOT in the command line: the master switch must be on.**
> `POST /api/phone/halt` calls `refuseIfDisabled` before it does anything, so
> with `PHONE_SCREENING_ENABLED` unset — the shipped production state, where no
> `PHONE_*` secret is set on `project-hello-api` — it answers **503
> `phone_screening_disabled`** and the drill cannot execute. That is not a fault
> in the drill; it is `phone-runtime.md` §11 ordering, which raises the master
> switch at step 2 and the halt at step 3. Enabling `PHONE_SCREENING_ENABLED`
> **alone** is safe and reversible: `createPhoneRuntime` returns `null` without
> *both* switches, so no loop is armed, and no route on the phone router can
> cause a dial — only the admin-gated appointment endpoints and these halt
> endpoints stop answering 503. Do that first, or expect the 503.

Production requires **all four**: `--execute`, the exact confirmation phrase, an
`https` API base, and a token from stdin or the environment. It drives
`POST /api/phone/halt` and `/halt/clear`, which are admin-gated and write their
own `audit_events` rows.

**"Expected version", honestly.** `phone_control` has no version column — 0042
protects it with a row lock. So the precondition is the `(halted, reason)` pair
read immediately before acting, and for `clear` the server enforces the same
thing (`halt_reason_mismatch`). It is a check against carelessness and it is
time-of-check-to-time-of-use. For `halt` the exposure is bounded in the safe
direction — since `0110` a halt can only escalate. For `clear` it is **not**: a
stronger halt that lands in the one round trip between the read and
`clear_phone_halt` is lifted with the reason you named. After any clear,
`probe` again and confirm nobody raised a stop in that window.

`halt` prints `requested_reason` and `halt_reason_in_force` (production: the
API's `requested_reason` and `reason`; local: the control row after the call),
and locally also `reason_escalated`. If the reason in force is not the one you
asked for, a stronger halt was already up — clearing requires naming **that**
reason.

**This mode has never been executed against production and must not be until
TEL-07's dual-control approval exists.**

### What a halt actually stops

* `admit_phone_attempt` refuses `halted` — no new dial, no new attempt row, no
  new session.
* `runPhoneDuePass` returns `status: 'halted'` **before reading the due list**,
  so a halted lane does not even look at candidate rows.
* The queue runner's `shouldClaim` stops claiming `phone.dial` jobs (5 s cache).
* **Calls already in progress are not terminated.** The other six loops keep
  running deliberately — they are what end in-flight work and free fleet slots.
  To end a live call you must terminate the room; see `phone-runtime.md` §11.

An unreadable control singleton is treated as halted everywhere. That is the
inverse of the recording lane, which fails open; the difference is what is on
the other side of the gate.

## 6. Health verdicts

Pinned by `app/api/src/__tests__/phone-canary-verdicts.test.ts`:

| state | `status` | `reasons` |
|---|---|---|
| screening flag off | `disabled` | exactly `['phone_screening_disabled']`, every count block `null` |
| runtime not registered, no failure | — | **exactly `[]`**. Off is not a fault. |
| construction or arming threw | — | exactly `['phone_runtime_start_failed']`, **and nothing else** |
| kill switch raised | `degraded` | `admission_halted` (+ `phone_due_halted` once a pass has seen it) |
| control singleton missing | `degraded` | `halt_unreadable` |
| a sweep answered non-`ok` | `degraded` | `phone_sweep_not_ok`, with the sweep named in `sweeps_not_ok` |
| backlog read failed | `degraded` | exactly `['backlog_unavailable']`, every count block `null` |

**There is no zero for unknown.** A count that could not be read is `null`, not
`0`. `last_reclaimed: 0` means "swept, found nothing"; `null` with `reclaim` in
`sweeps_not_ok` means "the sweep did not happen"; `null` with an empty
`sweeps_not_ok` means "no sweep has run in this process yet". These are three
different operational situations and the surface keeps them apart.

## 7. Canary-1 — mechanism implemented, shipped DISARMED, not run

Canary-1 is the owner dialling **their own number** over a real trunk. **No call
has been placed.** Its mechanism landed in PR105 and ships structurally unable to
place one: `CANARY1_ARMED` is a source constant shipped `false` and pinned
`false` by a test, and while it is false the CLI refuses before every provider
seam. See [`phone-canary1.md`](phone-canary1.md) for how to run it and
[`ADR-0013 §8`](../adr/0013-phone-screening-runtime.md) for why the position
below changed.

**The position this section used to hold, and its explicit reversal.** Until
2026-08-24 this runbook said, and this paragraph is kept verbatim because a
reversed position that reads as though it was never held is how the next
reviewer loses the reasoning:

> "There is no safe ephemeral no-persistence path through this lane, by design.
> A screening that reaches `disclosure.delivered` writes an append-only ledger
> row, an attempt, a session, a plan snapshot, boundary rows, transcript turns
> and — on completion — an `assessments` row and a terminal engagement. That
> durability *is* the feature. A 'canary mode' that skipped it would rehearse a
> different system from the one that runs, and building one would mean weakening
> the runtime to make a test convenient. We do not weaken the runtime for the
> canary."

**That position is NOT silently edited away, and its first clause still stands.**
A `canaryMode` / `skipPersistence` branch inside the real runtime and worker
path remains rejected, for its original reason. What PR105 built is a **parallel
path that never enters the lane** — no admission, no attempt, no session row, no
event client, no persistence import — so there is nothing for it to skip, and it
changes **no environment variable anywhere**. The full four-part record, including
what the old position's second clause still costs and what ships as a
consequence, is **[ADR-0013 §8](../adr/0013-phone-screening-runtime.md)**. Read
it before changing either document.

**The gates in front of it**, all of which are PLAN P0 and none of which is
engineering:

1. **TEL-01** — written Indian telecom counsel and carrier guidance mapping
   every DLT/UCC, consent, DND, caller-ID, recording and evidence obligation to
   a control, plus the registrations themselves.
2. **TEL-02** — a verified India-capable provider account, an approved route
   and an actual number. **Status: provisioned at the provider, not bound to
   the application, and not authorised for use.** Plivo India KYC, an Indian
   number, a Plivo SIP trunk and a LiveKit outbound SIP trunk were configured
   after this list was first written; **no real call has been placed.**
   Provisioning a route is not authorisation to use it — TEL-01, TEL-04,
   TEL-05, TEL-06 and TEL-07 gate that independently, and they are open. The
   application binding is deliberately deferred too: `PHONE_SIP_TRUNK_ID` is
   unset on every app and `PHONE_AGENT_NAME` is unset on the API. Binding the
   trunk is **step 3 of `phone-safe-dialer.md` §9**, and it is *not* the last
   wire: the two edits that follow it — the `PHONE_DIAL_ALLOWLIST` digest and
   `PHONE_DIAL_MODE=live` (§9 step 6, `phone-runtime.md` §11 step 9) — are the
   first configuration that can reach a carrier. `isLiveDialPermitted` requires
   **four** conditions — `PHONE_SCREENING_ENABLED`, `PHONE_RUNTIME_ENABLED`,
   `PHONE_DIAL_MODE=live` and a non-empty `PHONE_DIAL_ALLOWLIST` — and the
   trunk is **not** one of them: trunk readiness is a **separate** gate,
   `isPhoneTransportReady`, and `resolvePhoneSipClient` requires **both** before
   it will build a live client. Provisioning the trunk alone therefore dials
   nothing — not because it is one of several conditions, but because it sits
   outside the permission gate entirely and satisfies none of it. *(This entry previously read "we do not have a number to dial
   from". That was stale, and stale in the dangerous direction: it pointed at
   carrier capability as the blocker when the real blockers are the approvals
   below and the wiring above.)*
3. **TEL-03** — authenticated SIP, IP controls, credential rotation, spend caps.
4. **TEL-04** — Legal-approved disclosure and decline wording.
5. **TEL-05** — consent-source, DND and opt-out enforcement before every dial.
6. **TEL-06** — approval of the calling window. **The shipped 09:00–21:00 IST
   window diverges from TEL-06's stated 10:00–19:00 default, and there is no
   holiday calendar.** See ADR-0013 §1.
7. **TEL-07** — the dual-controlled emergency stop, drilled. §5 is the drill;
   the dual control is not yet in place.

**When it does run**, it runs on real rows: dial the owner's own number, take
the screening to a terminal state, then purge with the documented four-step
order in `phone-safe-dialer.md` — list artifacts, delete objects and manifests,
`clear_phone_attempt_recordings`, and only then post the terminal event.

## 8. Residuals

Carried forward, and stated because a gap list with wrong entries is worse than
no gap list.

* **The 09–21 IST window is an engineering default, not an approved one**, and
  diverges from PLAN TEL-06. No weekend skip, no holiday calendar. (ADR-0013 §1)
* **`slot_straddles_ist_midnight` is unreachable** while the window closes at
  21:00 and a slot is capped at 3600 s: the latest bookable end is 22:00 IST, so
  a straddling slot is refused `window_closed` first. The canary asserts the
  refusal that *actually* fires and names it accordingly. If the window is ever
  widened past 23:00 this becomes live and must be re-checked. It is another
  instance of the "a guard that cannot fire" class this lane keeps finding.
* **A hand-posted `day.rolled` wedges the ladder after one roll.** The
  `internal` source mints `internal:<engagement>:day.rolled:-1`, identical every
  day, so day two's post is answered as a replay of day one's verdict. Only
  `sweep_phone_day_rolled`, which scopes its dedup id by IST date, may drive
  transition #27. The canary drives the rolls through the production sweep for
  exactly this reason. **Do not post `day.rolled` by hand.**
* **`daily_attempt_exists` is normally shadowed by `not_yet_eligible`**, because
  every path returning an engagement to `eligible` with today's attempt on the
  books also pushes `next_eligible_at` to the next IST day. Both guards are
  real and the canary asserts them separately.
* **`appointment_exists` shadows every slot-shape refusal**, so shape probes
  need their own engagement.
* **The halt drill's "expected version" is not a lock** — see §5.
* **A clear can lift an escalation it never saw.** `clear_phone_halt` takes no
  expected reason, so a stronger halt raised in the one round trip between
  `/halt/clear`'s control read and the clear is lifted too. Closing it needs a
  compare-and-clear in SQL (a `clear_phone_halt` signature change). Probe after
  every clear.
* **Production halt mode is untested against production**, by constraint.
* **The direct-write audit is not tamper-proof.** Anyone who can already
  write the table can disguise a write as an RPC frame, and `TRUNCATE` is not
  covered. Historical (pre-0114) raw writes stay unaudited.
* **No leader election.** `claim_phone_sweep` is a claim and can lapse while its
  holder works; every sweep behind it is idempotent, which is what makes that
  acceptable. `phone-reconcile` still multiplies provider traffic per replica.
* **`reconcile()` still has no production caller** for `stuck_sessions`; whoever
  schedules it must verify the phone-aware predicate covers what they enable.
* **An unanswered `reconnect` charges the no-answer budget**, diverging from the
  P5 acceptance wording. Substrate-level; see `phone-runtime.md` §7.
* **The provider side is provisioned; the application side is deliberately
  not wired.** Plivo India KYC, an Indian number, a Plivo SIP trunk and a
  LiveKit outbound SIP trunk exist; `PHONE_SIP_TRUNK_ID` is bound nowhere, the
  API's `PHONE_AGENT_NAME` is empty, and no real call has been placed. Read
  every "no trunk / no number" sentence in this lane's docs at *harness* scope
  only. A configured trunk authorises nothing, and provisioning
  `PHONE_SIP_TRUNK_ID` is **not** the last step — the allowlist digest and
  `PHONE_DIAL_MODE=live` come after it (`phone-safe-dialer.md` §9 steps 3 and 6).
* **Canary-0 needs Docker.** There is no in-memory fallback and there must not
  be: a fallback would make "the substrate is fine" and "we could not check"
  look the same.
* **Canary-1's inert-dispatch control is now CONDITIONAL, not absolute.** A
  dispatch carrying no `attempt_id`/`epoch` used to be refused by the worker
  before `ctx.connect()`, unconditionally. PR105 adds a branch that reaches
  connect and speech without an attempt id, behind a three-condition gate (a
  worker-side Fly secret, the dispatch `mode`, the room `canary` marker). It is
  unreachable from a real candidate because the production metadata builders are
  literal closed-key constructors that cannot emit either marker — but the
  absolute form of the claim is no longer what ships. See ADR-0013 §8.4.
* **A lingering `PHONE_CANARY_ENABLED` secret is invisible to CI.**
  `validate-voice-worker-apps.mjs` scans only the `[env]` tables of the Fly
  configs, and the arming flag is a Fly **secret**. The post-run disarm is
  therefore an **ops assertion** (`fly secrets list`, names only) and not a CI
  one, and it is a numbered step in `phone-canary1.md` §9 rather than a memory.
* **The DB halt does not cover Canary-1.** It stops admission and the due pass;
  Canary-1 never admits. The abort is Ctrl-C, hang up, `fly scale count 0` —
  a real reduction in emergency-stop coverage, acceptable only for a supervised
  owner-to-self call with a second person present.
* **Canary-1's zero-network test claim is weaker than Canary-0's.** Canary-0's
  structural leg 1 is that the telephony SDK is not resolvable from
  `scripts/phone-canary/` at all. It IS resolvable from `app/api/src/__tests__`,
  so Canary-1's suite rests on dependency injection plus the runtime traps.
  Both facts are asserted by tests rather than described, so the difference
  cannot be borrowed by accident.
