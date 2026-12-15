# Runbook — Ashby runtime activation

Covers the worker/scheduler runtime added in Wave 2 Step 6: what it is, how to
turn it on in stages, how to turn it off, and how to read its health. Pairs with
[ADR-0012](../adr/0012-ashby-runtime-execution-topology.md) (why it runs
in-process) and [`ashby-screening-workflow.md`](ashby-screening-workflow.md)
(the domain behaviour it drives).

> **The runtime is DISABLED by default and this build changes nothing about the
> running system until an owner flips the flags below.** With the shipped
> defaults `createAshbyRuntime()` returns `null`: no Ashby client is constructed,
> no timer is armed, no DB poll is issued, and no network call is made.

---

## 1. What was missing before this change

The domain layer was complete; the composition root was not. At `1f813ac`:

| Gap | Effect |
|---|---|
| No queue consumer | A signed webhook durably enqueued an `ashby.signal` job that was never claimed. |
| `import_eligible` was terminal | The signal worker returned the verdict and discarded it — no import was ever scheduled. |
| No ingestion work item | `runImport` set the ingestion row to `queued` and enqueued nothing to pick it up. |
| `claim_ashby_operation` had no TS caller | The 0031 lease token was unobtainable, so the operation outbox could never drain. |
| No candidate/session/invite persistence | `runInviteDelivery` was a pure decision function. |
| No `ASHBY_API_KEY` | No code path could construct a client. |
| Nothing called `reclaimExpired` | A machine stopped mid-job left its lease to expire with no sweeper. |
| Reconciliation unscheduled and unguarded | The dropped-webhook safety net could not fire, and had no single-flight lock. |

---

## 2. Configuration

All values are validated and clamped in code; a malformed value falls back to its
default rather than failing the boot.

| Variable | Default | Meaning |
|---|---|---|
| `ASHBY_INTEGRATION_ENABLED` | `false` | Wave-2 master switch (webhook ingress). |
| `ASHBY_WEBHOOK_SECRET` | — | **Fly secret.** HMAC secret; ≥16 chars, `replace_me` rejected. |
| `ASHBY_RUNTIME_ENABLED` | `false` | **Independent** switch for workers + scheduler + outbound client. |
| `ASHBY_API_KEY` | — | **Fly secret.** HTTP Basic username against the fixed allowlisted origin. ≥16 chars. |
| `ASHBY_RESUME_HOSTS` | *(empty)* | Comma-separated **exact** hostnames for presigned resume downloads. Empty ⇒ SSRF allowlist DISABLED ⇒ every fetch fails closed. No wildcards, no suffix matching. |
| `ASHBY_SIGNAL_POLL_MS` | `5000` | Queue poll cadence (clamped 250–300 000). |
| `ASHBY_OPERATION_POLL_MS` | `5000` | Operation-outbox poll cadence (clamped 250–300 000). |
| `ASHBY_RECONCILE_INTERVAL_MS` | `900000` | Reconciliation cadence (clamped 60 000–86 400 000). |
| `ASHBY_RECLAIM_INTERVAL_MS` | `60000` | Expired-lease sweep cadence (clamped 5 000–3 600 000). |
| `ASHBY_LEASE_SECONDS` | `60` | Visibility window per claim (clamped 5–900). |
| `RESUME_SCANNER`, `RESUME_SCANNER_MAX_DB_AGE_HOURS`, `AV_UPDATER_*` | see §5a | Malware scanner and its signature-update lifecycle. Stage 5 cannot pass without them. |
| `ASHBY_PHONE_PARSING_ENABLED` | OFF in code; `"true"` in `fly.toml [env]` | Phone-parsing intake kill switch (ADR-0018). Only the literal `true` is ON. See §10. |
| `ASHBY_RECOMMENDATION_TAGS_ENABLED` | OFF in code; `"true"` in `fly.toml [env]` | Christy verdict tag kill switch (0134). Only the literal `true` is ON. See §11. |
| `ASHBY_THIN_SCORECARDS_ENABLED` | OFF in code; `"true"` in `fly.toml [env]` | Thin-call scorecard kill switch (request 2A). On: a thin call with a verdict gets its Ashby scorecard, marked as thin. Only the literal `true` is ON. See §14. |

**The runtime starts only when all four of these hold:**
`ASHBY_INTEGRATION_ENABLED=true` **and** a usable `ASHBY_WEBHOOK_SECRET` **and**
`ASHBY_RUNTIME_ENABLED=true` **and** a usable `ASHBY_API_KEY`.

Secrets are installed **only** through the approved mechanism:

```bash
fly secrets set ASHBY_API_KEY=... --app project-hello-api
fly secrets set ASHBY_WEBHOOK_SECRET=... --app project-hello-api
```

Never put a secret in `fly.toml [env]`, in `.env.example`, in a commit, or in
chat. `scripts/scan-secrets.sh` and `scripts/validate-no-secrets-baked.sh` gate
this in CI.

---

## 3. What the runtime does

Four independent, jittered, single-flight loops (see `scheduler.ts`):

| Loop | Work |
|---|---|
| `signal` | Claims `ashby.signal`, `ashby.import`, `ashby.ingestion` jobs through the leased queue runner. |
| `operation` | Claims `invite_delivery`, `scorecard_write` and, with its switch on, `recommendation_tag` operations, one per lane per tick. **Never `stage_move`** (see §7, §11). |
| `reconcile` | The dropped-webhook safety net, under a DB single-flight lease. |
| `reclaim` | `reclaimExpired` — requeues or dead-letters jobs whose lease expired. |

M017 (ADR-0018) adds a `profile_sweep` loop beside these, and the main runner
also claims the `ashby.profile` jobs it enqueues. Both are described in §10.

The chain: signed webhook → receipt + outbox (one transaction) → `ashby.signal`
→ authoritative `application.info` re-read + mapping/stage gate → `ashby.import`
(dedup-keyed by **application**, so duplicate webhooks and reconciliation
recoveries converge to one import) → link + `invite_delivery` operation +
`ashby.ingestion` job → ephemeral fetch/scan/parse → candidate → one manual
24-hour invite, whose delivery operation rests at `awaiting_manual_delivery`
until an admin obtains the link (§5).

**Multi-machine safety** comes from the database leases (`FOR UPDATE SKIP
LOCKED` + compare-and-set on the live lease token), never from an assumption
about how many machines are running. `auto_start_machines = true` means that
number is not ours to assume.

---

## 4. Staged activation

Do not proceed on a red gate. Each stage is independently reversible.

| Stage | Flip | Exit gate |
|---|---|---|
| 0 | Deploy with everything off. | `GET /api/integrations/ashby/mission-control/health` reports every boolean false; webhook returns 503; no Ashby traffic. |
| 1 | `fly secrets set ASHBY_API_KEY=…`, then `ASHBY_RUNTIME_ENABLED=true`. Integration still off. | Health shows `apiKeyConfigured: true`, `runtime.active: false`. Still no imports. |
| 2 | Probe a job: `GET …/mission-control/jobs/{externalJobId}/stages` (admin). | Sanitized stage ids returned; **no mutation appears in the Ashby audit log**. |
| 3 | Create mappings: `POST …/mission-control/mappings` (admin). | Every mapping lands `paused`. Enabling an incomplete/drifted mapping is refused by the DB. |
| 4 | `ASHBY_INTEGRATION_ENABLED=true`, register/enable the webhook. **All mappings still paused.** Ashby's signed idless configuration `ping` is acknowledged with 200 and stores/queues nothing. | Webhook shows enabled; receipts accumulate only for real events; reconciliation advances; **zero imports**. |
| 5 | `ASHBY_RESUME_HOSTS=<exact presigned host>`; confirm `RESUME_SCANNER=clamav`. | Health shows `resumeAllowlistEnabled: true` **and `scanner.ready: true`** (§5a — an installed `clamscan` is not enough). One synthetic resume ingests end-to-end; the bucket holds no Ashby original. |
| 6 | Enable **one** mapping via `POST …/mappings/{id}/resume`. | One application flows to a minted invite whose delivery operation rests at `awaiting_manual_delivery`. An admin then clicks **Get invite link** in Mission Control (or calls `POST …/workflows/{id}/invite`), receives the candidate URL once, and the operation becomes `succeeded`. Email stays `blocked_provider`. |
| 7 | Remaining mappings. | DLQ empty; reconciliation advancing; `no_progress_runs` at 0. |

There is deliberately **no write-back stage**: see §7.

---

## 5a. Malware scanner: signature freshness

Resume ingestion cannot be activated until the scanner can actually screen. The
binary being present is **not** that.

### The failure this section exists to prevent

A live production machine had `RESUME_SCANNER=clamav`, a working `clamscan`, a
clean fixture that exited 0 and an EICAR fixture that exited 1 — and libclamav
warning `virus database is older than 7 days` on every invocation. The image ran
`(freshclam --quiet || true)` once at build time and the runtime is non-root
with no updater, so the signatures were frozen at image-build time and could
only get older. Every "clean" verdict was a scan against dead signatures, and
nothing in the product could tell the difference: `clamscan` exits 0 on a clean
file whatever its database age.

### What changed

- **The image bakes no signature database at all.** The build-time
  `freshclam || true` is gone and is not replaced by a mandatory build-time
  download: ClamAV's CDN rate-limits datacentre egress (HTTP 429), so requiring
  it would trade a silent security failure for a flaky build. The database is
  owned entirely by the runtime.
- **The container's PID 1 is a supervisor** (`dist/src/container/entrypoint.js`)
  that runs one `freshclam` attempt at start and then hourly, forwards
  `SIGTERM`/`SIGINT`/`SIGHUP` to the API child, and exits with the child's
  status. Updates are single-flight (two concurrent `freshclam` processes
  writing one database directory is the update race that could corrupt a scan),
  bounded by `AV_UPDATER_TIMEOUT_MS`, and run as the unprivileged user against a
  root-owned read-only `freshclam.conf`. There is no daemon and no socket — the
  scanner shells out to `clamscan`.
- **A failed update never crash-loops the API.** It degrades the resume path
  only; exiting would turn a degraded feature into an outage and restart
  straight back into the same rate limit. Truthfulness is preserved by the
  scanner verdict and by health, not by killing the process.
- **The scanner proves freshness before it scans.** It reads the build time from
  the CVD/CLD header's epoch field — machine-readable, no locale, no stderr
  scraping — and rejects the file if the `daily` database is missing,
  unreadable, corrupt, or older than `RESUME_SCANNER_MAX_DB_AGE_HOURS`. On a
  stale database `clamscan` is **not invoked at all**, so a stale `exit 0` can
  never be mistaken for a clean verdict. Age is judged on `daily` because `main`
  is republished roughly yearly; `main` must still be present and parseable.
- **A late ClamAV release is not a stale database.** ClamAV publishes `daily`
  about once a day, so the 24 h ceiling has no margin of its own. A database past
  the ceiling is accepted for up to 7 days, but only if its version is at or above
  what the publisher advertises in DNS (see below).
- **Scanning is process-wide serialized with bounded backpressure.** Loading a
  real database costs roughly 1 GiB per `clamscan`; concurrent processes can OOM
  the 2 GiB Fly machine. One scan runs, at most two wait, and excess work fails
  closed as `scanner_busy`. The 120 s binary timeout covers measured shared-CPU
  cold loads. Health additionally runs a cached real-binary EICAR capability
  proof, so fresh headers alone can never produce `scanner.ready: true`.

### Configuration

| Variable | Default | Bounds | Meaning |
|---|---|---|---|
| `RESUME_SCANNER` | `test` (prod: `clamav`) | — | `clamav` selects the production scanner **and** enables the updater. |
| `RESUME_SCANNER_DB_DIR` | `/var/lib/clamav` | — | Database directory; owned by the runtime user, mode 0700. |
| `RESUME_SCANNER_MAX_DB_AGE_HOURS` | `24` | 1–168 | Maximum `daily` age without upstream proof. Deliberately far stricter than ClamAV's own 7-day warning. Malformed ⇒ default. |
| `RESUME_SCANNER_TIMEOUT_MS` | `120000` | 30–300 s | Per-binary bound; queue wait is separately bounded by the same value. |
| `AV_UPDATER_INTERVAL_MS` | `3600000` | 15 min–12 h | How often this machine checks for a new database and reads the upstream record. ClamAV publishes about once a day, so this does not buy 24 hours of slack on the ceiling. Keep a full cycle, including run time, under half of the 3-hour evidence window. |
| `AV_UPDATER_TIMEOUT_MS` | `600000` | 60 s–30 min | Hard wall-clock bound per attempt; covers a cold ~113 MB download. |

### The cold-start window is fail-closed, on purpose

Between container start and the first successful update there is **no** database,
so every resume ingestion is refused with `signatures_missing` and health reports
`scanner.ready: false`. On a warm machine this is a one-off ~30–60 s window
(`main` ~89 MB + `daily` ~23 MB); afterwards `ScriptedUpdates` fetches a few
hundred KB per refresh. Refusing to screen is the correct behaviour, and it is
visible rather than silent — which is the whole difference from the defect above.

### A late ClamAV release does not stop ingestion

On 2026-11-04 that day's `daily` ran hours late. The machine held the newest
database in existence, crossed the 24 h ceiling anyway, and every resume ingestion
stopped with `scanner_signatures_stale` until the ceiling was raised by hand.

After every update attempt the supervisor reads the DNS record
`current.cvd.clamav.net` and writes it to `AV_UPDATER_STATUS_FILE`. A record looks
like `1.4.6:63:28173:1793782800:1:90:49192:339`: the third value is the `daily`
version and the fourth the record time. A database past the ceiling is accepted only
when all of these hold:

- it is no more than 7 days old (`UPSTREAM_CONFIRMED_MAX_DB_AGE_HOURS`);
- its `daily` version is at or above the advertised version;
- the lookup is under 3 hours old, and the record was under 12 hours old when read;
- the status file is a regular file owned by the runtime user and writable by no
  one else.

**The freshclam exit status is deliberately not evidence.** freshclam exits 0 while
on a CDN cool-down after a 429 or 403, without checking anything, so
`last_exit_code: 0` and `consecutive_failures: 0` can sit on a machine that is
falling behind. Do not treat them as proof that signatures are current.

**The DNS record is not authenticated.** A forged answer with a low version can make
this machine accept what it holds, for up to the 7-day limit and no longer. It is the
same record freshclam trusts when deciding whether to download, so a forged answer
already stops updates. Databases remain signed either way.

How long a database that is genuinely behind can still be accepted past the ceiling:
about 2.5 hours normally, about 4.5 hours if lookups are failing, and up to about 16
hours if the publisher's record has stopped being regenerated or a resolver serves
stale answers. If the publisher itself rolls back to a lower version, a machine on
that version is accepted, up to the 7-day limit. An answer with a lower
version is ignored unless its record is newer, so a stale resolver cannot reopen a
gate that a newer version closed, and one bad answer does not jam the evidence.

| Signal | Meaning |
|---|---|
| Health warning `scanner_upstream_late` | This path is in use: past the ceiling, and still the newest published. Each scan also logs `signatures_upstream_confirmed`. |
| Health warning `scanner_upstream_unverified` | The status file holds no usable evidence. Scanning is fine today, but **a late release would stop ingestion at 24 h**. Fix this first. |
| Log `upstream_lookup_failed`, `upstream_lookup_timeout`, `upstream_record_invalid` | The DNS read failed. The last good evidence stays usable for up to 3 hours, and the ceiling applies after that. |
| Log `upstream_record_stale` | The record is over 12 hours old or dated more than an hour ahead, so it was not used. If it persists, ClamAV has stopped regenerating it. |
| Log `upstream_answer_regressed` | An answer with a lower version and no newer record time was ignored. A resolver is serving stale data, or an earlier answer was wrong. |
| Log `upstream_evidence_refused` | The status file is not a regular file owned by the runtime user, is writable by others, or cannot be examined. The gate refuses it, and `scanner_upstream_unverified` does not cover this case. |
| Log `status_write_failed` | The supervisor could not write the status file, so the API has no evidence. |

Nothing pages on these warnings. They appear on the health endpoint only.

To check by hand whether upstream is late or this machine is behind:

```bash
# the third value in the answer is the newest published daily version
nslookup -type=TXT current.cvd.clamav.net
# the third value in the header is the local version; the file is daily.cld once an
# incremental update has applied, and daily.cvd before that
fly ssh console -a project-hello-api -C "head -c 100 /var/lib/clamav/daily.cld"
fly ssh console -a project-hello-api -C "head -c 100 /var/lib/clamav/daily.cvd"
# `upstream.daily_version` is what this machine last read
fly ssh console -a project-hello-api -C "cat /tmp/av-updater-status.json"
```

### Operator verification

Health is the fleet-wide check; run it after any deploy that touches the image.

```bash
curl -sS -H "Authorization: Bearer <interviewer+ token>" \
  https://<api-host>/api/integrations/ashby/mission-control/health \
  | jq '{status, reasons, scanner}'
```

Expected once a machine has completed its first update:

```json
{
  "status": "healthy",
  "reasons": [],
  "scanner": { "mode": "clamav", "ready": true, "signatureAgeSec": 1832, "maxAgeSec": 86400, "reason": null }
}
```

`signatureAgeSec` normally runs up to about 24 h, because ClamAV publishes `daily`
about once a day. A large value is not by itself a fault.
The first authenticated health read also performs a cached real EICAR binary
proof and can take one scan budget. `ready: false` with `signatures_missing` in
the first minute after a deploy is expected; `capability_timeout`,
`capability_failed`, or `scanner_busy` means the binary/resource proof did not
pass and activation must stop.

To verify the container itself (image build + rehearsal, before deploying):

```bash
docker build -t hello-api-av app/api
# 1. no database is baked in
docker run --rm --entrypoint ls hello-api-av -la /var/lib/clamav
# 2. the runtime user owns the database directory and cannot rewrite its config
docker run --rm --entrypoint id hello-api-av            # uid != 0
docker run --rm --entrypoint stat hello-api-av -c '%U %a' /var/lib/clamav /etc/clamav/freshclam.conf
# 3. a real update, then a real scan: clean accepted, EICAR rejected
docker run --rm --entrypoint sh hello-api-av -c '
  freshclam --config-file=/etc/clamav/freshclam.conf --stdout >/dev/null &&
  printf "ordinary resume" > /tmp/clean.txt &&
  clamscan --no-summary --infected /tmp/clean.txt; echo "clean exit=$?" &&
  printf %s "X5O!P%@AP[4\\PZX54(P^)7CC)7}\$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!\$H+H*" > /tmp/eicar.txt &&
  clamscan --no-summary --infected /tmp/eicar.txt; echo "eicar exit=$?"'
# expect: clean exit=0, eicar exit=1, and NO "database is older than" warning
```

### Rollback

Rollback is configuration-only; nothing here has a migration or a data footprint.

| Symptom | Action |
|---|---|
| Ingestion blocked with `signatures_stale` | First compare the local version with the published one (see above). If this machine is behind, the updater is the problem. If it is current, the evidence is failing: read `/tmp/av-updater-status.json`, then the log signals in the table above, or the database is past the 7-day limit, which no evidence extends. Raising `RESUME_SCANNER_MAX_DB_AGE_HOURS` (bounded 1–168, **never above 168**) is an incident measure, not a setting. Set by `fly secrets` it overrides `fly.toml`, so remove it afterwards, but only once `/tmp/av-updater-status.json` shows an `upstream` block. Removing it restarts the machine and re-downloads about 113 MB, so space it from any deploy. |
| Updater failing persistently (CDN rate limit / egress block) | Leave it fail-closed. Resume ingestion pauses; every other surface is unaffected. Do **not** disable the freshness check. |
| The whole scanner change must be reverted | `fly deploy` the previous image. `RESUME_SCANNER=test` is **not** a valid production rollback: the test scanner is not anti-malware evidence and health reports it `ready: false` with reason `test_scanner`. |
| Ingestion must stop entirely | Pause the mappings (§6), or `ASHBY_RUNTIME_ENABLED=false`. |

There is deliberately no switch that accepts a stale database. The only way to
scan is to have current signatures, or the newest ones published, and a passing
real-binary capability proof.

Accepted availability/defence-in-depth residuals for this phase:

- A new machine depends on ClamAV's CDN for its initial database. Rate limiting
  leaves resume ingestion visibly fail-closed; it never weakens scanning or
  takes down unrelated API surfaces.
- The non-root API/updater user owns the signature directory. A future hardening
  phase may split updater and parser UIDs; current protection assumes no API
  remote-code execution and never treats header freshness as the sole readiness
  proof.

---

## 5. Handing the candidate their link (manual delivery)

Minting an invite produces only a SHA-256 digest — by design, so a leaked
database or log cannot be replayed. That means the plaintext link exists for
exactly one moment: the HTTPS response to an authenticated admin.

**Operator flow.** Mission Control → *Application workflows* → **Get invite
link** (or **Reissue invite link**). The link is shown once with its true
expiry and a Copy button; send it to the candidate yourself. Equivalent API:

```
POST /api/integrations/ashby/mission-control/workflows/{applicationLinkId}/invite
```

**Guarantees.**

- Admin-only. Interviewer, viewer, candidate and unauthenticated callers get
  403 and no token is minted.
- Atomic revoke-then-issue in one transaction: reissuing kills the previous
  link before the new one exists, so there is never more than one live invite
  for the session.
- Exactly 24 hours, pinned by a database CHECK.
- The response is `Cache-Control: no-store, private`. The token rides in the
  URL **fragment**, which browsers never send to a server, and the candidate
  page moves it straight into memory and strips it from the address bar.
- The token is never logged, audited, persisted, placed in a query string, or
  sent to Ashby. Only its digest reaches the database.
- Refused for a terminal application (`blocked_terminal`) and for one whose
  screening session has not been materialized yet (`not_ready`).

**Why the operation says `awaiting_manual_delivery`.** Until a human has taken
possession of a usable link, no candidate can be contacted. Reporting that
operation as `succeeded` — which an earlier revision did — told the operator
delivery had happened when it had not. `succeeded` now means exactly one thing:
an authorized admin obtained the link.

**The link is genuinely unrecoverable.** If it is lost, reissue. There is no
"show it again", because the server does not have it.

**Why the email operation ends `failed / blocked_provider`.** The email channel
is provider-gated and has no transport wired at all, so it sends nothing. The
worker therefore records it as a durable, NON-retryable failure carrying the
sanitized reason `blocked_provider` rather than completing it. Marking it
`succeeded` would be the same untruth the manual channel was repaired for: an
operator reading Mission Control would see a delivered email that no candidate
ever received. A mapping in `email` or `both` mode will accumulate these; that
is the honest signal that the mapping needs a decision — switch it to the manual
channel, or wait for an approved provider and verified domain. The manual half
of a `both` mapping is unaffected and still delivers.

## 6. Rollback

Rollback is a flag flip at any stage, in this order:

1. `fly secrets unset ASHBY_RUNTIME_ENABLED` (or set `false`) → the scheduler
   never starts on the next boot; loops stop, in-flight leased work either
   completes or is failed under its lease during graceful shutdown.
2. Pause mappings (`POST …/mappings/{id}/pause`) → no new work is admitted, and
   the operation worker re-checks mapping status at execution time, so a pause
   landing mid-flight stops new deliveries too.
3. `ASHBY_INTEGRATION_ENABLED=false` → the webhook returns 503 and makes no DB or
   network call.

Step 1 or step 3 also stops the third write of §7, Lexy's R1-over-Meet feedback
card (M034 S09): its job reads both switches before every post and, with either
off, holds the card (`ashby_inactive`, warning `r1_meet_feedback_ashby_inactive`,
receipt `failed`, re-postable). Step 2 does NOT stop it: Meet bookings are not
mapping-based. Its own kill switch, which leaves the rest of Ashby running, is a
blank `R1_MEET_ASHBY_FEEDBACK_FORM_ID` (`r1-operations.md`, "R1 over Google Meet:
Lexy's scorecard as Ashby feedback", Rollback).

**No migration rollback is required.** `0032` is additive only (one CHECK
extension on `lifecycle`, one on `chk_audit_action`, three nullable columns with
defaults, four new functions, two replaced functions, one new trigger). It
deletes no data and retypes no column; `scripts/migrate-rollback.test.mjs`
confirms the forward-only/no-destructive-DDL property. Reverting the application
code while leaving 0032 in place is safe — the new values and functions simply go
unused.

---

## 7. What is written back to Ashby (read this before "fixing" it)

Three things are written. A completed screening parks at the `writeback_pending`
lifecycle state (0032), and then:

- `scorecard_write` submits the scorecard through `applicationFeedback.submit`,
  bound to the verified form (`HELLO_CHRISTY_SCORECARD_BINDING`, see
  `ashby-scorecard-fields.md`). An Ashby scorecard cannot be retracted. A thin
  call (interview evidence graded `insufficient`) that has a verdict gets a card
  too, marked as thin in the Summary's first line (§14).
- `recommendation_tag` keeps one Christy verdict tag on the candidate (§11).

And, outside this lifecycle, the R1-over-Meet lane (M034 S09, dark until
`R1_MEET_ENABLED` and `R1_MEET_ASHBY_FEEDBACK_FORM_ID` are set) writes:

- Lexy's R1 scorecard of a Meet interview, through `applicationFeedback.submit`
  with the interview event and the Lexy Ashby user, on the Lexy form of
  `R1_MEET_ASHBY_FEEDBACK_FORM_ID` (`r1-operations.md`, "R1 over Google Meet:
  Lexy's scorecard as Ashby feedback"). Like the Christy card it cannot be
  retracted. It honours §6 steps 1 and 3; its own kill switch is a blank form id.

Nothing else is published: no `applicationFeedbackRequest.create`, no
`application.changeStage`, and **no TA stage move**. There is no auto-reject
anywhere. A tag says what the screening concluded; it moves nobody.

Three independent locks keep the stage move out:

1. **The worker refuses.** `SUPPORTED_OPERATION_TYPES` is `['invite_delivery',
   'scorecard_write', 'recommendation_tag']`; `stage_move` is never passed to
   `claim_ashby_operation`.
2. **The database refuses.** The 0029 `trg_ashby_operation_dependency` trigger
   raises `P0001` if a `stage_move` tries to reach `running`/`succeeded` before
   its `scorecard_write` dependency has succeeded.
3. **The saga refuses.** `enqueueStageMove` re-reads `application.info` and skips
   with `human_moved` unless the application is still at the mapped AI stage — a
   human's move is never undone.

`ashby-writeback-fail-closed.test.ts` asserts these as an executable gate.
**Unlocking the stage move is not a flag flip: widening
`SUPPORTED_OPERATION_TYPES` to include it would break the guarantee.**

---

## 8. Health and operability

`GET /api/integrations/ashby/mission-control/health` (interviewer+). Returns
**booleans, bounded integers and counts only** — never the API key, the webhook
secret, an allowlisted host, an invite token, a presigned URL, or any candidate
field. `provider` is always `unknown`: the handler contacts no provider, so
claiming `ok` would be a lie.

The public `GET /api/health` deliberately remains a liveness-only `{ok:true}`.

**Three independent signals, because none alone is truthful.**

1. **In-process scheduler heartbeat** (`scheduler`): real tick bookkeeping from
   the live scheduler handle — `lastTickAt`, `ticks`, `errors`,
   `consecutiveErrors`, and a `stale` flag when a loop has not ticked within
   three of its own intervals (floor 30 s). `registeredInThisProcess: false`
   means *this machine* has no scheduler; it is **not** a claim about the fleet,
   because `auto_start_machines` can run several machines.
2. **Durable backlog** (`backlog`): correct on any machine — `queuePending`,
   `dlqDepth`, `oldestPendingAgeSec`, `operationsPending`, `operationsFailed`,
   `operationsAwaitingDelivery`, `writebackPending`, `reconcileNoProgressRuns`,
   `reconcileLastSuccessAt`, and (0035) `operationsBlockedPrerequisite`,
   `operationsFailedPrerequisite`, `ingestionStuckQueued`,
   `ingestionStuckFetching`, and `operationsBlockedFailedIngestion`. The last four separate "waiting on a prerequisite"
   from "broken": a prerequisite-gated invite counts as `operationsPending`
   forever and a stranded ingestion had no signal at all, so a failure of that
   shape was previously discoverable only by direct database inspection. See
   [ashby-canary-ingestion-delivery-recovery.md](ashby-canary-ingestion-delivery-recovery.md).

3. **Malware scanner readiness** (`scanner`, §5a): the resume path is
   fail-closed without current ClamAV signatures, so an activation health
   surface that ignored it would show `healthy` while every ingestion was being
   refused. Reports a mode enum, `ready`, `signatureAgeSec`, `maxAgeSec` and a
   stable reason code — never a path, a ClamAV or signature version, a mirror,
   or a filename. The built-in development test scanner is **never** `ready`.

`status` is `healthy` / `degraded` / `idle` (idle = the integration is switched
off, which is neither healthy nor broken), with stable `reasons` codes:
`dlq_non_empty`, `queue_not_draining`, `reconciliation_not_advancing`,
`scheduler_loop_stale`, `scheduler_stopped`, `backlog_unavailable`,
`scanner_signatures_stale`, `scanner_signatures_missing`,
`scanner_signatures_unreadable`, `scanner_signatures_corrupt`,
`scanner_test_scanner`, `scanner_scanner_not_configured`. Thresholds
are returned in the payload so an alert can be written against them.

**Config-active is never reported as worker-live**: an integration with every
flag on but a dead scheduler reports `degraded`, not `healthy`.

### Triage

| Symptom | Likely cause | Action |
|---|---|---|
| Jobs accumulate, no imports | Runtime flags off, or the mapping is paused/drifted | Check health booleans; check mapping status. |
| Resume ingestion always `failed_review` with an allowlist reason | `ASHBY_RESUME_HOSTS` empty or wrong | Set the EXACT presigned host. No wildcards. |
| Resume ingestion always `failed_review` and health shows `scanner.ready: false` with `signatures_missing` | The machine has not completed its first signature update (normal for ~30–60 s after a deploy), or the updater cannot reach the CDN | Wait one interval and re-check. If it persists, check egress to `database.clamav.net`; the scanner stays fail-closed until it succeeds (§5a). |
| Health shows `scanner_signatures_stale` | `daily` is past `RESUME_SCANNER_MAX_DB_AGE_HOURS` and could not be shown to be the newest published: this machine is behind, the upstream evidence is failing, or it is past the 7-day limit | Compare local and published versions (§5a). Behind: investigate egress and rate limiting, remembering that freshclam exits 0 on a cool-down, so a clean updater status proves nothing. Evidence failing: check the log signals in §5a; for lookup failures, fix DNS egress. Do **not** widen the ceiling as a permanent fix; ingestion refusing to run on dead signatures is the intended behaviour. |
| Health warns `scanner_upstream_late` | ClamAV has not published a newer `daily`; this machine holds the newest one | Ingestion continues for up to 7 days of silence from the publisher, and stops after that. Nothing pages on this warning, so look at ClamAV's status if it lasts more than a day or two. |
| Health warns `scanner_upstream_unverified` | The status file holds no usable evidence of what ClamAV has published | Fix before the next late release. Check the log signals in §5a. |
| Health shows `scanner_test_scanner` in production | `RESUME_SCANNER` is not `clamav` | The development scanner is not anti-malware evidence. Set `RESUME_SCANNER=clamav` and redeploy. |
| Ingestion stuck at `failed_review` and refusing to requeue | Requeue ceiling (5) reached — 0032 returns `retry_exhausted` | Investigate the underlying fetch/scan/parse failure; this is a deliberate stop, not a bug. |
| `no_progress_runs` climbing on a checkpoint | A full resync is permanently larger than `item_cap` | Raise `maxItems`/`maxPages` for that stream, or investigate why the stream will not drain. **Do not** "fix" it by advancing a partial cursor — that skips applications permanently. |
| Reconciliation never runs | Another runner holds the single-flight lease, or the lease is stranded | `begin_ashby_sync_run` returns `locked`; the lease self-expires on its deadline. |
| DLQ growing | Repeated handler failures | Inspect `job_dlq`; replay with `replayDlq` after fixing the cause. |
| Retry refused with `blocked_terminal` | The application is withdrawn/deleted/cancelled | Correct — terminal work is never resurrected. |
| Retry refused with `retry_exhausted` | `attempts` reached `max_attempts` | Deliberate bound. Investigate rather than forcing. |
| `operationsAwaitingDelivery` climbing | Invites minted but no admin has taken the links | Expected until an operator runs the §5 hand-off. Not an error. |
| `operationsBlockedPrerequisite` non-zero | Invites correctly WAITING on a paused mapping or an unfinished resume ingestion | Not an error, and it consumes no attempt. Resume the mapping, or let ingestion finish. Subtract `operationsBlockedFailedIngestion` for the genuinely transient count. |
| `invite_blocked_failed_ingestion` in `reasons` | An invite is blocked behind a `failed_review` ingestion, which only a human can requeue | Real, non-transient. Fix the `failed_reason` cause, then requeue the ingestion per §2a of the recovery runbook. It will never clear on its own. |
| `ingestion_stuck` in `reasons` | A resume ingestion has sat in `queued`, `fetching`, `scanning`, `extracting` or `structuring` past the stuck window | Real fault, but the diagnosis now DEPENDS ON WHICH counter is non-zero — read them individually, the reason string alone is ambiguous. `_queued`/`_fetching`: check the scanner first, it is the usual cause. `_scanning`/`_extracting`: a process died mid-flight; 0097's rescue re-drives these automatically once the row is 900s stale, so a non-zero count that PERSISTS means the rescue is being refused (budget exhausted, or the scanner gate is blocking the job claim). `_structuring`: **always needs a human** — see below. |
| `invite_prerequisite_failed` in `reasons` | Invites killed by the pre-0035 ordering defect | Recovery backlog, not a live fault. Run `reopen_ashby_invite_delivery` per the recovery runbook. |
| `writebackPending` climbing | Screenings completing: a completed screening parks at `writeback_pending` and stays there | Expected (§7). The scorecard and the Christy tag (§11) are separate operations; nothing moves the lifecycle on. |
| A workflow shows `screened: not parked` (session `completed`, lifecycle not `writeback_pending`, not terminal) | The completion observer's park did not land — it is best-effort so that a transient failure can never discard a scored assessment | The assessment itself is safe and visible on the ordinary session surfaces. The observer enqueues the scorecard and the Christy tag (§7, §11) only after the park lands, so that result has neither in Ashby until a later completion re-parks it. Re-parking is idempotent: it self-corrects on any later completion for that session, and the state is legible here rather than log-only. |
| An `invite_delivery` operation shows `failed / blocked_provider` | The email channel is gated off (§5) | Expected for `email`/`both` mappings. Switch the mapping to `manual`, or wait for an approved provider. |
| Health `degraded` with `scheduler_loop_stale` | A loop stopped ticking on THIS machine | Check the process; the backlog fields tell you whether another machine is still draining. |

---

## 9. Known limitations recorded honestly

- **Pinned-IP failover is live** (`resume-transport.ts`). `maxPinnedIps` is no
  longer computed-and-ignored: the transport now walks a bounded, ordered set
  of the already-validated addresses (IPv4 first, then IPv6, resolver order
  preserved within each family, de-duplicated, capped at 4) and moves to the
  next one **only** on a connect/TLS/socket failure raised *before* a response
  begins. Once the server has answered — any status, any byte of body — the
  attempt is final, because replaying a one-shot presigned GET is neither safe
  nor useful. The whole sequence shares the caller's single wall-clock budget,
  so failover cannot extend the fetch deadline. Ordering does not filter:
  every address the orchestrator asserted public stays eligible, so the
  upstream all-address check is not quietly narrowed to "the v4 records were
  fine". Each attempt also carries a **5s connect sub-budget**: an address that
  raises no error but silently drops packets is the textbook black hole, and an
  error-only failover trigger would miss exactly the case failover exists for.
  Sub-budget expiry counts as a bad address (retryable); the caller's overall
  deadline still outranks it, so this can only make a fetch finish sooner.
- **A resume ingestion whose attempt ceiling was burned by one defect can be
  corrected once, with attribution.** `reset_ashby_ingestion_attempts` (0036)
  is allowlisted by `failed_reason` to transport-shaped failures, refuses a
  terminal application or a non-`failed_review` row, audits the pre-reset count,
  and changes neither the state nor the ceiling of 5. The honest limitation is
  recorded in the migration header and the recovery runbook: `fetch_http_error`
  covers both a provider error status and a status-0 connect failure, so
  allowlist membership is necessary but never sufficient — the operator confirms
  the URL fetches by hand before calling it.
- **Reconciliation progress strategy** is option (c) from the acceptance matrix:
  keep the bounded caps and make a non-advancing run *observable* via
  `no_progress_runs`, rather than advancing a partial cursor. Chosen because
  advancing past unprocessed work would silently skip applications.
- **Health is now heartbeat + backlog derived** (§8). The heartbeat is
  process-local by necessity; the backlog is the fleet-wide signal.
- **No web UI** for the mapping-provisioning or stage-probe endpoints — they
  remain API-only. Mission Control *does* now carry the manual invite hand-off
  (§5).
- **`consent_at` is NULL for Ashby-originated candidates.** The recruiter upload
  path stamps it because a human watched the submission happen; an Ashby import
  has no such moment — the applicant consented in the tenant's system at a time
  only the tenant knows. Writing `now()` would fabricate a consent timestamp, so
  it is deliberately left null. This is also the safe choice: the column default
  keeps `consent_source='job_application'`, so the DSAR/recording/outbound gates
  stay exactly as restrictive as for every other candidate — nothing is
  over-permitted. Setting a real value needs the tenant/legal evidence that is
  out of scope here (Legal D-010 remains an unwaived go-live gate).
- **Queue error text is allowlisted, not denylisted.** A handler error that is
  not already a stable snake_case code is persisted as `unknown_error`; the
  detail is lost on purpose so a driver message carrying row content can never
  reach `job_queue.error_message` or the DLQ.

---

## 10. Phone-parsing intake (M017, ADR-0018)

An Ashby application with no resume, or whose resume could not be read
(`failed_review` on a document verdict: `scan_infected`, `guard_*`,
`parse_extract_failed`, `parse_no_output`, `parse_output_exceeded` or
`no_extractable_fields`), is screened by phone from its Ashby candidate record: name,
email and the primary number. A resume-parsing candidate whose resume has no
valid +91 mobile gets the Ashby number as a fallback. A `failed_review` on a
machine-class reason (a parser, scanner or provider outage, a deferral
deadline, `materialize_failed`, `unexpected_error`, the legacy `parse_error`
or `parse_bad_output`) does NOT fall back: recover it with the usual
requeue, and the resume is read. A `phone_parsing` link whose ingestion
something requeued anyway logs `ashby_phone_parsing_ingestion_requeued`
(warn); the ingestion handler never reads it. The decision, its rules
and its owner choices are in
[ADR-0018](../adr/0018-ashby-phone-parsing-intake.md); this section is the
operator's view.

### The kill switch: `ASHBY_PHONE_PARSING_ENABLED`

Read as the literal `true` only: unset, `TRUE`, `1` or anything else is OFF.
Production ships ON through `app/api/fly.toml [env]`.

| | ON | OFF |
|---|---|---|
| Profile job enqueue at import (15 min later) and on a `phone_invalid` or a document-verdict `failed_review` | Enqueued | Not enqueued |
| `profile_sweep` loop | Claims due links and enqueues them | Ticks and does nothing. No claim is made, so no link spends a profile attempt |
| `ashby.profile` job | Classifies, applies the profile, evaluates the prerequisites | Returns without doing anything |
| Due loop, `phone_parsing` engagements | Dialled like any other engagement | **Every dial is held**, in SQL: scheduled first calls, HR "Call now" ("Call candidate"), rescreens and booked appointments alike. The requests are accepted and stay due; they dial once the switch is back on. Only a reconnect of a call that is already live still flows |
| Resume-parsing engagements, including ones dialling an Ashby fallback number applied earlier | Unaffected | Unaffected |

Always on, whatever the switch: a resume parse never overwrites a valid number,
a late resume is never bound to or parsed over a `phone_parsing` link,
phone-parsing calls render no-resume instructions and are scored without resume
evidence, the identity-mismatch release runs, and a DSAR delete terminates the
candidate's live links. The switch is not a phone halt: `POST /api/phone/halt`
(`set_phone_halt`) remains the fleet-wide emergency stop for every call.

**Turn it off** (no code deploy; a Fly secret overrides `fly.toml [env]`, and
setting it restarts the API machines with the new value):

```bash
fly secrets set ASHBY_PHONE_PARSING_ENABLED=false --app project-hello-api
```

**Turn it back on** by removing the override, so `[env]` applies again:

```bash
fly secrets unset ASHBY_PHONE_PARSING_ENABLED --app project-hello-api
```

**Read it back** on `GET /api/integrations/ashby/mission-control/health`:
`runtime.phoneParsingEnabled`. That is the value the running process sees; the
file alone cannot tell you, because a secret may override it. The due-loop hold
is consulted once per due pass, so it follows the process's value on the next
pass.

### Cadence of the profile sweep

`profile_sweep` is registered with a 600 s interval, which bounds its first,
staggered tick and sets its health window. `lib/scheduler.ts` caps every loop's
poll delay at 60 s, so in practice the claim runs every 30-60 s. That is
harmless: due-ness lives in `claim_ashby_profile_due`, and a tick with nothing
due costs one RPC and no Ashby read.

What the claim bounds, per link, whatever happens to the job:

- a link becomes due once 15 minutes have passed since it was created (no
  resume), since its ingestion came to rest in `failed_review` on a document
  verdict (unreadable resume), or since its engagement was last updated at
  `pending_prereqs / phone_invalid` (Ashby fallback number);
- each claim stamps `profile_checked_at` and counts `profile_attempts`; the next
  claim waits 6 h, then 12 h, then 24 h; at most 4 claims per link;
- at most 25 links per tick, `FOR UPDATE SKIP LOCKED`, never-checked links first.

A link that has spent its 4 claims is never polled by the sweep again. A fresh
import, or a new `phone_invalid` or document-verdict `failed_review`, still
enqueues its own job.

### `profile_outcome`: what each code means

The last outcome of the profile step, on `ashby_application_links`. Codes only;
NULL means no outcome yet.

| Code | Meaning |
|---|---|
| `applied` | The Ashby number was applied and the prerequisites were evaluated. |
| `number_invalid` | No strict +91 mobile in the Ashby record (missing, malformed or foreign). |
| `number_placeholder` | The Ashby number matches a placeholder pattern (one repeated digit, `[6-9]` then nine zeros, or a run of consecutive digits). |
| `number_shared` | Another candidate, who is not the same Ashby person, already holds this number as valid. |
| `name_missing` | Phone parsing found no usable name, so no number was applied. |
| `resume_found` | A resume was found on recheck; the application stays on resume parsing. |
| `resume_shape_unknown` | Ashby's answer did not say clearly whether a resume exists; nothing was classified. A candidate whose resume fields are missing or `null` and who has no attached files counts as "no resume". This outcome means a resume field held something unreadable, files are attached outside the resume field (`fileHandles.nonempty`: HR should set the resume field in Ashby), or there was no candidate id. The API log line `ashby_resume_shape_unknown` names the shape without values. Recovery: the profile sweep re-checks a link with no resume handle after 6 h, then 12 h and 24 h (4 checks in all); fixing the record in Ashby is picked up at the next check. |
| `stage_moved` | The application is no longer at the mapped AI screening stage. |
| `application_inactive` | Ashby reports the application as not `Active`. |
| `mapping_inactive` | The job mapping is not an enabled `phone_primary` mapping. |
| `subject_request_hold` | A correction, restriction or erasure request holds every write for this candidate. |
| `engagement_active` | The engagement is already past `pending_prereqs` (scheduled, dialling, in a call or finished); nothing changed. |
| `not_applicable` | Nothing to do: the candidate already has a valid number, already had an Ashby number, or the resume path does not apply. |
| `ashby_unavailable` | Reading Ashby failed; the job retries and the sweep is the backstop. |
| `identity_unconfirmed` | The wrong person answered the unverified Ashby number twice; the number was cleared and the engagement cancelled. |
| `application_terminal` | The application was withdrawn, deleted or finished. |
| `candidate_missing` | No candidate row is bound to the link yet. |

### HR recovery for `identity_unconfirmed`

The first time a call to an unverified Ashby number reaches someone who is not
the candidate, the attempt is recorded on the link
(`identity_mismatch_attempt_id`) and the engagement is redialled no earlier
than the next IST day's calling window. The second confirmed mismatch, on a
later attempt of the same engagement, clears the number, cancels the engagement
with `identity_unconfirmed` and records the same link outcome. The Ashby number
is never applied to that candidate again (`ashby_phone_applied_at` is never
cleared), and the sweep no longer picks the link up.

To recover:

1. Confirm the right number with the candidate or the hiring team, outside the
   system.
2. An admin verifies it in the "Verify number" box of the candidate page's
   phone cycle card, which shows for an `identity_unconfirmed` cycle above the
   re-screen form (`POST /api/candidates/{id}/phone-number-verification`,
   `verify_candidate_phone`). Interviewers see a note that an admin must do it.
3. Request a rescreen from the same card (a cancelled cycle allows one).
   A verified number is never released by a later mismatch.

A rescreen without a verified number lands at `pending_prereqs / phone_invalid`
and is not dialled.

### Health queries (SELECT only)

Counts and codes only. None of these selects a name, email or number column.

```sql
-- Live links by intake type and last profile outcome.
select l.intake_type, l.profile_outcome, count(*) as links
  from screening_v2.ashby_application_links l
 where l.provider = 'ashby' and l.terminal_state is null
 group by l.intake_type, l.profile_outcome
 order by l.intake_type, l.profile_outcome;

-- Sweep budget: how many claims links have spent (4 = no longer polled).
select l.profile_attempts, count(*) as links, max(l.profile_checked_at) as last_checked
  from screening_v2.ashby_application_links l
 where l.provider = 'ashby' and l.profile_checked_at is not null
 group by l.profile_attempts
 order by l.profile_attempts;

-- Engagements by intake type, state and reason.
select l.intake_type, e.state, e.state_reason, count(*) as engagements
  from screening_v2.phone_engagements e
  join screening_v2.ashby_application_links l on l.id = e.application_link_id
 group by l.intake_type, e.state, e.state_reason
 order by l.intake_type, e.state, e.state_reason;

-- Engagements waiting for the retry after a first confirmed identity mismatch.
select count(*) as awaiting_mismatch_retry
  from screening_v2.phone_engagements e
  join screening_v2.ashby_application_links l on l.id = e.application_link_id
 where l.identity_mismatch_attempt_id is not null
   and e.terminal_at is null
   and e.state = 'eligible'
   and e.state_reason = 'abandoned_pre_disclosure';
```

A climbing `pending_prereqs / phone_invalid` count under `resume_parsing` means
the fallback is not reaching those links: check the switch read-back, the
`profile_sweep` heartbeat and the `profile_outcome` breakdown above.

### Rollback caveats

The switch is the rollback for behaviour. Rolling the application back to a
pre-0130 build on the 0130 database is safe for the schema (0130 is additive and
forward-only), but stamped `phone_parsing` links still pass the SQL gates, the
old due loop has no hold (the switch then has no effect), the old events route
has no mismatch release, and a re-imported late resume could be bound and parsed
over the Ashby data. If that rollback is needed, halt phone calls first
(`POST /api/phone/halt`).

---

## 11. Christy verdict tags (M027, migration 0134)

Every Ashby candidate carries at most one tag saying what the newest screening
concluded, so the team can filter on it in Ashby.

| Newest verdict | Tag |
|---|---|
| `advance` (shown as Select) | `Christy: Select` |
| `hold` (shown as Borderline) | `Christy: Borderline` |
| `reject` | `Christy: Reject` |
| none (`human_review`, stored as NULL), or no assessment at all | no tag, and any Christy tag already there comes off |

A provisional verdict (`scoring_status = 'incomplete_evidence'` with a verdict) IS
tagged, Reject included. R1 verdicts do not reach this pipeline: it follows the
phone-screen assessment only.

**Thin evidence still gets its lean (owner decision 2026-11-05, M028).** A result
graded `insufficient` that carries a raw verdict is tagged with that verdict, the
same as any other. The evidence grade does not change the tag; only a missing verdict
does. HIKU still shows the result as not enough interview evidence, with a re-screen
recommended. Since request 2A its scorecard is written to Ashby too, marked as a thin
call in its first Summary line (§14). So on a thin call the Ashby tag and the card's
Overall show Christy's lean, the card says it is a thin call, and the HIKU card says
to re-screen.
- The tag follows the stored verdict only, never the evidence reason. A call graded
  `no_candidate_speech` normally stores no verdict: the scorer marks every metric
  insufficient, giving `human_review`, stored as NULL. So it gets no tag. If such a
  call did store a verdict (a v1-scored row from before 0089, or a model that scored
  any metric), it is tagged with that verdict. The re-tag preview below counts such
  rows by `evidence_reason`.
- A call cut short after even a little speech can carry a lean, often Reject, and is
  tagged with it, as the owner chose ("whatever she is tagging").

Before M028, insufficient evidence suppressed the tag. "Re-tagging after M028" below
runs the lane once for results that the old rule left untagged.

**The tags are not created by the code.** The Ashby admin creates the three tags
with exactly those titles. The match trims spaces, then is exact and
case-sensitive, and only an active (non-archived) tag counts. The worker changes
those three titles on a candidate and no other tag. A `Christy: ...` tag a recruiter
adds by hand looks identical to the worker's own, so a later verdict removes it.

### Required API key permissions

Both must be on the key behind `ASHBY_API_KEY`:

- **Candidates: write**, for `candidate.addTag` and `candidate.removeTag`. A
  recent succeeded `scorecard_write` is good evidence of this one, because
  `applicationFeedback.submit` needs the same permission.
- **Hiring Process: read**, for `candidateTag.list`. Nothing else in the
  integration strictly needs it, so check it by hand in Ashby's API key settings.

### How it works

`recommendation_tag` is its own operation in `ashby_operations`, with **no
dependency on `scorecard_write`**. A dependency would park the tag for ever behind
a failed or stranded scorecard, and would block removing a stale tag when a newer
result has no verdict and so no scorecard. A tag failure can never resend or disturb
a scorecard. The worker's lane order (invite, scorecard, tag) still runs the
scorecard first in the normal case.

The completion observer enqueues one operation per assessment revision (key
`ashby:recommendation_tag:<link>:<assessment>`), on both the normal and the
insufficient-evidence path. A terminal link, or a mapping that is not `enabled`,
gets no operation.

**An operation is a trigger, not a decision.** When it runs, the lane:

1. resolves the Ashby candidate id (the link's, else `application.info`, which it
   then stores on the link);
2. asks the database for the candidate's verdict **now**
   (`screening_v2.ashby_candidate_tag_verdict`): the newest assessment on the
   operation's link and on every other non-terminal Ashby link of the same
   candidate, over each link's session and every phone re-screen cycle's session.
   The verdict is the raw `assessments.recommendation` column and the evidence
   grade; no result at all means no tag;
3. reads the candidate's tags with `candidate.info`;
4. writes the difference: add first, then remove, so a candidate is never without a
   tag it should have;
5. reads the tags once more, and completes only when exactly the right Christy tag
   is there. A leftover (another worker, or a recruiter, changed the tags meanwhile)
   is removed and the operation waits 5 minutes (`ashby_tag_contended`) to re-check.

A repeat finds the right tag already there and writes nothing.

The result is on the operation, in `external_anchor`: `christy_tag_select`,
`christy_tag_borderline`, `christy_tag_reject` or `christy_tag_none`. Mission
Control lists these operations as "Christy tag", with a Retry button for a failed
one.

### Failure codes

Almost every problem is a **wait**: the operation is rescheduled and the attempt is
refunded, so it cannot burn its attempts in seconds. Because of that refund a wait
ends by age: once the wait began more than **7 days** ago, the operation fails with
the code it was waiting on. The wait begins when the operation is created, and again
at every manual Retry (the claim reads the newest Retry from the audit trail), so a
Retry after the age limit gets a fresh week of waiting. Retry works for those
age-limited failures and for the ones below that fail outright; it is refused only
for an operation that used up all its attempts, which this lane almost never does,
because it waits instead of retrying hot. Fix the cause before pressing Retry: a run
that fails again spends one of the operation's five attempts.

Mission Control shows the cause beside the state, for example "Christy tag: Pending
(Ashby was unavailable)" while it waits and "Christy tag: Failed (Ashby was
unavailable)" once the wait ran out. Only a Failed row has a Retry button.

| Code | Means | Behaviour | What to do |
|---|---|---|---|
| `ashby_tag_permission_denied` | HTTP 401 or 403, or `missing_endpoint_permission` | Waits 1 hour, writes nothing | Add the permissions above to the key. |
| `ashby_tag_not_found` | No active tag has that exact title, even after a fresh read | Waits 1 hour, writes nothing, the old tag stays | Create or un-archive the tag, or fix its title. |
| `ashby_tag_ambiguous` | Two active tags have that title | Waits 1 hour, writes nothing | Archive the duplicate. |
| `ashby_tag_transient` | 429, 5xx, timeout, network, a tag list that could not be read to its end, or a run that reached its deadline (see below) | Waits 5 minutes | Nothing, unless it persists. |
| `ashby_tag_contended` | The tags changed while the operation was writing them | Waits 5 minutes, then re-checks | Nothing, unless it persists. |
| `ashby_tag_verdict_unreadable` | The link or the candidate's verdict could not be read from the database | Waits 5 minutes | Check the database is reachable. |
| `operation_error` | Anything else, including a `candidate.info` answer in an unexpected shape (shown as "Unexpected error") | Waits 5 minutes | Check the logs (metadata only). If it persists for one candidate, see "A stored candidate id after an Ashby merge" below. |
| `ashby_tag_write_rejected[:code]` | Ashby refused a tag write, a re-read shows it did not happen, and one more try with a freshly read tag id failed too | Fails, no retry | Look at the candidate in Ashby, then retry. |
| `candidate_id_missing` | The link has no candidate id and `application.info` gave none | Fails, no retry | Check the application still exists in Ashby. |

A refused write is looked at before it counts: a remove refused because the tag is
already gone is a remove done, and an add refused because the tag is already on is
an add done.

The lane remembers the tag catalogue for 5 minutes. If the admin renames or archives
a Christy tag inside that window, an add with the remembered id is checked against
the candidate's tags and retried once with a fresh id. One residual remains: a tag
renamed within those 5 minutes can be attached once under its NEW title (the add
succeeds; the lane then puts the right tag on too). That needs an admin rename
during a write, it is visible in Ashby, and the lane never removes the renamed tag
because it no longer has a Christy title.

A `running` operation has no reclaim: a worker crash between claim and completion
strands the row, for tags as for every other operation type. A slow Ashby does not
strand it. A wait is refused once the run's lease has run out (`ASHBY_LEASE_SECONDS`, 60 in
production), so each run stops 15 s before its lease ends (half the lease, for a
lease under 30 s): no Ashby call starts with less than 5 s left, and every call,
retries and `Retry-After` waits included, is cut off at that deadline. The run then
waits `ashby_tag_transient` while it still holds the lease. If a wait is refused
anyway, the run fails retryable instead, which puts the row straight back to
`pending` and spends one attempt (event `operation_defer_refused` in the logs).

### One candidate, several jobs

A tag is candidate-wide: the Ashby API has no job or application parameter, and a
pipeline filter shows every active candidate with the tag on their profile. So the
**newest verdict wins**, across jobs too. A candidate rejected for one job and
selected for another carries only the tag of whichever result came last (the newest
assessment), under both jobs.

Because every operation applies the candidate's newest verdict when it runs, **the
order operations run in does not matter**. An older job's operation that was
deferred, retried, or enqueued later by the backfill applies the same newest
verdict as the newer job's, and two workers at once settle on the same tag. A
result that never got an operation of its own (for example while the kill switch
was off) is still applied by the next operation that runs for that candidate. A
withdrawn or deleted application's results stop counting for the candidate's other
jobs.

**One gap: a cancel enqueues nothing.** Cancelling the application that carries the
newest result (Mission Control "Cancel screening") changes the candidate's verdict
to the newest result of their other jobs, but creates no tag operation. So Ashby
keeps the cancelled job's tag until the candidate's next event (a rescore, a
re-screen, the backfill). To apply it now, trigger the lane on one of the
candidate's other, active links, as described in "Making the lane re-check a
candidate" below.

#### Making the lane re-check a candidate

Every operation applies the candidate's newest verdict when it runs, so any new
tag operation on any active link of the candidate re-checks the tag. Run from
`app/` as in the backfill below. First try the normal enqueue, with the session of
that link's newest result:

```bash
npx --yes supabase@2.118.0 db query --linked "select screening_v2.enqueue_ashby_recommendation_tag('<link id>', '<session id>', '00000000-0000-4000-8000-000000000001');"
```

`inserted` means it is queued. It answers `duplicate` when that result already had
its operation (the usual case once it ran); then queue a one-off trigger with a key
of your own (any unused suffix; `duplicate` again means pick another):

```bash
npx --yes supabase@2.118.0 db query --linked "select screening_v2.enqueue_ashby_operation('<link id>', 'recommendation_tag', 'ashby:recommendation_tag:<link id>:manual-1', null, null, '00000000-0000-4000-8000-000000000001');"
```

It runs on the next poll and shows in Mission Control as "Christy tag".

#### Re-tagging after M028

The old rule left every thin result with a lean untagged, and two groups of them are
reached by nothing else:
- links whose tag operation already ran and completed as `christy_tag_none`;
- links whose only results are thin. They never got a scorecard (C3 holds it), so the
  backfill, which takes only links with a succeeded `scorecard_write`, skips them
  without counting them anywhere. Their screenings ran before 0134 went live, so they
  have no tag operation either.

So this step selects by the result itself, not by tag history. It takes every
non-terminal Ashby link on an `enabled` mapping (the same gate as the live lane and
the backfill) that has an assessment graded `insufficient` with a raw verdict on its
own session or one of its phone cycles' sessions.

Run it **only after the M028 deploy is live**. Before that, the old code would apply
"no tag" again and use up the key. Save each statement to a file and run it from
`app/` as in the backfill below, with
`npx --yes supabase@2.118.0 db query --linked -f <file>`.

1. **Preview.** Writes nothing. Each row is a lean, a grade and an evidence reason,
   from the candidate's newest result across all their jobs, the one the lane will
   apply. `insufficient` rows with a lean are the new tags. A `decision` row means a
   later full screening already decided that candidate and tagged them, so the run
   changes nothing for it. A `no_candidate_speech` row with a lean is a call where
   the candidate never spoke that will be tagged with that lean. Check whether that
   is wanted before step 2.

   ```sql
   select t.v->>'recommendation' as lean, t.v->>'evidence_grade' as grade, a.evidence_reason as reason, count(*) as links
     from (select screening_v2.ashby_candidate_tag_verdict(l.id, l.external_candidate_id) as v
             from screening_v2.ashby_application_links l
             join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id and m.status = 'enabled'
            where l.provider = 'ashby' and l.terminal_state is null
              and exists (select 1 from screening_v2.assessments a
                           where a.evidence_grade = 'insufficient' and a.recommendation is not null
                             and (a.session_id = l.session_id
                                  or a.session_id in (select e.session_id from screening_v2.phone_engagements e
                                                       where e.application_link_id = l.id and e.session_id is not null)))) t
     left join screening_v2.assessments a on a.id = (t.v->>'assessment_id')::uuid
    group by 1, 2, 3 order by 1, 2, 3;
   ```

2. **Run the lane once** for those links, with one trigger each. Re-running is safe:
   a link already triggered answers `duplicate`. If step 2 ran before the deploy was
   live, change the key suffix (for example `m028-retag-2`) and run it again.

   ```sql
   select r->>'status' as status, count(*)
     from (select screening_v2.enqueue_ashby_operation(l.id, 'recommendation_tag',
                    'ashby:recommendation_tag:' || l.id || ':m028-retag', null, null,
                    '00000000-0000-4000-8000-000000000001') as r
             from screening_v2.ashby_application_links l
             join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id and m.status = 'enabled'
            where l.provider = 'ashby' and l.terminal_state is null
              and exists (select 1 from screening_v2.assessments a
                           where a.evidence_grade = 'insufficient' and a.recommendation is not null
                             and (a.session_id = l.session_id
                                  or a.session_id in (select e.session_id from screening_v2.phone_engagements e
                                                       where e.application_link_id = l.id and e.session_id is not null)))) t
    group by 1;
   ```

   It should answer only `inserted`, as many as the preview's total. Check the result
   with the count in the backfill's step 3.

#### A stored candidate id after an Ashby merge

The lane uses the Ashby candidate id stored on the link and asks
`application.info` only when none is stored. If Ashby merges two candidate records,
a link can keep the id of the record that was merged away. Its tag operation then
either keeps waiting as `operation_error` (Ashby refuses the old id) or tags a
record recruiters no longer see, and that link is no longer counted with the
candidate's other jobs. Nothing re-checks the stored id by itself.

Remedy, for each of the candidate's links that still holds the old id: clear it,
so the next run reads `application.info` again and stores the current id.

```bash
npx --yes supabase@2.118.0 db query --linked "update screening_v2.ashby_application_links set external_candidate_id = null, updated_at = now() where provider = 'ashby' and id = '<link id>';"
```

A tag operation still waiting on that link picks this up on its next run (within 5
minutes). A failed one: press Retry. If its last one succeeded, trigger the lane as
in "Making the lane re-check a candidate" above. Until a run stores the id again,
the phone lane's duplicate-application check cannot match that link by its Ashby
candidate id (it still matches by phone number and email).

### The tag and the Ashby 1-4 rating (M029)

Cut-over: **2026-11-09** (the API deploy date). Cards written before it keep the old 25-point-band value; the owner confirmed on 2026-11-09 that the form's Overall Recommendation has the four options "1" to "4".

From the cut-over, the scorecard's Overall Recommendation follows the verdict of the
assessment the card was built from. The verdict decides first; the score only splits
Borderline, at 50 (owner decision 2026-11-09):

| Christy tag (verdict) | Score | Overall Recommendation |
| --- | --- | --- |
| Reject | any | 1 |
| Borderline | below 50 (normally 45-49) | 2 |
| Borderline | 50 and above (normally 50-64) | 3 |
| Select | any | 4 |

The number and the tag can still differ later, and that is not a fault. The card is
written once per application link and never changes. The tag follows the candidate's
newest verdict on any of their applications. So after a rescore, or a newer result on
another application of the same candidate, the tag moves and the card keeps its
number.

Cards written before the cut-over used 25-point score bands (below 25 is 1, 25-49
is 2, 50-74 is 3, 75 and above is 4) and keep that number: HIKU cannot change or
delete Ashby feedback. On an older card a 3 can be a Borderline (50-64) or a Select
(65-74), and a 2 a Reject (25-44) or a Borderline (45-49), so read a card's number
against its date. A card that was still queued, or failed and was retried, at the
cut-over gets the new number, because the worker rebuilds the card when it runs.

When no card is written:

- **No verdict or no score.** HIKU sends no card rather than make one up. For a
  legacy v1 row this is `scorecard_invalid_recommendation` or
  `scorecard_invalid_overall`. At queueing the refusal leaves no operation and no
  log line (the completion observer ignores the enqueue result); in the worker it
  is a permanent failure in Mission Control. A v2 result with no verdict was
  already never written.
- **`overall_options_mismatch`** (v2 writes). The live form's Overall
  Recommendation does not offer exactly the option values 1-4. The worker decides
  this on an uncached read of the form, never on the 5-minute cache. In Mission
  Control the mapping's scorecard binding preview then says "Not ready", and its
  Overall recommendation row does not say "present". The page does not show the
  options themselves. They are in the preview's API response: with the preview
  open, read `preview.overallOptions` in the browser's developer tools (Network
  tab, the `GET /api/integrations/ashby/mission-control/mappings/<id>/scorecard-binding`
  response). It lists each option's value and label as Ashby's API serves them.
  Fix the form in Ashby, check that the preview's Overall recommendation row says
  "present" again, then Retry the operation. There is no need to wait for the cache: the worker re-reads the form
  before it refuses. The check reads values only; whether 4 is the top answer is
  read from the labels by a person.

#### Deploy check for the 1-4 options (D8 and D10)

The guard and the only HIKU-side view of the options (`preview.overallOptions`)
ship in the same deploy, and HIKU has never seen what Ashby's API returns for this
field. Reading the labels in the Ashby UI confirms the labels. It does not confirm
that the API lists the values "1" to "4" with no extra option. If it does not, every
v2 card fails with `overall_options_mismatch` from the deploy on. So:

1. **Before merge (D8).** The Ashby admin confirms in Ashby that the Overall
   Recommendation offers 1 to 4, with 4 the top answer. Necessary, not enough.
2. **Right after the API deploy, before anything else.** An admin opens the
   scorecard binding preview of every enabled mapping. On each, the Overall
   recommendation row must say "present", and `preview.overallOptions` in the
   response (see above) must list exactly the
   values "1", "2", "3" and "4", with labels that run from the lowest answer (1) to
   the top answer (4). Record what the labels say. Labels only, no candidate data.
3. **If any of that fails** (the overall row is not "present", `overallOptions` is
   empty or has another value, or the labels run the other way), redeploy the
   previous API image at once. Every v2 card claimed in between has failed with
   `overall_options_mismatch`. After the rollback, Retry each one from Mission
   Control so the previous code writes it. Each Retry uses an attempt.

### Backfill (only after owner testing and go-ahead)

Nothing enqueues past candidates automatically. Migration 0134 ships
`screening_v2.backfill_ashby_recommendation_tags`, which takes every Ashby link with
a succeeded `scorecard_write`, non-terminal, on an `enabled` mapping, and enqueues
one tag operation for it. The session is that link's newest succeeded scorecard's.
A link that already has any tag operation is skipped: the live lane owns it. Order
does not matter, because each operation applies the candidate's newest verdict when
it runs (see "One candidate, several jobs"). It answers counts only.

Run these from `app/` (the folder `scripts/verify-prod-function-drift.sh` runs
from), in an operator shell that has run `supabase link`. The CLI is pinned to the
drift script's version.

1. **Dry run.** Writes nothing.

   ```bash
   npx --yes supabase@2.118.0 db query --linked "select screening_v2.backfill_ashby_recommendation_tags(true);"
   ```

   The dry run applies the same checks as the real run, so its numbers are what the
   real run will do:

   | Field | Means |
   |---|---|
   | `total_eligible` | Links that would get an operation. |
   | `verdicts` | Those links by the verdict the lane will apply: the candidate's newest, across all its jobs, in raw values (`advance`, `hold`, `reject`, `none`). |
   | `evidence_insufficient` | Eligible links whose newest result is graded insufficient. Informational since M028: each still gets the tag its raw verdict maps to in `verdicts` (no tag only when that is `none`). Before M028 these got no tag. Links whose only results are thin are not eligible at all (no scorecard), so they are not counted here or in any `skipped_*` field; "Re-tagging after M028" covers them. |
   | `skipped_terminal` | Withdrawn, deleted or manually cancelled applications. |
   | `skipped_mapping_inactive` | The job's mapping is not `enabled`. |
   | `skipped_has_tag_op` | The link already has a tag operation; the live lane owns it. |
   | `skipped_no_session` | Neither the scorecard nor the link names a session. |
   | `skipped_session_not_owned` | The scorecard's session is no longer the link's or one of its phone cycles'. |
   | `skipped_no_assessment` | The scorecard's session has no assessment. |

   One small gap: for a link with no stored Ashby candidate id, the dry run counts
   the verdict from that link alone (and from links of the same internal candidate),
   while the real run first reads the id from Ashby, so another job of the same
   person can still change which tag it applies.

2. **Run it**, only once the owner has seen those numbers and said go.

   ```bash
   npx --yes supabase@2.118.0 db query --linked "select screening_v2.backfill_ashby_recommendation_tags(false);"
   ```

   It answers the same counts plus `enqueue`, which should be `inserted` equal to
   `total_eligible` and nothing else. Re-running is safe: every link it enqueued now
   has a tag operation and is skipped. The lane drains one operation per poll tick
   (about 12 a minute at the default 5 s), so a large backfill takes a while and
   shares the tenant's rate limit.

   Performance: the verdict read scans `ashby_application_links` and `assessments`
   in full (the sibling match cannot use one index, `external_candidate_id` has
   none, and the `assessments` session indexes are partial since 0088). Every tag
   run does one such read, and the backfill one per eligible link, so the backfill
   grows with the square of the number of links. That is fine at today's size. If
   the tables grow, a later forward migration can add a partial index on
   `ashby_application_links (external_candidate_id) where external_candidate_id is
   not null` and a plain index on `assessments (session_id, created_at desc)`.

3. **Check it** in Mission Control, or by count:

   ```bash
   npx --yes supabase@2.118.0 db query --linked "select state, external_anchor, error_code, count(*) from screening_v2.ashby_operations where operation_type = 'recommendation_tag' group by 1, 2, 3 order by 1, 2, 3;"
   ```

### Deploying migration 0134

0134 waits at most 10 s for its lock on `ashby_operations` (`lock_timeout`), which
the worker and every webhook use all the time. If it times out, the migrate job
fails and the app deploys after it are skipped: the old API keeps working on the
old database, but the merge is not live. Nothing re-runs it by itself. Once
whatever held the lock is gone, re-run the Deploy (Fly) workflow, or dispatch it
with `service=api` (a manual dispatch applies pending migrations first).

### Kill switch and rollback

`ASHBY_RECOMMENDATION_TAGS_ENABLED` (only the exact value `true` is on; `"true"` in
`fly.toml [env]`). No deploy needed, because a Fly secret overrides `[env]`:

```bash
fly secrets set ASHBY_RECOMMENDATION_TAGS_ENABLED=false -a project-hello-api
```

Off: no new operation is enqueued and the lane does not run. Pending operations wait,
and turning it back on (`fly secrets unset ASHBY_RECOMMENDATION_TAGS_ENABLED -a
project-hello-api`) resumes them. Scorecards and invites are unaffected.

Turning it back on does **not** create operations for results that landed while it
was off. Such a result is still applied by the next operation that runs for that
candidate (a pending one, a later screening, or the backfill), because every
operation applies the candidate's newest verdict. The backfill only reaches a link
that has no tag operation yet, so a candidate whose every link already had a
finished tag operation before the switch went off keeps its old tag until its next
result. For one such link, enqueue it by hand with the session of its newest result:
`select screening_v2.enqueue_ashby_recommendation_tag('<link id>', '<session id>',
'00000000-0000-4000-8000-000000000001');`. If that answers `duplicate`, use the
one-off trigger in "Making the lane re-check a candidate".

Tags already on candidates stay when the switch goes off. There is no bulk removal
tool: remove them in Ashby by archiving the three tags, or by hand.

Rolling the application back to a build without this lane is safe on the 0134
database. 0134 is additive and forward-only, and the new type and functions simply go
unused. Tag operations stay `pending`, and they count in `backlog.operationsPending`
on the health route until the lane runs again.

## 12. Public booking imports (M035 S12, migration 0144, dark)

When the public R1 booking page (M035 S06, behind `R1_MEET_PUBLIC_BOOKING_ENABLED`)
finds no local candidate for a typed email, it may import the person's one Active
Ashby application on the spot. That link gets intake `r1_public_booking` and a new
candidate row. The owner's rule is that such a candidate "must not get a Christy
call", so the import is out of the Christy pipeline for good: no resume ingestion,
no profile step, no phone engagement, and the intake never changes (0144 §2 refuses
any change). Nothing here runs while the flag is off.

**What HR sees.**

- The candidate is in the role's candidate list as `queued`, with no phone
  screening and no intake label. They are not counted anywhere in the Christy phone
  funnel: not as "Entered parser" or "Parsed OK" (0144 §8b), not as "Awaiting first
  dial" or any later stage (0144 §8). They are not in the business-impact figures
  either (0144 §5).
- If HR moves the application into the AI-screening stage in Ashby, Christy does not
  start. Each stage webhook or reconciliation that reaches it writes one warning,
  `ashby_import_skipped` / `r1_public_booking`, and nothing else.
- Requesting a phone screening ("Confirm call") or booking one ("Book a slot") on the
  candidate page answers `409 not_phone_screened`. Nobody is called, and retrying
  gives the same answer.

**What HR does.** Nothing is broken, so do not retry. The candidate's screening is
the R1 interview they book on the public page. Move the Ashby application on by hand
from the R1 result. There is no tool to send an import back to Christy, by design. If an
import was a mistake (for example someone typed another applicant's email), screen
that person by hand and tell engineering. Do not edit `intake_type` in SQL: the
trigger refuses it.

## 13. AI Screening (Lexy) job mappings (migration 0152)

Naming since 2026-12-13 (owner): Christy is the TA screening bot and Lexy is the AI screening bot. The toggle used to read **AI Screening | AI Interview**; the first now means Christy and is labelled TA Screening, the second is Lexy and is labelled AI Screening. The database value `mapping_kind = r1_interview` and the API field names are unchanged.

Ashby Live Jobs has a toggle at the top right: **TA Screening · Christy | AI Screening · Lexy**.

- **TA Screening (Christy)** is the page as it always was: a mapping names a role (agent) and the
  screening stages, starts paused, and once resumed drives the screening flow (import, resume
  parsing, Christy calls, write-back).
- **AI Screening (Lexy)** lists jobs whose candidates may book the R1 interview with Lexy on the public
  page, with no agent. "Add mapping" there offers only jobs Ashby lists as **Open** (the server
  checks again) and makes the job live at once. Rows have Pause, Resume and More > Delete (only
  when paused, as on the screening list).

What an AI Screening (Lexy) mapping is in the database: `ashby_job_mappings.mapping_kind =
'r1_interview'`, no role, no stages, no feedback form. One live mapping per job across both
lists: a job live in one list shows as "Already in TA Screening" / "Already in AI Screening" in
the other's picker. To move a job from one list to the other, pause and delete it, then add it
in the other list (the kind never changes; a trigger refuses it).

It never starts screening, and this is enforced, not assumed:

- the screening resolvers treat it as no mapping (`resolveMappingByJobId`, the signal worker's
  resolver, reconciliation's enabled-mapping loader, backlog preview, the stage catalogue);
- the database lifts the screening decisions with an explicit `mapping_kind = 'screening'`
  (profile claim, backlog snapshot functions, Ashby operation claim, Christy tag, invite reopen);
- BEFORE INSERT guards on `phone_engagements`, `ashby_resume_ingestions` and `ashby_operations`
  refuse any row of a link on an AI Screening (Lexy) mapping (`r1_interview: an AI interview mapping
  never gets screening work`). Seeing that message in a log means something tried to screen an
  AI Screening (Lexy) job and was stopped; tell engineering.

Candidates book R1 on a job that is live in **either** list (the public booking page accepts any
live enabled mapping of the application's job). Pausing or deleting an AI Screening (Lexy) job stops new
bookings for it; bookings already made stay.

## 14. Thin-call scorecards (request 2A, migration 0204)

**What changed.** A thin call is a phone screening whose interview evidence was
graded `insufficient`: the call was cut off on our side, the candidate answered
nothing, or fewer than three in four planned questions were answered. Until request
2A its scorecard was held from Ashby. Now, when it carries a verdict, its card is
written like any other, and the card's Summary starts with a thin line built only
from the stored counts:

- `Thin call: answered 2 of 10 planned questions. Treat the rating as a lean, not a decision.`
- `Thin call (cut off on our side): answered 1 of 5 planned questions. ...` (our side ended the call)
- `Thin call: the share of planned questions answered could not be measured. ...`
- `Thin call: too little of the planned interview took place to decide. ...` (no plan or no counts)

The Overall value follows the verdict as on every card (§11, M029). Calls that
answered 0 questions but carry a verdict are written too ("answered 0 of N"), as the
owner chose. A thin call with no verdict gets no card (no Overall value can exist),
and Mission Control shows it as **Thin call, no scorecard**.

**Nobody is moved.** The card and the Christy tag are written; the application stays
where it is until TA moves it in Ashby, exactly as for every other scored candidate
(§7: HIKU has never moved a scored candidate). Thin calls still never reject or
advance a candidate in HIKU, and HIKU still recommends a re-screen.

**One card per application.** A thin card is the link's one card, as any card is. A
re-screen gets its own card only while `ASHBY_RESCREEN_SCORECARD_ENABLED` stays
`"true"` (it is, in `fly.toml [env]`). With that switch off, a thin cycle-1 card
would block a later re-screen card on the same application for good.

**A guard.** A thin card built without its thin line is refused with
`thin_mark_missing` at enqueue and in the worker, and is never sent (a card cannot be
retracted). Seeing that code means a bug: tell engineering.

### The switch: `ASHBY_THIN_SCORECARDS_ENABLED`

Only the exact value `true` is on; `"true"` in `fly.toml [env]`. Kill switch, no
deploy needed (a Fly secret overrides `[env]`):

```bash
fly secrets set ASHBY_THIN_SCORECARDS_ENABLED=false -a project-hello-api
```

Back on: `fly secrets unset ASHBY_THIN_SCORECARDS_ENABLED -a project-hello-api`.
Check the machines after either (a secrets update has before left one machine
started and failed the next deploy's last check).

Off: new thin calls are held again (parked `evidence_insufficient_review`, tag only),
and pending thin operations fail `evidence_insufficient` when the worker reaches
them. **Cards already written stay in Ashby.** An operation failed that way is never
listed by the backfill again (any `scorecard_write` row excludes its link): once the
switch is back on, recover it with **Retry** on that operation in Mission Control,
one at a time.

### Backfill of the thin calls that never got a card

`POST /api/integrations/ashby/mission-control/scorecards/thin-backfill` (admin). The
body is exactly `{ "dryRun": <boolean>, "scope": "enabled" | "all", "limit": <1..200> }`
(`limit` optional). Migration 0204 lists the links whose newest assessment is a thin
call with a verdict and that never had a card, leaving out terminal, erased,
public-booking, appeal-blocked and restricted candidates and archived, non-screening
or unverified-form mappings. `scope: "all"` also lists paused mappings; the owner's
"the previously missed ones" means `all`. Rows come paused first, then oldest
first, and `limit` takes the first ones. Each row runs, one at a time, through the
live path's scorecard seam under the admin's id. The answer is counts only:
`listed` and `processed` (rows, by mapping status, by verdict, `inAiStage`,
`answeredNone`) and `results` (rows by status). A dry run answers `would_enqueue`
per row and writes nothing. Errors: `409 thin_scorecards_off` (switch off, nothing
listed), `409 too_many` (more than 200 rows), `500 mission_control_read_error`
(the list could not be read, also before 0204 is applied).

Order (do not skip a step; the cards cannot be retracted):

1. Deploy: the PR merges, 0204 applies 15-60 min after main's Quality run, then the
   API deploys. Until 0204 is applied the route answers `500`.
2. Right before the dry run, count the same population without the function
   (read-only, counts only) and note the rows by mapping status and verdict. Thin
   calls keep arriving (2-5 a day) until the live path is deployed, and after it
   new ones get a card on their own, so the number is not fixed.

   ```sql
   with sess as (
     select l.id as link_id, l.session_id from screening_v2.ashby_application_links l
      where l.provider = 'ashby' and l.session_id is not null
     union
     select e.application_link_id, e.session_id from screening_v2.phone_engagements e
      where e.application_link_id is not null and e.session_id is not null
   ), newest as (
     select distinct on (s.link_id) s.link_id, a.evidence_grade, a.recommendation
       from sess s join screening_v2.assessments a on a.session_id = s.session_id
      order by s.link_id, a.created_at desc, a.id desc
   )
   select m.status as mapping_status, n.recommendation, count(*)
     from newest n
     join screening_v2.ashby_application_links l on l.id = n.link_id
     join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
    where n.evidence_grade = 'insufficient' and n.recommendation is not null
      and l.terminal_state is null and m.archived_at is null
      and not exists (select 1 from screening_v2.ashby_operations o
                       where o.application_link_id = l.id and o.operation_type = 'scorecard_write')
    group by 1, 2 order by 1, 2;
   ```
3. Dry run: `{ "dryRun": true, "scope": "all" }`. `listed` must match step 2 by
   mapping status and verdict, and every row must be `would_enqueue`. Anything else:
   stop and look.
4. Warn the owner: the cards land on 1-2 month old applications, many on paused jobs,
   and Ashby may notify hiring teams.
5. Canary of one: `{ "dryRun": false, "scope": "all", "limit": 1 }`. Expect
   `results: { "inserted": 1 }`. Its row is the oldest paused one. Watch the
   operation reach `succeeded` (Mission Control, or the worker event
   `scorecard_autobind matched_x_unmatched_y` with x at least 1). Then, in the
   owner's signed-in browser, open that application's card in Ashby and check: the
   thin line comes first in the Summary, the Overall value matches the verdict, and
   the metric fields are filled. If the operation failed (for example Ashby refused
   feedback on an archived application), note the code and stop.
6. The rest: `{ "dryRun": false, "scope": "all" }`. Expect `inserted` for every
   listed row. Watch the operations reach `succeeded` or `failed` with a code.
7. Rerun step 2: it now lists 0 rows (every link has a `scorecard_write`). A repeat
   of step 6 lists nothing and enqueues nothing.

Rollback: the kill switch above. 0204 is forward-only and harmless (one read-only,
service-role-only function).
