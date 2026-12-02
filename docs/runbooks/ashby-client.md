# Runbook — Typed Ashby client foundation

Scope: the injectable Ashby API client under `app/api/src/integrations/ashby/`.
This is **foundation only** (Ashby Phase 1). It is **not** wired to any route,
queue, worker, webhook, or Mission Control, configures **no** credentials, and
makes **no** claim of tenant validation or live Ashby connectivity.

## What it provides

- **Fixed, allowlisted origin.** Production requests always go to
  `https://api.ashbyhq.com`; request paths come from a fixed operation registry
  (`ASHBY_OPERATIONS`). There is no caller-controlled arbitrary URL. A
  non-allowlisted `baseUrl` is rejected at construction unless a test
  `transport` is injected (the injected transport replaces the network entirely
  and is non-production by design).
- **HTTP Basic auth**: the API key is the username with an empty password. The
  key is encoded once into an `Authorization` header and is never stored as a
  field, logged, returned in errors, serialized, or placed in the URL/query.
- **Envelope parsing**: every response is parsed. `HTTP 200 + success:false` is
  a typed `logical_failure`, never treated as success. HTTP errors, malformed
  JSON/envelopes, timeouts, network errors, throttling, and retry exhaustion map
  to stable sanitized categories (`AshbyErrorCategory`).
- **Bounded retry**: bounded timeout, bounded attempts, exponential backoff with
  full jitter, and a bounded `Retry-After` (delta-seconds only; HTTP-dates are
  ignored and fall back to backoff). Only safe/transient classes retry (429,
  5xx, network, timeout). **Mutations fail closed** under ambiguous failures
  (timeout/network after send) unless the caller passes `{ idempotent: true }`,
  which asserts a read-before-write/idempotency strategy supplied by later code.
- **Pagination**: `listAllApplications` iterates cursors with page and item caps
  and repeated-cursor loop detection, all failing closed. The opaque sync token
  from the final page is surfaced to the caller and never logged.
- **Metadata-only logging**: `AshbyLogRecord` carries only operation name,
  attempt, outcome, sanitized category, HTTP status, and a duration. The default
  logger is a silent no-op; `createMetadataLogger()` bridges onto the repo's
  allowlist logger. No bodies, ids, tokens, file URLs, feedback content, or
  credentials can reach a log line.

## Endpoints (for tenant probing only)

`application.info`, `application.list`, `application.listHistory`,
`candidate.info`, `file.info`, `jobInterviewPlan.info`,
`feedbackFormDefinition.info`, `job.list`, `applicationFeedback.list`,
`applicationFeedbackRequest.create`, `applicationFeedback.submit`,
`application.changeStage`, `candidateTag.list`, `candidate.addTag`,
`candidate.removeTag`, `interviewStage.list`, `interviewStage.info`, and
`candidate.search`.

`candidate.search` (read; needs `candidatesRead`, M035) looks a person up by
EMAIL only. `candidateSearch(email, options?)` sends a body of exactly
`{email, limit: 100}` (`ASHBY_CANDIDATE_SEARCH_LIMIT`, Ashby's maximum; it was
20 until migration 0153, when one person with more than 20 records on one email
could not book): the endpoint is
`additionalProperties: false`, takes only email, name and limit, and has no
phone search and no cursor, so there is no `extra` passthrough and a name is
never sent. The address is validated first (3..254 characters, exactly one
`@` with text either side, no whitespace, control or format character) and a
bad one throws `invalid_request` / `invalid_email` before any call, with no
part of the value in the error. Ashby may match partially, and whether it
ignores case is UNVERIFIED (live spike), so exact-match filtering is the
caller's: the M035 public booking matcher keeps only results whose own address
equals the normalised one it typed, and treats `moreDataAvailable: true` (or
more than 100 results) as a page it cannot trust: 503 `search_limit`.

`interviewStage.list` and `interviewStage.info` (reads; need `interviewsRead`,
M031) return interview-plan STRUCTURE: one plan's stages in order, or one stage,
with type and plan position. Each body is exactly the one validated id
(`{interviewPlanId}` or `{interviewStageId}`); no paging or filter is sent.
`applicationList` takes the documented `status` filter, checked against the
closed set Active, Hired, Archived, Lead before anything is sent; `extra`
cannot override it. `applicationList`, `jobInterviewPlanInfo` and the two
interview-stage helpers take an internal `deadlineAt` that is never sent.

`failFastPastDeadline` (M031, internal, never sent, opt-in) goes with
`deadlineAt` on `applicationInfo`, `candidateInfo`, `applicationList`,
`applicationListHistory`, `jobInterviewPlanInfo`, the two interview-stage
helpers and the two tag writes. Without it, a retry wait (a 429's
`Retry-After`, a 5xx or network backoff) is clamped to the deadline and the
next attempt then fails as `timeout` / `deadline_exceeded`, so the caller sleeps
its whole budget and loses the 429. With it, a wait that would reach the
deadline is not slept: the call fails at once as `retry_exhausted`, with the
transient class (`rate_limited`, `http_server_error`, `timeout`, `network`) as
its `code` and the last HTTP status. The access check sets it on every call;
other callers keep the old behaviour.

The admin access check (`GET …/mission-control/access-check`,
`integrations/ashby/access-check.ts`) uses these reads, plus
`application.info`, `application.listHistory` and `jobInterviewPlan.info`, to
report whether the key holds Candidates read, Jobs read and Interviews read. A
call reads as a missing permission only when Ashby names the error
`missing_endpoint_permission`, on HTTP 403 or on HTTP 200 with `success: false`.
Ashby also answers HTTP 403 when the key is wrong or deactivated
(developers.ashbyhq.com/docs/authentication), so a 403 without that code reads
as `error: forbidden`. `forbidden` on every permission means the key was
rejected: replace the `ASHBY_API_KEY` secret rather than ask the Ashby admin to
tick modules. A 401 means Ashby saw no key at all (`error: unauthorized`); HELLO
never sends a request without one. A 429 or 5xx whose `Retry-After` or backoff
would outlast the check's ~25 s budget is not waited on: it reads at once as
`error: rate_limited` or `error: server_error` (never as a missing permission or
`not_tried`), and the remaining reads still run; a short wait that fits is
slept and the call retried. `rate_limited` means try the check again later. It
returns states, coarse codes, counts and stage types, never an id or a name.
Last, once, and only when an enabled mapping exists, it also probes
`candidate.search` (M035) on `access-check@example.invalid`, a reserved
address (RFC 2606) that can match no one; its results are never read. The
answer is reported as `operations.candidateSearch` and joins Candidates read
(a `missing_endpoint_permission` there makes Candidates read missing, as on
any other Candidates-read call). Whether the production key passes this probe
is UNVERIFIED until the live spike.

The stage-catalogue refresh (`POST …/mission-control/stage-catalog/refresh`,
`integrations/ashby/stage-catalog.ts`, M031) makes one read,
`jobInterviewPlan.info` with `failFastPastDeadline`, for each enabled mapping's
job: at most five distinct jobs under one ~20 s deadline. It stores each stage's
id, title, type, plan order and group id in `screening_v2.ashby_stage_catalog`
(0138) through `refresh_ashby_stage_catalog`, which never deletes, never
touches a label an admin set, and recomputes every other label from the plan
as it stands (a renamed or retyped stage, or a Christy stage no mapping not
archived names any more, takes its new default or none: `redefaulted`). A
stage a plan read no longer lists is kept, label and all, and marked
`not_in_plan_since` (`leftPlan`); the list shows it last as no longer in the
Ashby plan. A plan whose read failed is not judged. The refresh and the label
change (`set_ashby_stage_milestone`) each write their audit row in the same
transaction as the change, under the admin's id. A job Ashby refuses is
counted under
`failures` by the access check's codes (`missing_permission` means the key lacks
Jobs read). The list (`GET …/stage-catalog`) and the label change
(`PATCH …/stage-catalog/:stageId`) make no Ashby call.

The progress worker (`integrations/ashby/progress-worker.ts`, loop `ashby-progress`, M031 S3,
off unless `ASHBY_PROGRESS_ENABLED=true`) makes three reads at about 2 calls a second, each with
`failFastPastDeadline` and its own `deadlineAt`: 20 s for the call (5 s for a stage lookup), cut to
what is left of the pass: `application.info`, `application.listHistory` (every page) and, for a
stage known only from history, `interviewStage.info`. A call that has not answered in its own
budget is that application's `timeout`, backed off; only one the pass deadline cut short is handed
back. A 429 the client cannot wait out inside the call's budget ends the pass and hands the rest of
the batch back. It classifies a missing permission exactly as the access check does. See
`docs/runbooks/ashby-progress-worker.md`.

`candidateTag.list` (read; needs `hiringProcessMetadataRead`), `candidate.addTag`
and `candidate.removeTag` (mutations; need `candidatesWrite`) serve the Christy
verdict tag lane (`recommendation-tags.ts`, runbook
`ashby-runtime-activation.md` §11) and the R1 Meet 'Lexy R1: Booked' tag lane
(`lib/r1/meet/ashby-booked-tag.ts`, M035 S11). `candidateTagList` sends
`includeArchived: false` explicitly and bounds `limit` to 1..100, the endpoint's
maximum. The two write helpers send a body of exactly `{candidateId, tagId}`, with
no `extra`, because the endpoints set additionalProperties false. They pass
`{ idempotent: true }`, which is safe only because both callers read
`candidate.info` before they write; the Christy lane only ever writes its three
tags and the booked lane only `Lexy R1: Booked`. None of the three is a probe read. These three,
`candidateInfo` and `applicationInfo` also take an internal `deadlineAt` (never
sent to Ashby): the lane passes its run's deadline, so a call's timeout, retries and
`Retry-After` waits all end before the operation's lease does.

`job.list` (read; needs the `jobsRead` permission) is the job directory behind
the Mission Control "Add mapping" picker (`GET …/mission-control/jobs`). The
`jobList` helper sends no status filter — whether the endpoint honours one is
unverified — so the probe pages the whole directory (bounded at 20 pages /
2000 jobs) and copies only each job's id, title, status and `openedAt`.
Confidential jobs are withheld, and `hiringTeam` (people's emails),
`customFields` and every other job field are never read.

`feedbackFormDefinition.info` (read; needs the `hiringProcessMetadataRead`
scope) returns one form's STRUCTURE — sections, fields, types, paths, and
Score scales — and is what the v2 scorecard auto-binder and the Mission
Control binding preview read (`docs/runbooks/ashby-scorecard-fields.md`). It
returns no submitted feedback.

`candidate.info` takes the candidate identifier as `id` on the wire (with an
optional `externalMappingId`); the helper argument is still named `candidateId`
for clarity and is mapped to `id` before the request is built. Sending
`candidateId` instead returns HTTP 200 with `success:false` and
`errorInfo.code=invalid_input`.

Only officially verified generic envelope/pagination primitives are locked.
Tenant-uncertain payload details (feedback form field paths, score scales, exact
per-endpoint request field names, `file.info` URL host/TTL) are **not** locked:
they ride in typed `extra` / `OpaqueRecord` extension points and must be pinned
from a tenant probe before any saga is coded around them. `file.info` returns
metadata/URL only — this client never fetches the presigned URL, so SSRF
boundaries are untouched here.

## Usage sketch (not yet wired)

```ts
import { createAshbyClient, createMetadataLogger } from '../integrations/ashby/index.js';

// apiKey is supplied by a later secret-loading step — NOT read from env here.
const client = createAshbyClient({ apiKey, logger: createMetadataLogger() });
const app = await client.applicationInfo(applicationId); // throws AshbyError on failure
```

## Error categories

`invalid_request`, `logical_failure`, `http_client_error`, `rate_limited`,
`http_server_error`, `malformed_response`, `timeout`, `network`, `output_limit`,
`retry_exhausted`. Errors expose only `category`, `code`, `httpStatus`,
`operation`, `attempt`, `retriable`, and bounded sanitized `endpointCodes`.
`endpointCodes` come from a `success: false` body on HTTP 200 and, since M031,
from a JSON body on a permanent 4xx too (a 403 for a missing module names
`missing_endpoint_permission`; a 403 for a wrong key does not). Only
identifier-shaped `code` / `errorCode` values and string `errors` entries
survive; every message is dropped, and a body that is not a JSON object yields
none.

## Verification

- Unit + negative controls: `app/api/src/__tests__/ashby-client.test.ts`
  (200 success:false not success; malformed JSON/envelope fail closed; 4xx no
  retry; 429/5xx retry within caps honoring bounded Retry-After; mutation not
  silently retried; timeout/network sanitized; pagination loop/cap failures;
  base-URL allowlist; and a secret/contact/resume-URL/sync-token canary control).

## Non-goals / residual gates

No webhook route/signature endpoint, tenant-probe execution, real key, queue
wiring, DB schema, resume download, invitation/email, scorecard publication, or
stage-movement saga. Production readiness, configured credentials, and live
connectivity remain later, separately gated steps.
