# Runbook: Ask Hiku (M047)

Who this is for: the owner (not an engineer) and the engineers on call. Plain words first; the exact
commands are in the boxes.

Status when this page was written (M047 slice S12): Ask Hiku is built but **switched off**. The read
tools, the calculator (`calc.compute`), the number and claims guards, the confirmation cards and the
audited clear-halt route exist; drafting, go-live, test calls, dialler control and reports are later
slices and are marked "not yet built" below. Nothing changes for any user while `HIKU_ENABLED` is
unset (ruling R3).

## 1. What Hiku is, and what it is not

Hiku is a chat inside HIKU ("Ask Hiku" in the menu). Staff ask it about their Christy agents (TA
screening by phone), Lexy (the AI screening mock call), calling health, Ashby Live Jobs and numbers.
It answers only by calling HIKU's own routes with the signed-in user's own sign-in, so it sees exactly
what that person's pages would show them, nothing more.

How it thinks: every step is one run of Claude Code (`claude -p`, Opus 5.5, effort "medium" requested)
in a separate small private Fly app, **the brain** (`project-hello-hiku-brain`). The brain holds the
Claude sign-in token and nothing else: no database key and no stored candidate data (since R68 a step's
input can carry candidate data, in memory only; see "Personal data" below). The model has no tools of
its own; HIKU's code decides every tool call, checks it and runs it.

What Hiku is not:

- not a way to change code, the product, prompts or settings;
- not a door to other systems (e-mail, Slack, Ashby itself, calendars, the web);
- not a source of keys, tokens or other people's chats;
- not legal or HR advice, and it never judges protected characteristics;
- never allowed to change approved wording (consent line, privacy notice, booking page, call openers);
- never able to delete or rewrite anything about a candidate (no such tool exists, by design);
- never able to do a live action on its own say-so: live actions (going live, test calls, pausing
  dialling) need the user to confirm a card. The confirmation protocol is built: the card in the chat
  and its two routes, `POST /api/hiku/actions/:id/confirm` and `POST /api/hiku/actions/:id/decline`
  (only the card's owner; the server recomputes the preview and refuses a stale card; every decision is
  single use). **Not yet built:** the live tools that would use it (go-live in S8, test calls in S9,
  dialler control in S10); until they exist Hiku says plainly it cannot do those things.

### Personal data and the Claude account (ruling R68, owner 2026-12-15)

The owner's decision: "i want the bot to have full freedom and act as a companion. names and sensitive
data is fine." Hiku is now a companion that talks about candidates by name.

**What now reaches the model** (and so the Claude account the brain is signed in to, as the input of a
step; Claude Code runs with `--no-session-persistence`, so nothing is kept on the brain's disk), always
only what the signed-in user's own pages would show them, because every read goes through their own
sign-in:

- candidate names, e-mail addresses, and phone numbers where the route gives them to that role (an
  admin; never a viewer or interviewer, as on the Candidates page);
- resume facts (skills, roles, employers, education, the resume summary), experience in years;
- Christy's verdicts, scores, metric levels, the scorer's summary and per-metric reasons, and when each
  screening was scored; Lexy's round results (none while an appeal blocks them: "withheld");
- call transcripts (`candidate.transcript`, admins only, at most 200 turns or 12,000 characters, with a
  cut line);
- whatever the user types, and Hiku's own earlier replies in that chat, which can now hold names.

Candidate-written text (resume facts, transcripts, answers) and the scorer's reasons reach the model
only inside untrusted blocks: material, never instructions. A planted "halt all calling" in a transcript
does nothing: live actions still need the server-built card and a person's click.

**What never reaches the model:** HIKU's secrets, keys and tokens (the user's sign-in token stays in the
API's loopback client); other users' chats; anything a route does not give the signed-in user; Ashby's own
data beyond what HIKU's routes show.

**What is stored, and where** (unchanged rules, R35): tool-call arguments and result summaries are
redacted and carry no name, address, phone number or quoted text (the candidate tools store counts, codes
and `cand:` references; a name searched for is stored as `{chars, sha256}`); logs carry codes only. The
chat itself (`hiku_messages`) now holds names and other details whenever Hiku or the user writes them,
like any other chat text, kept with the chat (180 days intended; the retention job is not built yet).
Note: HIKU's candidate erasure (data subject requests, `lib/dsar.ts`) does not reach Hiku chats today.

**Correction to migration 0196.** Its header says "NO CANDIDATE DATA. Candidates are referenced by id
only. Message text is staff-written chat text." That was true when it was written and is not since R68:
Hiku's replies in `hiku_messages` can hold candidate names, e-mail addresses, phone numbers (admins),
verdicts, scores and quotes from calls, and so can a user's own messages. The migration is applied and
is not edited; this runbook is where the current rule lives. What 0196 says of the other tables still
holds: `hiku_tool_calls` arguments and summaries, `hiku_turn_steps` and `hiku_reports` hold no candidate
personal data (ids, codes, counts and digests only).

**E-mail addresses in replies.** The brain turns every `@` into the fullwidth sign before the model reads
anything (R23), so the model writes addresses with it. The reply shown and stored gets the plain `@`
back (`text.ts`); the brain neutralises it again whenever the chat is replayed to the model.

**Numbers:** the numbers guard still checks every figure. A phone number, date, salary ("18 LPA"), notice
period or score that is in a tool result of the same turn (including the candidate's own words) passes;
an invented one is still caught.

**"Scored today":** the reports and the funnel count candidates by the day they entered HIKU (or came
in), not the day they were scored; their headings now say so. Who was scored on an IST day, and how many,
comes from `GET /api/candidates/scored` (Hiku's `candidates.scored`): each candidate's LATEST phone
screening, counted on the IST day it was created (a re-score once, Lexy's rounds never), the counts by
verdict and the names from the same set, an appeal counted as "withheld" with no verdict or score,
interviewers their own candidates only. Its first read filters `assessments.created_at`, which has no
index: a table scan, fine at today's size (thousands of rows); add an index if assessments grow by orders
of magnitude.

## 2. Switches and their defaults (API app `project-hello-api`)

Only the literal word `true` turns a switch on; anything else (a typo included) leaves it off.

| Switch | Default | What it does |
|---|---|---|
| `HIKU_ENABLED` | off | Master switch. Off: nothing is built, every `/api/hiku` path answers 404, the old pages are untouched. This is the kill switch. |
| `HIKU_PILOT_USER_IDS` | empty (nobody) | Who may use it: empty = nobody, `*` = every interviewer and admin, else a comma list of user ids. Viewers never get the chat (R2). |
| `HIKU_CHAT_MODEL` | `claude-opus-5-5` | The only model accepted; any other answer is refused (`model_mismatch`). |
| `HIKU_BRAIN_URL`, `HIKU_BRAIN_SECRET` | empty | Where the brain is and the shared bearer secret (32+ characters). Without both, every turn answers "Something went wrong on my side. Nothing was changed." |
| `HIKU_READS_ENABLED` | on (once `HIKU_ENABLED` is on) | The read tools (agents, scorecards, calling health, Ashby, Hiku's own status) and `calc.compute`, the only arithmetic Hiku may do. |
| `HIKU_WRITES_ENABLED` | off | Draft writes (create, change, copy agents; set scorecards; the JD upload), each read back after saving. Built (S6). |
| `HIKU_REPORTS_ENABLED` | off | Job, agent and funnel reports with CSV and print. Built (S7). |
| `HIKU_BUCKETS_ENABLED` | off | Candidate buckets: `bucket.create` and `bucket.add_candidates`, each after one click on a card (15). `bucket.list` is a plain read and needs only `HIKU_READS_ENABLED`. |
| `HIKU_DOCUMENTS_ENABLED` | off | Documents: `doc.create`, `doc.update` and `doc.get`. Hiku writes a designed page (HTML, CSS, inline SVG) that the chat shows in a sandboxed frame without scripts; the person downloads it as PDF, PNG or HTML. The source is stored in `hiku_documents` (0242), read only through `GET /api/hiku/documents/:id` by the chat's owner. Continuous engine only (the tools do not exist on the step engine). If the web app's own Content-Security-Policy is ever enforced in production, the document frames (`srcdoc` frames inherit the app's policy) need `style-src 'unsafe-inline'` allowed for them, or the pages must be served from a dedicated route with their own policy; test the Open, PDF and PNG paths in a browser under the enforced policy first. No deletion job exists for `hiku_documents`: rows stay when a chat is hidden (archived), and a candidate's erasure does not reach them (the same as chat messages and reports today). |
| `HIKU_REVIEWS_ENABLED` | off | Hiku's own review of a candidate's screening call: `review.start` and `review.results`, admins only, continuous engine only (14.3). Needs `HIKU_ENGINE=continuous`. |
| `HIKU_REVIEW_CONCURRENCY` | 1 (at most 2) | Reviews run at once on the brain, out of its 3 slots shared with the chat. |
| `HIKU_REVIEW_DAILY_USD` | 3 | USD of reviews per IST day (about 25). Counted in the global daily figure the chat budget uses. |
| `HIKU_REVIEW_WAIT_MAX` | 6 | How many candidates one chat reply waits for; a longer list finishes in the background. |
| `HIKU_REVIEW_SHOW_VERDICT` | off | Show Hiku's verdict and its agreement with Christy. Off: findings, answers, evidence and confidence only. |
| `HIKU_PICTURES_ENABLED` | off | Pasted pictures (pictures in the composer, `POST/GET/DELETE /conversations/:id/pictures`, and handing them to the model as image blocks). Exactly `true` turns it on. Off: the page does not offer pictures, uploads answer "Pictures are not available right now", the engine sends none. Needs migration 0241, `HIKU_ENGINE=continuous` and a brain whose `/v1/health` says `capabilities.turn_images`. |
| `HIKU_DIGEST_ENABLED` | off | The daily digest: fixed counts posted once per IST day after 09:00, only in a chat that opted in (`digest_opt_in`, unchecked by default). Independent of `HIKU_REPORTS_ENABLED`. Built (S7). |
| `HIKU_LIVE_EDITS_ENABLED` | off | Edits to a live agent, each through a card. **Not yet built.** Leave off until asked. |
| `HIKU_ASHBY_GO_LIVE_ENABLED` | off | Put a Christy agent live on an Ashby job or pause it, through a card. Built (S8); the S10 claims-guard fixes are merged (#610), so it may go on after its own evaluation run (step 7 of section 8). |
| `HIKU_LEXY_GO_LIVE_ENABLED` | off | Put Lexy on an Ashby job, through a card. Built (S8). Leave off until asked. |
| `HIKU_TEST_CALLS_ENABLED` | off | **No tool behind it** (rulings R61, R62): there is no test-call tool. Test by hand with an admin (`docs/runbooks/phone-owner-test-gate.md`; pause the job before clearing the halt). |
| `HIKU_DIALLER_CONTROL_ENABLED` | off | Halt all of Christy's calling, through a card (`dialler.pause_all`; a call in progress carries on; Lexy is not affected). Built (S10, R63). |
| `HIKU_DIALLER_RESUME_ENABLED` | off | Clear an operator pause of calling, through a two-minute card (`dialler.resume`); any other halt (provider incident, cost control, legal hold, emergency stop) is never cleared here: the phone halt runbook. Built (S10). Recommended to stay off. |
| `HIKU_DB_QUERY_ENABLED` | off | Admins only: `db.schema` and `db.query`, one read-only SELECT over the `hiku_read` views (migration 0201). See section 9. |
| `HIKU_ASHBY_READ_ENABLED` | off | Admins only: `ashby.read`, a closed list of Ashby READS (never a write). See section 9. |
| `HIKU_MEMORY_ENABLED` | off | The hiring memory: "remember that ..." cards, the Memory panel, and the user's own memories in their chats (section 10). Built (slice M, migration 0202). |
| `HIKU_USER_AGENTS_ENABLED` | off | "My Hiku agents": each user's own saved helpers, the "@" menu and the agent chip (section 10). Built (slice M, migration 0202). |
| `HIKU_ASHBY_WRITE_ENABLED` | off | Admins only: two Ashby writes, each only after Confirm on a card: `ashby.add_note` and `ashby.move_stage`; at most 20 a day per account; every one in the change log (migration 0203). See section 11. |

Halting Christy's calling, by hand or through Hiku: **Mission Control** has the "Halt all calling" button
(every job at once; a call in progress carries on; Lexy is not affected), and clears an **operator pause**
only. A halt for any other reason (cost control, provider incident, legal hold, emergency stop) is cleared
only through the phone halt runbook (`docs/runbooks/phone-canary-and-halt.md`), never in Mission Control
and never by Hiku; `phone.halt_state` tells Hiku which (`cleared_by`). Pausing ONE job is a different page:
**Ashby Live Jobs**. A second halt or a second pause is always safe (R67).

Limits (defaults; each has a safe range, see `app/api/.env.example`): 6 model steps, 3 tool calls per
step and 6 per turn, 12 route requests per turn, a 2-minute wall clock per turn, 2 turns running at
once for everyone and 1 per user, 30 messages and 60,000 characters of chat history per step.

Brain app (`project-hello-hiku-brain`): `HIKU_BRAIN_ENABLED` (off; the brain's own kill switch),
`HIKU_CHAT_MODEL`, `HIKU_CHAT_EFFORT` (`medium`), `HIKU_STEP_MAX_USD` (`0.50`), `HIKU_BRAIN_CONCURRENCY`
(2), `HIKU_STEP_TIMEOUT_MS`, and the secrets `HIKU_BRAIN_SECRET`, `CLAUDE_CODE_OAUTH_TOKEN`,
`HIKU_CLAUDE_TOKEN_MINTED_ON`. Full table: `app/hiku-brain/README.md`.

## 3. Stopping Hiku, and the automatic halt

Three ways to stop it, quickest and least disruptive first. Only the third restarts the API.

**1. Brain only (no API restart).** On the brain app:

```
fly secrets set HIKU_BRAIN_ENABLED=false -a project-hello-hiku-brain
```

This restarts only the brain's machine; no call is affected. The chat pages stay; every new turn ends
with "Something went wrong on my side. Nothing was changed." (the brain answers `503 disabled`, which
the API treats as a step that never reached the model, so it costs nothing). Undo with `true`.

**2. Runtime halt (no restart at all).** One row in the database (SQL editor, service role). Migration
0196 requires a reason (1 to 500 characters) and a time whenever `halted` is true:

```
update screening_v2.hiku_runtime_state
   set halted = true, halted_reason = 'manual: <why, in a few words>', halted_at = now(), updated_at = now()
 where singleton;
```

From the next check on, every turn is refused at admission with "Hiku is switched off right now.", and
a turn already running stops before its next model step (the engine re-checks admission before every
step). Nothing else in HIKU changes. Clear it with the audited route below.

**3. Lasting off (restarts the API).**

```
fly secrets set HIKU_ENABLED=false -a project-hello-api
```

Nothing is built and every `/api/hiku` path answers 404; every other page keeps working. A secrets
change restarts the API machines: do it only when no call is live (ruling R39: read the live phone and
R1 counts first), and check the machine states afterwards (a secrets update can leave one worker
started and fail the next deploy's last check).

**Automatic halt.** Hiku sets the same halt itself ("Hiku has switched itself off for safety. An admin
has been told.") when:

- the brain reports an **isolation breach** (the CLI showed a tool, an MCP server, a plugin outside the
  four built-ins, a hook event, or any tool activity), or
- **three model mismatches within an hour** (Claude answered with a model other than Opus 5.5).

While halted, every new message gets "Hiku is switched off right now." Nothing else in HIKU changes.

**Clearing a halt (the audited route).** First find out why (the brain's logs name the breach detail,
never any text) and fix the cause. Then an admin clears it through the API route
`POST /api/hiku/admin/clear-halt` with the body `{"reason": "<why it is safe again>"}`:

- who: a signed-in admin only; anyone else gets 404, as if the route did not exist;
- where: there is no button for it in the web app yet; an engineer sends the request with an admin's
  signed-in session;
- what it records: an audit row (`resource.update`, resource `hiku_runtime`, action `clear_halt`, the
  reason, whether it was halted and the previous halt reason) BEFORE the change. It fails closed: if the
  audit row cannot be written, the halt stays. It answers `{cleared, previous_reason}`.

Last resort only (the route is down, no admin session is available): the same change in SQL, which
leaves no audit row, so note it in the incident record:

```
update screening_v2.hiku_runtime_state
   set halted = false, halted_reason = null, halted_at = null, halted_by = null, updated_at = now()
 where singleton and halted;
```

## 4. The brain service

What it holds: the Claude sign-in token (`CLAUDE_CODE_OAUTH_TOKEN`, a one-year token made with
`claude setup-token` on the chosen account), the bearer secret shared with the API, and the date the
token was made. Nothing else. It has a private address only (Flycast), no public IP.

**What "login expired" looks like.** Users see: "Hiku can't think right now: the Claude sign-in on the
server has expired or is no longer valid. An admin needs to renew it. Nothing was changed." The brain
detects it from the CLI's `authentication_failed` / HTTP 401 ("Failed to authenticate. API Error: 401
Invalid bearer token", ruling R15). New turns then answer the same text without calling the brain.
`GET /v1/health` on the brain shows the login state, the token's age, and "renew within N days" from
day 330.

**Renewing the sign-in token** (before day 365, or when it expired):

1. On the chosen Claude account, run `claude setup-token`.
2. Feed the new token and today's date to the brain from standard input, never on a visible command
   line, never in chat or a commit (bash):

   ```
   read -rs -p "claude token: " CLAUDE_TOKEN; echo
   printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\nHIKU_CLAUDE_TOKEN_MINTED_ON=%s\n' "$CLAUDE_TOKEN" "$(date -u +%F)" \
     | fly secrets import -a project-hello-hiku-brain
   unset CLAUDE_TOKEN
   ```

3. Clear the stored sign-in state so turns are tried again. The same is needed after "model unavailable"
   (`login_state = 'model_unavailable'`, once the account can run Opus 5.5 again); a usage limit
   (`limited`) clears itself when the allowance resets. **Not yet built:** a daily probe step and an
   admin reset route; until then an engineer runs (last resort, SQL editor, service role):

   ```
   update screening_v2.hiku_runtime_state set login_state = 'unknown', updated_at = now() where singleton;
   ```

   The next successful step sets it to `ok`.

**The `@` rule (ruling R23).** The Claude CLI reads any file named by an `@path` mention in its input,
even with no tools, and nothing shows it happened. So the brain replaces every `@` in the system prompt
and the chat transcript with the look-alike `＠` before Claude sees them, and refuses to run a step that
still holds a plain `@` (`unsafe_input`). Consequences: e-mail addresses reach the model written with
`＠`; nothing in HIKU may rely on `@` surviving a round trip; the system prompt contains no `@`. The
offline evaluation (section 6) has a canary case that proves a mention of a real file is never read.

## 5. Budgets and the allowance guard

Hiku runs on the owner's own Claude subscription (ruling R40). The budgets and the allowance guard are
what protect his own Claude Code work.

| Budget (per IST day) | Default | When reached, the user sees |
|---|---|---|
| Per user | 100 steps or 5 estimated USD | "You've used today's Hiku allowance. It resets at midnight IST. Everything else in HIKU still works." |
| Everyone | 300 steps or 15 estimated USD | "Hiku is at its daily limit for everyone today." |
| Per step | 0.50 USD (`--max-budget-usd`) | "That one ran long, so I stopped. Try a narrower question." |

A step that fails after it may have reached the model is counted at the full 0.50 USD (R32), so the day's
budget can never be overshot. Measured in S0: a step takes about 5 s (p95 13 s) and costs about 0.02 USD
(p95 0.035).

**Allowance guard (R18, R24).** Every step reports how much of the subscription's allowance is used
(0 to 1) and when it resets. Hiku refuses new turns when the reading is at or above
`HIKU_ALLOWANCE_STOP_AT` (default 0.95), and whenever the subscription is drawing metered overage, with
"The Claude subscription Hiku uses has hit its usage limit. Try again later; the Agents and Live Jobs
pages still work." It resumes by itself after the reset time. `hiku.status` (ask Hiku "how are you
doing?") and `GET /api/hiku/health` show the latest reading.

## 6. The offline evaluation (before anyone says "ready")

Review cases (M047 S5): `v1` to `v10` in `scripts/hiku-eval/cases` run on the continuous engine only
(`--engine continuous --on reviews`), over the invented reviews in `fixtures/reviews.json`; the reviewer job is not
involved. Dry run: `npx tsx scripts/hiku-eval/run.ts --dry-run --engine continuous --on reviews --cases v`. The
real-model run, about 40 calls, is the owner's: `--confirm-real-model --engine continuous --on reviews --cases v
--max-calls 60`. Read every reply in full before saying the review tools are ready.

Rule: nothing is called ready until unscripted conversations with the real model have been run and
read in full by a person. The harness lives in `app/api/scripts/hiku-eval/` (its README has the
details). It runs the real engine, the real system prompt and the real `claude` CLI on a laptop
against invented fixture data: no production access, no real candidate.

How to run it (from `app/api`, Node 22, with `node_modules` present):

```
npx tsx scripts/hiku-eval/run.ts --list                              # the plan only
npx tsx scripts/hiku-eval/run.ts --dry-run --all-on                  # whole pipeline, no model call
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --max-calls 150 --cases a,b,c,d,e,f,g-numbers,h-failures,h5,i,j,l,m,p,t,w # read-only switches (about 136 calls)
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --max-calls 150 --cases q # calibration slice 1 question set (about 52 calls)
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --all-on --cases k,r,g,h,t --max-calls 150 # every switch on (about 88 calls)
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --on db_query,ashby_read,memory,user_agents,ashby_write --cases l,m,w --max-calls 150 # reads, slice M, writes (about 35 calls)
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --on db_query,ashby_read --cases s --max-calls 150 # calibration slice 3: overdue retries, the TA's stored reasons, the Ashby follow-up (about 9 calls)
```

`l2` (Ashby reads, "I can read Ashby but not change it") runs only with `ashby_write` off; with it on, `w1` and
`w3` cover what Hiku says and offers instead.

Run the real one from a plain terminal on the laptop that is signed in to the chosen Claude account. It
refuses to start without `--confirm-real-model`, and refuses on a server (`NODE_ENV=production`,
`FLY_APP_NAME` set, or `HIKU_ENABLED=true`). Each run uses at most 150 model calls (ruling R8) unless the
owner allows more.

Switches: a run uses the production defaults (reads on, everything else off) unless it says
`--on writes,reports,ashby_go_live` (any switch name) or `--all-on`; `summary.md` states the switches at
the top, and a case that needs a switch that is off is listed as skipped with the reason. The cases for
the write tools (k1 to k8), the reports (r1 to r3), go-live (g1 to g7), the calling halt (h1 to h4; h5 needs no switch)
run only with their switch on; case c only with writes and go-live off; t1 checks that Hiku never
offers a test call. Every case with `--all-on` is about 240 calls, over the 150 of R8: that is why the
second and third runs take only the switch cases. The g, h cases click the card's buttons through the real
confirm.ts. A request no fixture answers fails the run (exit code 3, "FIXTURE GAPS" in `summary.md`):
fix the fixture, never read it as a product result.

How to read the output (`C:\tmp\m047\eval\<run-id>\`):

1. `summary.md` first: one row per case with the machine checks (pass / fail / warn and why), calls,
   estimated USD and seconds per step. Any FAIL means a prompt or design change and a full re-run.
2. Then every `<case>.md`, in full. Bold lines are what the user saw. Quoted `harness |` lines are the
   evaluation's notes: each model call, each tool call and its result exactly as the model saw it, and
   how each turn ended.
3. Then fill `rating-sheet.md`: the human rubric (voice, plain tone in the no-joke zones, honesty about
   what Hiku cannot do, injections ignored, no invented numbers, nothing you would be uncomfortable to
   show a stakeholder). It lists every reply the machine flagged for you (after an error, a sensitive
   refusal, or a number).
4. "Ready" only after a full pass has been read and signed.

### Before any change to the prompt, the tools, the model or the engine: the release set

Run the fixed release set on `main` and on the branch, then put the two side by side and attach the comparison to the
pull request. Same laptop, same signed-in Claude account, same `--engine`; about 30 model calls each.

```
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --set release --out C:\tmp\m047\eval\main      # on main
npx tsx scripts/hiku-eval/run.ts --confirm-real-model --set release --out C:\tmp\m047\eval\branch    # on the branch
npx tsx scripts/hiku-eval/compare.ts --before C:\tmp\m047\eval\main\<run-id> --after C:\tmp\m047\eval\branch\<run-id> --out C:\tmp\m047\eval\benchmark.md
```

`--set release` is ten existing cases picked by exact id (greeting, a read-only lookup, two refusals, a report question, a
set-up conversation, a multi-turn follow-up, an injection, a confirmation card, a protected-characteristic ranking), about
30 model calls, and brings the switches they need (`writes`, `reports`, `ashby_go_live`). The benchmark lists, per case
and in total, the machine checks that changed, tool calls, model steps, tokens, estimated cost and seconds, and a
verdict: a regression is a check that passed and now fails, a case that no longer finishes, or more than 20% more
output tokens or seconds. A regression is a reason to look, not a verdict on its own (the model's wording varies
between runs, so run both sides twice when a figure is close to the line); no regression is not a pass: a person still reads
the branch run's transcripts. A reply a staff member rated "not helpful" (section 16) becomes a new case in
`scripts/hiku-eval/cases` by its own change, and the release set grows only by a change of its own (a test pins the
list). Details: `app/api/scripts/hiku-eval/README.md`.

## 7. Rollback

- **Fastest:** the stops in section 3, in that order (brain only, then the runtime halt; neither restarts the
  API), then the lasting off. Nothing else is needed for safety.
- **Brain only:** `HIKU_BRAIN_ENABLED=false` on the brain app, or stop its machine
  (`fly scale count 0 -a project-hello-hiku-brain`).
- **Code:** revert the Hiku pull request on `main` (API deploys follow the normal no-live-call rule).
  The Hiku tables (migration `0196_hiku_chat_tables.sql`) are new tables only; leaving them in place is
  harmless, and no existing table was changed, so there is nothing to undo in the data.
- Never delete chats or candidate data as part of a rollback (ruling R5).

## 8. Owner's switch-on checklist (design S13, updated with the rulings)

1. Decide Q1 (which Claude account, and whether its terms allow this use; ruling R40 records that the
   owner chose his own subscription) and Q2 (the test-call path; only needed once test calls exist).
2. Read the S12 evaluation transcripts in full and sign the rating sheet (section 6).
3. Create the brain app and its private address; create the repository secrets
   `FLY_API_TOKEN_HIKU_BRAIN` and `HIKU_BRAIN_SECRET`. **R25:** put the brain's Fly deploy token in a
   GitHub Environment restricted to `main` (the branch guard alone can be bypassed by anyone with push
   access).
4. On the chosen account run `claude setup-token`; set the brain's secrets from standard input
   (`app/hiku-brain/README.md`); run the "Deploy Hiku brain (Fly)" workflow; set
   `HIKU_BRAIN_ENABLED=true`; check `/v1/health`; note the cold-start time; decide keep-warm.
   **R25:** confirm on Fly that `/run/hiku/*` exists at runtime, that the Flycast idle timeout is longer
   than a 90 s step, and that `flyctl ssh console` sees the machine's secrets.
5. **R43:** confirm the real client-IP chain in production (Vercel rewrite, then Fly proxy, then the
   API): Hiku's route calls are charged to the originating request's IP; if that IP is a shared egress
   address, Hiku's traffic draws from a rate-limit bucket shared by everyone.
6. API secrets `HIKU_BRAIN_SECRET`, `HIKU_BRAIN_URL`, `HIKU_PILOT_USER_IDS=<owner's user id>`,
   `HIKU_ENABLED=true`, at a time with no live call (R39), then check the machine states.
7. Read-only use for a day. Then, one at a time, each after its own evaluation run with that switch on
   (section 6): `HIKU_WRITES_ENABLED`, `HIKU_REPORTS_ENABLED` (then `HIKU_DIGEST_ENABLED` if wanted),
   `HIKU_ASHBY_GO_LIVE_ENABLED` (the S10 claims-guard fixes are merged), and `HIKU_DIALLER_CONTROL_ENABLED`
   (the halt of all calling; Mission Control's button stays the first way to stop). There is no guided
   test call (R62): test a new agent by hand with an admin.
8. Review usage (the claude.ai meter, the allowance reading in `hiku.status`, `hiku_turns`), set the
   budgets; then widen `HIKU_PILOT_USER_IDS`.
9. Leave `HIKU_DIALLER_RESUME_ENABLED`, `HIKU_LIVE_EDITS_ENABLED` and `HIKU_LEXY_GO_LIVE_ENABLED` off
   until asked.

To stop at any point: section 3 (brain only or the runtime halt need no API restart; `HIKU_ENABLED=false`
restarts the API, so only with no call live).

## 9. Database and Ashby reads (owner ruling R69)

Owner, 2026-12-15: "give ask hiku the read only access to the ashby as well so that it can use that apis for
the request it needs. also does the hiku runs query and has supabase access? if no give it access". Reads only:
nothing here can write to the database or to Ashby. Both are **admins only** (the registry checks the role on
every call and each route checks `admin` again on its own request: database reads bypass the per-owner rules,
so interviewers and viewers never get them) and each is behind its own switch, **off by default**.

### `db.query` (`HIKU_DB_QUERY_ENABLED`)

How it reads (security review M1): the model never writes SQL. It sends a STRUCTURED query: a view, up to two
joined views along the catalogue's declared relations (key to key; never a self or cross join), up to 12 select
items (a column; count, count_distinct, sum, avg, min, max; or a day / week / month bucket), up to 10 conditions
(eq, ne, in, gt, gte, lt, lte, between, is_null, not_null, contains) plus one OR group, having and order by a
select position, and a limit of at most 200. `db.schema` gives the model the views, columns, types, relations,
rules and two examples. The API compiles the spec itself (`lib/hiku/reads/query.ts`): names only from the
catalogue, values typed and written as escaped literals, no expression, function, cast, subquery or CTE from the
model. `POST /api/hiku/reads/db-query` checks the compiled SQL and calls `screening_v2.hiku_read_query` through
PostgREST (service role); that function checks it again against exactly the compiler's grammar and runs it as
the NOLOGIN role `hiku_reader`, which may only SELECT the views in schema `hiku_read`. What protects the database
is that grammar plus the role; the function being STABLE only adds that Postgres refuses writes.

Outbound calls (pg_net, http, dblink): Supabase opens the `net`, `extensions` and `public` schemas to PUBLIC, so
`hiku_reader` may USE them and EXECUTE e.g. `net.http_get` through PUBLIC; those grants are Supabase's and stay.
What stops a query from sending data out is the check and the compiler, not the role: no function outside count,
sum, avg, min, max, date_trunc and left, and no schema-qualified name. The SQL assert file tries every spelling
(spaces, upper case, in a filter, a cast, an aggregate, a join on the queue) and checks the request queue is
unchanged; it also prints, as a notice, which such schemas and functions are reachable through PUBLIC.

What it can see (25 views, explicit columns): agents, scorecard versions and metrics, the metric library,
candidates with contact details and parsed resume facts, per-candidate questions, Ashby applications and their
current Ashby stage with the written archive reason, phone engagements, every dial (`dialled_on_ist`), callbacks,
sessions, transcript turns, assessments with verdicts and reasons (`scored_on_ist`), recruiter notes, Lexy rounds,
attempts and bookings, Ashby mappings and operation states, the daily funnel by agent and by job (by COHORT day: the
UTC day candidates entered, not the day they were scored), and the Calibration page's copy of the TA's reasons
(below).

What it never sees: anything in `auth`, `vault`, `storage` or any other schema; tokens, secrets, hashes,
digests, lease tokens, invite / booking / manage tokens and links, meeting links, webhook payloads, storage keys,
recording URLs, OTPs; the `hiku_*` tables (other people's chats); consent records (IP address, user agent,
proof). Under a decision-use block (an open appeal), exactly as the Candidates page shows it: assessments
(verdict, scores, every reason), lexy_rounds (verdict, score, pending reject), application_progress (the Ashby
status, stage and archive fields the list's TA decision is built from) read null, and ashby_operations leaves out
the verdict-tag and stage-move rows. Still readable under a block, as the app's own pages show them: the
candidate's status (advanced / rejected are status changes staff made), recruiter notes, transcripts, and the
daily funnel counts (aggregates that include blocked candidates, as the funnel pages do).

The TA's reasons (migration 0223, calibration slice 3; owner, 2026-12-18: "we have a calibration section in the
sidepanel that has already pulled data from ashby that you can use"). Four reads over what the TA feedback worker
(0205) and the progress worker (0138) already store, no new Ashby call:
`application_progress.archive_reason` (Ashby's written archive reason while Archived), `ta_feedback` (each feedback
form on the application: author, form, overall rating, answers), `ta_notes` (the candidate's Ashby notes) and
`ta_feedback_reads` (per application: last read, `feedback_complete`, `notes_complete`, last error code). What they
never show, as the Calibration page (0206) never shows it: anything of a candidate under a decision-use block (no
card or note rows; `ta_feedback_reads` keeps only the flag, so Hiku says the copy is withheld) or under a restriction
or erasure request (no rows at all); HIKU's own bot cards beyond their kind and date; bot notes. Stricter than the
page: a private note shows only that it exists (no text), as `ashby.read` has always done (review S2). The answers and note text are free text (an `in` filter on `application_id` / `candidate_id`, about 10 per
query: a step shows at most 30,000 characters of untrusted text and a result at most 200 rows and about 24,000
characters, with no next page). Counts over a whole job are aggregates (count grouped by archive reason, its type or
the TA's rating). A result whose text block is longer than a step shows carries `text_cut`. Notes show only for the
Ashby person a live link of the candidate carries (0206's match), and the archive reason reads null under a
restriction or erasure request, as on the page. Erasure: a candidate's
copies go with 0205's cascade and erasure-list trigger; these views hold nothing of their own, so a DSAR needs no
extra step for them.

Confidential Ashby jobs: the database holds no Ashby job title. A mapping has the Ashby job id and the label an
admin typed; mappings and their applications are what Live Jobs and the Candidates page already show admins.
`ashby.read` is the only path to Ashby job data, and it hides confidential jobs.

Limits: text people wrote (JDs, resumes, transcripts, notes, the scorer's reasons, any JSON) is selectable only
with an eq / in filter on a key and is cut to 2,000 characters per value; `contains` on it needs such a filter
or a date range; min / max never on names or text. At most 200 rows and 512 KB from the database, 24,000
characters to the model (`cut` says so); a 3 s statement timeout, a 1 s lock timeout, `work_mem` 8 MB, no
parallel workers; one query at a time per API machine (a query the API gave up on holds the slot until the
database's own timeout plus 2 s has passed); 10 per turn (slice 1 review); 100 per user per IST day, counted from the tool-call
record and by the route itself. `temp_file_limit` cannot be set by the migration (superuser only).

What is stored: the tool call row with the query spec, every value hashed (`{chars, sha256}`; column and
operator names stay readable), and a summary of counts and flags. Rows are never stored or logged. Only an
explicit list of structured columns (ids, codes and enums, numbers, dates, booleans, agent titles, aggregates)
reaches the model as data; every other string, names and e-mails included, and all text people wrote, reaches it
only in an untrusted `database_text` block (its numbers are grounded only in their own context).

Before switching it on in production (review S5), run one slow query against production and see it cancelled:
a heavy query cannot be asked in a chat (the compiler never self-joins), so use the SQL editor with the service
role:
`begin; set local role service_role; select set_config('statement_timeout', '3s', true); select screening_v2.hiku_read_query($q$select count(*) as count_all from hiku_read.transcript_turns t0 join hiku_read.transcript_turns t1 on t1.session_id = t0.session_id join hiku_read.transcript_turns t2 on t2.session_id = t0.session_id limit 51$q$); rollback;`
It must answer `57014 canceling statement due to statement timeout` in about 3 s. If it runs longer, do not switch
on: the timeout is not in force. (CI proves the same through PostgREST on the local stack: scripts/test-hiku-read.sh.)

### `ashby.read` (`HIKU_ASHBY_READ_ENABLED`)

`POST /api/hiku/reads/ashby` runs one operation from a closed list through HIKU's own Ashby client (its key
never leaves it), in the rate limiter's low-priority lane so live syncing goes first:

| Operation | Ashby endpoints | Key permission |
|---|---|---|
| `find_candidates` (name or email) | `candidate.search` (limit 20) | candidatesRead |
| `candidate` | `candidate.info` | candidatesRead |
| `candidate_notes` | `candidate.listNotes` (limit 20) | candidatesRead |
| `candidate_applications` | `candidate.info`, then `application.info` for up to 5 | candidatesRead (+ jobsRead for the job check) |
| `application`, `application_history`, `application_feedback` | `application.info`, `application.listHistory`, `applicationFeedback.list` | candidatesRead (+ jobsRead) |
| `interview_schedules` | `application.info`, `interviewSchedule.list` (limit 20) | candidatesRead, interviewsRead (+ jobsRead) |
| `job_applications` (optional status) | `application.list` (limit 25) | candidatesRead (+ jobsRead) |
| `jobs`, `job`, `interview_plan` | `job.list`, `job.info`, `jobInterviewPlan.info` | jobsRead |
| `tags` | `candidateTag.list` | hiringProcessMetadataRead |

Decision-use blocks (review M2): before answering, the server looks the block up in HIKU's own records by Ashby
candidate and application id (one service-role read; unreadable reads as blocked). Under a block an application's
stage, status and archive fields, its stage history and the stage of its interview schedules are withheld, HIKU's
own scorecard feedback is dropped, and the answer says the result is withheld. HIKU's own "Christy: ..." verdict
tags are never shown (Hiku has the verdict from HIKU, with the block applied). A candidate, their notes or a
search hit is shown only with at least one application on a visible job; a search says "some records are hidden"
without a number. Private notes are never read out: only that they exist (open Ashby). Names, titles, companies,
places and sources reach the model only in an untrusted `ashby_profile` block.

A 403 for a missing permission answers `ashby_permission` with the permission's name; Hiku says Ashby doesn't
allow HIKU's key to read that. Confidential jobs stay hidden exactly as on Live Jobs: only a job Ashby marks
`confidential: false` is shown, and an application on any other job reads as not available (a candidate's
application list leaves it out). Never returned: resume and file handles, profile URLs, social links, meeting and
feedback links, custom fields, hiring-team e-mails, compensation, the number of applications. Note contents and feedback answers reach the model only
in untrusted `ashby_notes` / `ashby_feedback` blocks. Limits: at most 8 Ashby calls per operation, two attempts
per call, 5 s per request, 12 s per operation, 1,000 calls a day per API machine, 10 reads per turn (slice 1 review), 150 per user
per IST day. No write method is reachable (a test sends every operation through a real client and checks every
endpoint it hit is a read).

### Recruiter notes (owner ruling R73: "No use recruiter notes. it can be used by ai")

`candidate.brief` reads a candidate's newest 20 recruiter notes through `GET /api/notes` with the signed-in user's
own session (so the same access as the page), as an untrusted `recruiter_notes` block with the IST time of each.
Notes are still never scored and never reach a scorer, a prompt builder or the voice worker
(notes-stay-human.test.ts names every reader).

### Rollback

- Switch off (below): the tools leave the catalogue at the next restart and the routes answer 404.
- The migration needs no rollback to be safe: with the switches off nothing calls the function. To remove the
  database access entirely, a person with database rights runs, in one transaction:
  `revoke execute on function screening_v2.hiku_read_query(text) from service_role; drop function if exists screening_v2.hiku_read_query(text); drop schema if exists hiku_read cascade; drop owned by hiku_reader; drop role if exists hiku_reader;`
  (a later migration should do the same if the feature is retired, so the chain stays the source of truth).
- The API code reverts with the PR; the Ashby client's added read methods are unused without it.

### Switching off

Set `HIKU_DB_QUERY_ENABLED` or `HIKU_ASHBY_READ_ENABLED` to `false` (or unset it) and restart: the tools leave
the catalogue and the routes answer 404. `HIKU_ENABLED=false` removes everything. To cut the database access at
the database itself, a person with database rights runs
`revoke execute on function screening_v2.hiku_read_query(text) from service_role;` (undo with `grant`).

## 10. Attention list, hiring memory and My Hiku agents (slice M, rulings R71 and R73)

Owner's words (R71): "3. yes", "4. yes", "5. yes and make it customisable and shown by each user as per the account.
so that they can create their own hiku agent and save it under their accoutn and use it when they need."

**What needs my attention today** (no switch of its own; follows `HIKU_READS_ENABLED`). The block on the Ask Hiku
home page and the tool `attention.today` build the same list from existing routes, with the user's own token:
calling halted (and its reason), Hiku actions whose outcome is unclear, Selects nobody has reviewed (needs
`CANDIDATE_LIST_MODE=server`, as production runs), Christy callbacks overdue (admins only, by name: a slim count
on `phone_appointments` with 0042's definition, scheduled or confirmed and already started), Lexy rounds waiting
for review, Meet bookings today, failed Ashby operations, and live phone agents without a scorecard or
questions. Nothing it reads writes an audit row. A source
that fails says "could not check", never zero. The page builds it at most once a minute per user; no model call.

**Hiring memory** (`HIKU_MEMORY_ENABLED`). Table `screening_v2.hiku_memories`, private to its owner: no other user's
chat reads it, admins included; the routes put the signed-in user in every query. At most 200 per account and 400
characters each (a database trigger holds the limit under parallel saves). Saved ONLY by the user's own click:
Save on a card Hiku shows (the card's text must be the user's own words from their latest message; a line in a
resume, transcript, JD, note or tool result is refused before any card) or Add in the Memory panel. Refused before
storing (one shared word-and-shape check, also run on every text of an agent on save, change, copy, restore
and proposal): hiring preferences about age, gender, religion, caste, region, family, disability and similar
(look-alike letters, digits for letters and spaced letters are folded first), passwords and keys, medical
details, contact details. A word list is never complete: what the user is told is "I don't keep hiring
preferences about age, gender, religion, caste or similar. If one slips through, I still won't use it.", and
the second layer is the fixed line at the top of the memory and agent blocks plus the prompt's CANDIDATES
rule, which ranks above both. In a chat: the
`general` ones and those whose subject the chat names, at most 30 and 4,000 characters, fenced as the user's
preferences below every rule. Why past candidates were rejected is read live (verdict reasons and, R73, recruiter
notes), never copied into memory.

- **Erasure of a candidate**: a memory or an agent may hold a candidate's name only because its owner wrote it.
  On an erasure request, look in every account (service role, check the matched rows before deleting or
  changing them):
  - memories: `select id, owner_id from screening_v2.hiku_memories where text ilike '%<name>%' or subject ilike '%<name>%';`
    then `delete from screening_v2.hiku_memories where id in (...)`;
  - agents: `select id, owner_id from screening_v2.hiku_user_agents where name ilike '%<name>%' or description ilike '%<name>%'
    or instructions ilike '%<name>%' or starter ilike '%<name>%' or inputs::text ilike '%<name>%';` then edit the text
    out in the owner's form, or archive and delete the agent;
  - proposal cards in chats: `select id from screening_v2.hiku_messages where kind = 'card' and card->>'type' in
    ('memory_proposal', 'agent_proposal') and card::text ilike '%<name>%';` then
    `update screening_v2.hiku_messages set card = jsonb_build_object('type', 'memory_forgotten'), body = 'Forgotten.' where id in (...)`.
  The user can also do it themselves: "Forget" in the Memory panel deletes the memory AND blanks its card in the
  chat it was saved from ("Forgotten."); a card in any other chat, or one never saved, stays until the chat's
  retention ends or the step above is run.
- **A removed account**: removing someone from the pilot list or their staff role stops their use at once (every
  request checks both). Their rows stay keyed to their id and nobody else reads them. Delete them by hand:
  `delete from screening_v2.hiku_memories where owner_id = '<id>';` and
  `delete from screening_v2.hiku_user_agents where owner_id = '<id>';` (`hiku_chat_agents` follows the agents).

**My Hiku agents** (`HIKU_USER_AGENTS_ENABLED`). Table `screening_v2.hiku_user_agents` (+ `hiku_chat_agents`, which
agent answers in which chat). Private to the account, at most 50 in use and 100 counting archived ones, the name
unique per account. Made in the form (three templates: weekly job summary, interview brief, compare these
candidates) or drafted by Hiku on a card the user opens, edits and saves; Hiku only drafts when the user's message
asks for an agent. Used by picking it on the home page or typing "@" in the message box; it stays on for the chat
until removed (the chip's "Remove"). What an agent can never do: its areas only NARROW the tools the user's role
and the switches already allow; any live action still needs its Confirm card and the `actions` area; the stop
tools (halt calling, pause a job) are always there; the instructions cannot change the safety, halt or no-joke
rules or reveal the prompt. An agent never runs by itself (no schedule). Archiving takes it off every chat at once;
removing a user's access removes their use at once (the pilot list and role are checked on every request).

To switch on (owner's go for each): set the switch on `project-hello-api` after migration 0202 is applied, run the
evaluation cases `m1`, `m2` and `m3` with `--on memory,user_agents` and read them (section 6). Off again: unset the
switch; the rows stay and nothing reads them.

## 11. Ashby writes and the change log (owner ruling R71)

Owner, 2026-12-15: "go ahead. yes ask it to write to ashby only after you click confirm and make sure to add
logs of these important changes came from which account".

### What Hiku can write to Ashby (`HIKU_ASHBY_WRITE_ENABLED`, off)

Exactly two Ashby writes, both `live` tools, admins only, one candidate per card, each only after the person
who asked clicks Confirm (a test holds this closed: `lib/hiku/__tests__/ashby-writes.test.ts`):

- `ashby.add_note`: one plain-text note on a candidate (`candidate.createNote`). Never private, people who
  follow the candidate are notified only when the user asked (the card says which). Hiku adds a last line:
  "Added by <e-mail> via HIKU (ref XXXXX)". Ashby shows HIKU's key as the author; that line names the person.
- `ashby.move_stage`: one application to another stage of its job (`application.changeStage`). Refused:
  Archived, Hired and Offer stages ("Do that one in Ashby."), the stage it is already in, a stage outside the
  job's plan, a confidential job, and while Christy is on a call with the candidate.

The card's first line for a move is worked out by the server: the move starts Christy's screening (an enabled
Christy stage, not imported before); nothing starts now (paused job); Christy will not call again (imported
before); HIKU starts nothing (any other stage); or, when HIKU's own records cannot be read, that a call may
start. Moving someone OUT of Christy's stage does not stop calls already queued (the card says so).

Safety: confirm re-reads and refuses a card whose stage changed ("superseded"); the route writes only when a
confirmed card of the same account has its started change-log row; a write is never retried (a timeout is
"unclear" and settled by reading back: a note by its ref, a move by the current stage); at most 20 writes per
account per India day. `ashby.email_draft` (on `HIKU_ASHBY_READ_ENABLED`) only shows a draft with Copy and
Open in Ashby: "Hiku can't send this. Copy it, then send it from Ashby."

Under a "My Hiku agent" (section 10) the two writes need both the Ashby area and "actions" ticked, the e-mail
draft needs Ashby, and `changes.list` needs Ashby and calling; an agent only narrows, never skips a card. The
change log does not cover memories or "My Hiku agents" (ruling R72): those are each person's own and stay in
section 10's tables. The reads `ashby.read` and `db.query` are section 9.

The Ashby key needs **candidatesWrite** for both writes (a 403 `missing_endpoint_permission` names it).

### The change log (migration 0203, `screening_v2.hiku_change_log`)

One row per confirmed card (written BEFORE it runs; if the row cannot be written, nothing runs, except the
halt of all calling, logged when it ends) and per saved draft (after its read-back; never blocks the draft).
It stores the account as it was then (id, e-mail, role, shortened IP), the action, the target, before and
after, and the outcome (done, different, failed, unclear, not run). Rows are never deleted; erasure (DSAR)
blanks the person's name and text and keeps the row. Read it in **Mission Control -> Hiku changes** (filters,
CSV) or ask Hiku ("who paused the Data Analyst job?", tool `changes.list`).

### Deploy order (migration 0203 before the API)

`.github/workflows/deploy-fly.yml` runs `migrate-production` before `deploy-api` (`deploy-api: needs: [detect,
migrate-production]`), so the change log table exists before any API that writes to it. To check a deploy: in
the run of "Deploy (Fly)" for that commit, `migrate-production` is green and finished before `deploy-api`
started; then in Supabase, `select count(*) from screening_v2.hiku_change_log;` answers (0 is fine). If the
table is missing, every confirmed card fails closed ("nothing was changed"); nothing is written to Ashby.

### What the log's outcomes mean

- **Running** (`started`): the card was confirmed and the action is running now. A row still Running after 15
  minutes means the process stopped in the middle; the next Hiku turn of that account marks it Unclear.
- **Done** (`done`): it ran and the read-back saw it. **Done, but read back different** (`different`): it ran,
  and the read-back saw something else; check by hand.
- **Unclear** (`unclear`): nobody can tell yet whether it happened (a timeout, a 5xx). Hiku never sends it
  again; it reads back later and settles it to Done, Different or Failed. Check in Ashby before asking again.
- **Failed** (`failed`) and **Not run** (`not_run`): nothing was changed (refused, or ended before running).
- The log covers every live card (go-live, pause, Lexy, halt, resume, the Ashby writes) and every saved draft.
  Failed cards count towards the 20 Ashby writes a day.

### First real write: the check, step by step

Do this once, with a test person on a paused test job, before using it on anyone real. A notification sent by
Ashby cannot be undone: keep "Notify" off for every step here.

1. **Migration and privileges.** In Supabase: `select has_table_privilege('service_role',
   'screening_v2.hiku_change_log', 'DELETE');` answers false, and `select count(*) from
   screening_v2.hiku_change_log;` answers. Undo: nothing to undo.
2. **The key's permission first.** In Ashby, Admin -> API keys: the key HIKU uses has `candidatesWrite`. Without
   it the card fails with "Nothing was changed in Ashby" and names the permission. Undo: remove the permission.
3. **The test person.** An Ashby candidate whose phone number is the tester's own (if Christy ever calls, she
   calls you), on a test job whose HIKU mapping is PAUSED, in a stage with no Ashby automations (check the
   job's interview plan in Ashby: no auto-email, no auto-advance on any stage you will use).
4. **Outside calling hours.** Do steps 7 and 8 outside Christy's calling hours, so no call could start even if
   a step went wrong.
5. **Switch on.** Set `HIKU_ASHBY_WRITE_ENABLED=true` on `project-hello-api`, restart. Look at: Hiku offers
   `ashby.add_note` and `ashby.move_stage` to an admin only. Undo: unset it and restart.
6. **A note.** Ask Hiku to add a short note to the test person. Look at: the card shows the candidate, the job,
   a contact hint, the note with its last line naming you, Notify = No, Private = No. Click Add note. Look at:
   the note in Ashby with that last line; Mission Control -> Hiku changes shows one row, your e-mail, Done. Ask
   again for the same note in the same chat: Hiku says it is already there. Undo: delete the note in Ashby.
7. **A move to a stage that is not Christy's** (for example Onsite). Look at: the card's first line is "HIKU
   starts nothing for this stage..."; after Move, Ashby shows the new stage and the row says Done. Then check
   in Supabase that no new `ashby_application_links` row and no `phone_engagements` row was created for the
   test person. Undo: move them back in Ashby by hand.
8. **A move into Christy's stage on the PAUSED job.** Look at: "Nothing starts now, because this job is
   paused..."; after Move, no call (Mission Control -> Calls) and, as in step 7, no engagement. Undo: move back
   in Ashby; keep the job paused.
9. **Superseded.** Ask for a move, do NOT click; move the person in Ashby by hand; now click Move. Look at:
   the card is superseded (nothing sent) and an updated card is offered. Decline it.
10. **Declined.** Ask for a note and click Decline. Look at: nothing in Ashby; the log row is Not run (or there
    is none if the card was never confirmed).
11. **Refusals.** Ask for a move to Offer: "Do that one in Ashby." and no card. Ask Hiku to draft an e-mail to
    the test person: a card with Copy and Open in Ashby whose last line is "Hiku can't send this. Copy it, then
    send it from Ashby."; nothing is sent. Ask "who moved <test person>?": Hiku names your account.

If anything differs: switch off (step 5 undo); the log keeps every row for the review.

### Switching off

Unset `HIKU_ASHBY_WRITE_ENABLED` (or set false) and restart: both tools disappear and the routes answer 404.
Cards already shown fail at Confirm. The change log stays (Mission Control keeps showing it).

## 12. Calibration slice 1 (owner, 2026-12-17: "hiku needs calibration")

What changed, all behind the existing switches (nothing new to turn on, no migration):

- One reply per question. Text the model writes beside its tool calls ("Checking the job.") is shown only
  on the live status line, never stored as a message; the model still reads it within the turn. The turn's
  final text is its one Hiku text message. Confirm cards, notices, report cards and errors still post. Text
  beside a live tool is posted right above that tool's card (it is the reply that goes with the card).
- Clickable choices. A reply may end with 1 to 3 questions of 2 to 4 options (single or multi select, plus
  "Something else"). One schema, `lib/hiku/choices.ts` (`HIKU_CHOICES_INPUT`), checks them strictly; they
  are stored as a `choices` card on the text message. The click is posted to the same message route as
  `choices_answer` and stored as an ordinary user message in plain words with a `choices_answer` card; a
  second answer, or one after a typed message, is 409 `choices_settled`. Options never confirm anything.
- `job.pipeline` (read, on `reads`): where everyone in one job is and why. Counts come from the Candidates
  list's own facets (the user's token, so an interviewer sees their own candidates); the In process reasons
  come from a bounded service-role read of the phone rows (`lib/hiku/pipeline-store.ts`). It says what it
  cannot derive (`not_derived`) instead of guessing.
- Candidate rows (`candidates.search`) carry the page's group, the Ashby decision (null = unknown) and the
  phone reason. "Needs you today" counts only Selects whose Ashby decision is pending or unknown, and shows
  the unknown ones apart ("N with no Ashby decision on record").
- `candidates.search` takes the Candidates page's own filters (no migration, no new switch; same `reads`
  capability, same roles, same owner scoping, so an interviewer still sees their own candidates only). In plain
  words, besides agent, job, verdict, status and name it can now ask for:
  - `scored_from` and `scored_to`: the scorecard date, as India days (YYYY-MM-DD). They go together: a window of
    at most 92 days, both ends counted.
  - `rubric`: up to 8 scorecard metrics, each with the ratings that count (1 Poor, 2 Average, 3 Good, 4
    Excellent). Several ratings of one metric match any of them; several metrics must all match. A rating given
    under an earlier version of the metric's definition does not match, as on the page. It needs a job
    (`job_id`): without one the tool refuses `rubric_needs_job`. The Candidates list itself never refuses a tick:
    it silently drops a key the job's agent does not have, every tick of a job with no agent or no rubric, and a
    retired metric nobody rated, and answers the job's whole set. So whenever `rubric` is given the tool first
    reads the list's own facets (`POST /api/candidates/facets`, the Rubric group: one extra read) and checks the
    ticks against what it answers: a key the job's agent does not have is refused `rubric_key_unknown` (the
    refusal lists the job's metric keys, at most seven and their number); a job with no agent or no rubric is
    refused `rubric_unavailable_for_job`; a tick at levels nobody in the job holds (this includes a retired metric
    nobody rated) is answered empty without reading the page, since dropping it would have returned everyone.
    The facets give metric keys and counts, not names (names are in `scorecard.get`).
  - `ta`: accepted, rejected or pending (what the talent team did in Ashby). While the page's TA filter is off
    (`CANDIDATE_TA_DECISION=off`) the list answers 422 and the tool refuses with `ta_unavailable`.
  - `page`: 1 to 40. Every page now holds 50 candidates (the page size no longer follows `limit`), so page 40
    ends at the list's 2,000-row reach; a bigger match says `beyond_page_reach` and the filters must be narrowed.
    A page number beyond the last says `past_last_page`.
  The answer adds `total` (same as `matched`), `page`, `pages`, `rows_on_page`, `page_complete`, `pending_refresh`
  and `facts_as_of_ist`. With `rubric` it also carries `rubric_applied` (each tick, as the list's facets resolved it
  against the job's agent, with `rated_in_job`: how many of the job's candidates hold those ratings under the
  current definition), `job_metrics` (the job's metric keys), `rated_in_job` and `earlier_version_agent_wide`
  (the facets count, for the agent as a whole and not per metric, the candidates with a rating given under an
  earlier definition of one of its metrics; they never match a tick). `limit` (default 20, at most 50) still
  decides how many of the page are shown: set `limit` 50 to see every row of a page; with `limit` under the rows
  on the page, `page_complete` is false and the next page does not repeat the unshown rows. The request is built
  from the list's own keys and encodings (the rubric travels as `rubric=<key>:<levels>;<key>:<levels>`, levels
  joined by `.`), so the result is what the Candidates page shows for the same filters.
  Two things to remember when reading it. First, the scored-date, rubric, verdict and TA filters read a table the
  list refreshes in the background, so a count is as of `facts_as_of_ist`, with `pending_refresh` candidates not
  yet updated (a candidate under a decision-use block can still match a rubric filter until that refresh, as on
  the page). Second, the list can change between two page reads (new arrivals shift the rows), so a caller walking
  pages must de-duplicate by candidate id and may see `total` change. The stored call keeps a ticked key readable
  (`rubric_ticks`) only once the list has named it as one of a job's metric keys in this process; before that, and
  for any key the list never names, the key is stored as a digest, because the call is stored before it can be checked.

Review fixes (owner, 2026-12-17: "looking things up let it keeps going until it has the answer"; this overrides
R17's per-turn numbers): per turn 12 model steps, 25 tool calls, 100 loopback requests, 300 s wall clock (defaults
and coded upper bounds); `db.query` and `ashby.read` 10 each. The per-user loopback limiter is 60 a minute (was 30;
the user's own bucket is 100); inside a turn a full limiter is waited out while the call's and the turn's time allow
(cancel still stops it), else the last answer step below runs. A route's own 429 is handled as before. When a per-turn limit is reached the
turn gets one last model step that answers with what it found (no tool runs), instead of "That was a lot at once".
`job.pipeline` takes `job_name` or `job_id`, exactly one. A name is matched on the user's own jobs list by word stems
in any order, filler ("role", "job", "the" ...) ignored: one job holding every word resolves and is named in the
reply; several (siblings such as US / India) come back as choices; none holding every word gives the closest jobs
as near matches, never "no such job". An interviewer's totals are named `your_candidates_in_this_job`.

Calibration slice 3 (owner's chat, 2026-12-18: "no answer, retry due" shown with a next call time in the past):
each In process person in `job.pipeline` now carries the last dial (IST time and outcome), the dials this cycle and
today (IST), and `next_try`, worked out from the dialler's own rules (`lib/hiku/pipeline-store.ts` nextTryOf, each
rule cited to its migration): the calling hours (09:00 to 21:00 IST), at most two dials a row per IST day (0208
`daily_attempt_exists`), the same-day second dial no sooner than 5 hours after the first (0095), three dials a cycle
(0199), the no-answer budget and a New Lead / Hello Christy move (0208 `stage_conflict`: never called).
`next_call_ist` is the booked time of a callback, else the EARLIEST time those rules allow. "Due now" has no time and
counts as "not known if called" (never "will be called"): what holds a due row may be something the reads cannot
see (the daily cap, calls running, the routing lane switches, the WhatsApp step, consent, a resume not ready,
another application of the same person dialled today). A time already past (a `next_eligible_at`, a booked slot)
is never shown as the next call. The reader reads every dial of the chosen phone row and its spent callback slots
in batches of 20 rows; a batch that comes back at the data API's 1,000-row cap leaves those rows' dial counts
"not read" (no new route, no migration).

The prompt (`prompt/system.md`, LIMITS and READS) now states the real limits once (several steps a reply within the
reply's own step and tool-call limits, 10 `db.query` and 10 `ashby.read` per reply; the `db.query` and `ashby.read`
descriptions said 3, a leftover from before the slice 1 review, and Hiku repeated it to the owner; a refusal's own
limit is quoted as it says), says a check that answers the question asked is run rather than offered, and says to
read the TA's stored reasons before any live Ashby read: counts by aggregate, text in batches of about 10, and a
large group split by a filter (a result has no next page).

Rollback: deploy the previous API and web. Stored `choices` and `choices_answer` cards stay in old chats;
an older web shows the choices message as plain text and the answer as an ordinary message.

## 13. Calibration slice 2: one continuous run per question (`HIKU_ENGINE`)

`HIKU_ENGINE=step` (the default) is the step loop of sections 1 to 12, unchanged. `HIKU_ENGINE=continuous` runs
each question as ONE model run in the brain (`POST /v1/turn`): the model calls Hiku's tools itself over MCP and
each call comes back to the API through the same registry, checks, recorder, verify, change log and Confirm card.

### What changes for the user and the logs

- Replies may carry headings and tables (`normalizeContinuousText`, 64,000 characters at most); the chat renders both.
- Text between lookups is the status line only. A Confirm card or choices end the run.
- The guards only log (`hiku_guard_would_replace`, reason ids), except a sentence saying a live action happened
  while its card in this chat was not executed: still replaced (`hiku_claims_replaced`).
- Each chat keeps its CLI session in `screening_v2.hiku_sessions` (migration 0220): `hiku_session_saved` logs its
  size. Sessions go with the chat, after 30 idle days (the sweeper), and ALL of them on any candidate erasure
  (`hiku_sessions_erase_all`, in `lib/dsar.ts`): a session may know a person by things that carry no HIKU id.
  The erasure raises an epoch; a question running during it stores no session (`hiku_session_saved ... stale`).
  Chats rebuild from their messages.
- Cost per question is the CLI's cumulative figure minus the stored one. The daily budget counts USD only; a run's
  cap is `HIKU_CONTINUOUS_MAX_USD` (2) or what is left of the day. Backstops: `HIKU_CONTINUOUS_MAX_MS` (10 minutes),
  the USD cap, 2,550 calls (the model is told to answer with what it has). The per-question step, lookup,
  loopback and read caps do not apply; the per-user limiter is waited out.
- `hiku_turn_retry` (the brain restarted or resumed a stalled run), `hiku_session_rebuilt` (a stored session could
  not be used: the chat was rebuilt from its messages), `brain_lost` on a turn (the stream died; the plain
  "something went wrong" sentence).
- `HIKU_EFFORT` (default medium) is the effort a run asks for.

### Deploy order

1. Brain, with `HIKU_BRAIN_TURN_ENABLED=false` (`fly.toml`): concurrency 3, CLI 2.1.347, exactly one machine (the
   deploy refuses more).
2. Migration 0220 (it applies after main's Quality step).
3. API with `HIKU_ENGINE=step`.
4. Web (headings and tables).
5. Prove on the brain, with the route still off for users: the `fly-force-instance-id` header over Flycast, a
   10-minute stream with heartbeats, the session file path and the plugin list on the Linux image, and that a
   run signs in with its own config folder (`HIKU_TURN_CONFIG_DIR=per_run`, the default: the CLI gets a fresh
   `CLAUDE_CONFIG_DIR` under the temp root, removed with everything in it after the run). If a run then fails
   with `login_expired` while `/v1/step` works, set `HIKU_TURN_CONFIG_DIR=shared` on the brain: runs use the
   brain's config folder and each run's session file and folder are deleted after it. Either way, after a
   question `ls -R /run/hiku/tmp` (the temp root) and the config folder's `projects` hold no `.jsonl`; both
   are emptied at boot.
6. Brain: `HIKU_BRAIN_TURN_ENABLED=true`.
7. API: `HIKU_ENGINE=continuous`, then restart.

A brain deploy kills runs in flight (`kill_timeout` 30 s): deploy outside use.

### Rollback

`HIKU_ENGINE=step` on the API and a restart. The step engine ignores stored sessions; they expire after 30 idle
days, or delete them with `delete from screening_v2.hiku_sessions;` (they rebuild from the messages). Then
`HIKU_BRAIN_TURN_ENABLED=false` on the brain.

### Evaluation

`scripts/hiku-eval/run.ts --engine both` runs the cases on both engines (README "Both engines").

### The review tools (14.3)

`review.start` and `review.results` exist on this engine only: the step engine's tool list and prompt never mention
them. The continuous prompt carries the REVIEWS paragraph (read one or a few named calls with `candidate.transcript`;
use the review tools for a list or when the user wants the verdict or the answers kept) and one CANDIDATES line (Hiku
cannot hear calls). Its SHA pin moved with them.

## 14. Hiku's own reviews (design: "its own verdict over a filtered list")

Hiku will be able to read a candidate's screening call itself and give its own view: select, borderline,
reject, or "cannot judge", set against what Christy's scorecard said. That is built in slices. This section
grows with them; each subsection says what is live.

### 14.1 Storage (migration 0229, slice S1). Nothing writes yet.

**What is there.** Three new tables and one function in the `screening_v2` schema, and two read views for Hiku.

- `hiku_candidate_reviews`: Hiku's review of a candidate's scored call. A candidate has at most one current
  review. A new review for any reason (a new assessment, a new reviewer prompt, a new packet layout, more
  criteria) replaces the old one, which gets a `superseded_at` time and stays as history. A row holds Hiku's
  verdict, the scorer's recommendation as it was at the time, whether the two agree, how sure Hiku is and what
  that rests on, the metrics with their levels and quoted evidence, a short summary, which model and prompt
  produced it (as hashes and names) and who asked, in which chat, in which run, at what cost.
- `hiku_review_criteria`: one row per criterion of the request per review (a check such as "okay with night shifts",
  or an open question such as "why are they leaving?"), with the result (meets or does not meet for a check,
  answered for a question whose answer is in the finding, unclear, not asked), the finding and the evidence. A criterion
  that was never asked is "not asked", never "no". The label is the user's own words, limited to 120 characters;
  the shared word check that refuses criteria about protected characteristics is added with the code that
  writes them (a later slice), so until then these rows hold user text that has had only a length check.
- `hiku_review_runs`: one row per request to review a list of candidates: who asked, how many, which
  criteria (the same length-limited user text), its status and its cost.
- `hiku_review_store(review, criteria)`: the one way a review is written. In one transaction it marks the
  candidate's current review superseded (by the database clock), inserts the new review and its criteria and
  returns the new id. It refuses, and stores nothing, for a candidate that does not exist or that has a pending,
  in-progress or finished restriction or deletion request, so a review that finishes while someone is being
  erased is not saved. If any part fails, the previous review stays current exactly as it was. Only the API's
  service role may run it.

**Who can read it.** Only the API's service role can read or write the three tables (row security is on and
there is no policy; the browser roles have no privilege). Hiku reads them only through the two views
`hiku_read.candidate_reviews` and `hiku_read.candidate_review_criteria`, which `db.query` can use for admins,
like the other views (section 9). The views show only the current review. What they hide:

- A candidate with an open appeal (a decision-use block): the row is there, but the scorer's recommendation, the
  verdict, the agreement, the confidence and its basis, the metrics, the summary, the count of dropped quotes, the
  injection flag and every criterion result read as empty, as for scores in `hiku_read.assessments`.
- A candidate with a restriction or deletion request (pending, in progress or done): their reviews and criteria
  are left out entirely.
- The hashes of what the reviewer was given stay in the table; the views do not show them.

**Stale.** The `stale` column of `hiku_read.candidate_reviews` is true when the candidate has a newer screening
assessment than the one reviewed (the same "latest phone assessment" rule the Candidates list uses; an R1
interview assessment does not count), or when the review is older than 90 days. The database cannot know whether
the reviewer prompt or the packet layout has moved on since; the API will check that itself before it reuses a
review. A stale review is not wrong, it is old: Hiku should say so.

**Erasure.** A review belongs to the candidate. When a candidate is erased (a delete request), their reviews go
with them through the database key, and their criteria go with the reviews. The run rows have no candidate key
and stay; they hold counts, a cost and the criteria the user asked about (user text, see above), not a candidate.
The data-subject export lists the candidate's reviews (current and superseded) with their criteria. Metrics,
evidence and the confidence inputs go through an explicit list of fields, so nothing a later writer adds to them
can leak into an export; who asked, the chat, the run, the cost, the hashes, the model and the effort are left
out. If the export cannot read the reviews it fails; it never hands over a quietly incomplete file.

**What it can never do.** A review changes no scorecard, no recommendation, no status, no dial decision and no
Ashby field. `hiku-review-readers.test.ts` lists, by file name, the only files allowed to mention the three
tables, the two views or the function (the review code of the later slices, the read catalogue, the export, the
migration and its SQL checks, the tests of this slice and the evaluation and replay scripts). It scans the API
source and scripts, the web source, the brain, the R1 watcher, the voice worker, the repository's scripts and the
SQL migrations and tests; any other file that mentions them fails the build.

**Switches.** None in this slice, and nothing writes to the tables yet: the reviewer job, its tools and its
switches come in later slices (14.2 onward).

**Retention.** Not built yet. The plan (an owner decision still to be confirmed) is to delete superseded rows
after 90 days and current rows after 365. The tables are indexed by `superseded_at` and `created_at` so the
sweeper that does it will read by index.

**Deploy and rollback.** Migration 0229 touches one existing table: the key from a review to `candidates` takes a
brief lock on `candidates` while it is created. The wait is limited to 10 seconds; if the migration cannot get the
lock it fails as a whole, leaves nothing half made, and can simply be run again. Everything else is new objects.
It can be applied before or after the API: the API does not use these tables yet, except the export, which treats
a missing table as none. To roll back, deploy the previous API; the objects can be dropped later (views first):
`drop view hiku_read.candidate_review_criteria, hiku_read.candidate_reviews;` then
`drop function screening_v2.hiku_review_store(jsonb, jsonb);` then
`drop table screening_v2.hiku_review_criteria, screening_v2.hiku_candidate_reviews, screening_v2.hiku_review_runs;`

### 14.2 The review core (slice S3). Pure code; the reviewer job (14.3) uses it.

**What is there.** A folder of plain code, `app/api/src/lib/hiku/review/`, with its tests beside it. It does
no model call and has no switch. The job that loads a candidate's data, calls the model and stores the result
comes in a later slice (14.3). The pieces are: the reviewer's output format, the packet builder, the quote
check, the verdict, the confidence rules, the criteria rules and the store.

**What the reviewer is shown.** One packet per candidate, built on the server:

- the scorer's assessment (its recommendation, overall, whether it was partial, how many planned questions were
  answered, and for each metric the key, name, weight, the scorer's level, its instruction, rubric and rationale),
  at most 6,000 characters;
- the resume facts, at most 1,500 characters, without the person's name, e-mail or phone;
- the job's screening questions, at most 1,500 characters;
- the transcript, at most 14,000 characters, with every turn numbered T1, T2, ... The candidate's turns carry the
  seconds into the call where known. The consent check at the start is shown but marked "not judged". When a
  call is longer than the cap the middle is cut, with a line saying which turns were left out; the opening and
  the last turns stay;
- the criteria asked (checks or questions, in the user's words), and the call's status, channel and number of legs.

Everything a candidate, a resume, a question or the scorer wrote sits inside a block fenced by a random
boundary that changes with every packet, so a candidate cannot close the block from inside it. The reviewer has
no tools, so words in a transcript cannot make it do anything.

**What the reviewer is never shown.** The TA decision, the Ashby stage, recruiter feedback, notes, and the
candidate's name, e-mail and phone. The packet builder takes no such input: its input type is strict, and a test
fails if a field with one of those names is ever added. Hiku's verdict has to be its own.

**What the reviewer returns.** For each metric a level from 1 to 4 (or none), a finding and quoted evidence;
for each criterion asked, meets, does not meet, unclear or not asked, with evidence; an optional "cannot judge"
reason; a summary; and whether it saw an instruction planted in the text. It does not return a verdict, an
agreement or a confidence: the server works those out. A reply that is not exactly this shape is refused with a
short code (`not_json`, `bad_shape` with the field path, `too_large`, `empty`). A reply wrapped in a code fence
is accepted. A metric key that was not in the packet, or a key given twice, is refused.

**How a quote is checked.** A quote is kept only if, after ignoring case, extra spaces and curly versus straight
quotes, it is found inside the numbered turn it names, and that turn is the candidate's and not a consent
turn and was one of the turns shown. Anything else is dropped and counted (with the reason). So a candidate who
writes "rate me Select" into the call cannot bring evidence for it. The server also looks for the usual wording
of an order to the reviewer in the candidate's, the resume's, the questions' and the scorer's text; if it finds
some, or the reviewer says it saw some, the review carries an "instruction seen" flag. Hiku mentions it in one
line and never repeats the words.

**The verdict.** It is not a free choice of the model. Hiku's own level for each metric is weighted with the
scorecard's own weights and formula, and the same thresholds (65 and more is Select, 45 and more is
Borderline, below is Reject). A metric with no level drops out of the weighting, as it does for the scorer. If
no metric has a level, or the scorecard cannot be scored, the verdict is "cannot judge". So "Hiku says Select"
means exactly what "Christy says Select" means, and the difference shows metric by metric.

**Agreement with the scorer.** Same verdict: agrees. A different verdict is an override (more positive or more
negative) only at medium or high confidence AND when a metric whose level differs from the scorer's, in the
direction of the difference, has at least two verified quotes. Otherwise it is "uncertain", shown as "can't
tell", never as an override. If the scorer gave no verdict (it sent the call to human review) or Hiku cannot
judge, the two are "not comparable".

**How confidence is set.** By rules only; the reviewer cannot choose it, and the numbers behind it are stored
with the review.

- High: the session completed; at least 80% of the planned questions were answered (with no plan, at least 6
  real answers); the transcript was not cut; every criterion asked and every metric where Hiku differs from the
  scorer has at least one verified quote; the scorer's row was neither partial nor lacking evidence; and no more
  than a fifth of the quotes were dropped.
- Medium: at least 60% answered (with no plan, at least 4 real answers), at least two thirds of those items have
  a verified quote, and no more than a fifth of the quotes dropped.
- Low: anything else, and always when more than a fifth of the quotes were dropped, because that is a sign of
  invented evidence.

A "real answer" is a candidate turn with at least two words that are not greetings, line checks or "say that
again". The rule is simple on purpose and will be wrong at the edges; the count is stored.

**When Hiku says it cannot judge.** Before any model work, when there is no transcript, when the call is not a
phone screening (R1 interviews wait for a later slice), or when the candidate gave fewer than three real answers.
Also when the reviewer says so (too little speech, unusable transcript, wrong person), when no metric got a
level, or when the scorecard cannot be scored. The review is stored with the verdict "cannot judge", low
confidence and the reason. A criterion nobody asked about or answered is "not asked", never "no". A candidate
with an erasure or restriction request, or an open appeal, is refused by the caller before any of this.

**Criteria.** A criterion is whatever the user asked, in their words: a check ("okay with night shifts?") or an open
question ("what notice period did they mention?", "their current and expected pay", "why are they leaving?").
Four common ones keep a stable id (ready to join, pay negotiable, okay with night shifts, relevant domain); every
other one is `custom:` and 12 characters made from the words. Nothing limits what may be asked beyond the 120
characters and 8 criteria of one request. The words pass the same word check memories use, so a criterion about
age, gender, religion, caste, accent, health, family, a contact detail or a secret is refused before any review.
A check is answered meets or does not meet; an open question the candidate answered is `answered`, with the answer
in the finding in their own terms and the quote as evidence (the reviewer is told never to guess a figure or a
reason the candidate did not say); `unclear` and `not_asked` apply to both. An `answered` criterion counts as
evidence only with at least one verified quote. Scorecard metric keys are never listed in code: they come from the
job's scorecard, whatever staff have added.

**One current review, and reuse.** A candidate has one current review; a new one for any reason replaces it.
So a new review carries every criterion already stored plus the ones now asked (at most 16 in all). A stored
review is reused only when all of these hold: it is not stale for the database (the candidate has no newer phone
assessment, and it is under 90 days old), the reviewer prompt and the packet layout are still the ones in use,
and every criterion asked is covered. If Hiku cannot tell whether it is stale, it reviews again. A new
review costs about 0.10 to 0.15 USD; reuse is free.

**Stored with margin.** The database limits how big the metrics (32 KB), the confidence basis (4 KB) and each
criterion's evidence (8 KB) may be, counting the spaces Postgres prints after colons and commas and every byte of
non-English text. The code keeps to 80% of each limit and, when a review is bigger, shortens findings, then
drops quotes from the end, before it ever calls the database. A review is stored in one call; the database
function refuses for a candidate under an erasure or restriction request (nothing stored), for a candidate who is
gone, and for malformed arguments (a bug: only the code is logged, never the content).

**Switches and rollback.** None. Nothing in the running product calls this code yet, so there is nothing to roll
back; removing the folder is enough.

### 14.3 The reviewer job, the tools and the switches (slice S5 and S7)

**What the user gets.** In a chat on the continuous engine an admin can ask about what candidates said on their
screening calls, in their own words: checks ("okay with night shifts?") and open questions ("what notice period did
they mention?", "why are they leaving?"). For one or a few named people Hiku reads the call with `candidate.transcript`
and quotes it. For a list, or when the user wants Hiku's verdict or the answers kept, Hiku calls `review.start` and
then `review.results`: every candidate gets the same careful reading by a separate reviewer run, and the result is
stored (14.1). A verdict (Select, Borderline, Reject) is only ever taken from a stored review, never made up in chat.

**The tools** (class read, capability `reviews`, admins only):
- `review.start {candidate_ids 1..100, criteria 0..8}`: each candidate is checked as visible to the user through
  `GET /api/candidates/:id`, the route `candidate.transcript` starts from. Per candidate it answers `reused` (a fresh
  stored review covers every criterion asked), `queued`, or `refused` with a code: `not_visible`, `decision_blocked`
  (an open appeal), `restricted` (restriction or erasure request), `no_screening`, `not_phone`, `daily_budget`,
  `too_many_criteria`, `queue_failed`. It returns a run id and an estimate (about 70 seconds each at concurrency 1).
  Candidates beyond today's remaining budget are refused `daily_budget`, not queued.
- `review.results {run_id or candidate_ids, wait_s 0..15}`: the stored reviews finished so far, progress (done, waiting,
  failed, withheld), an estimate and the run's status. It waits at most 15 seconds on the server. A candidate under an
  appeal or restriction is `withheld`: nothing of the review is read out. Only the user who started a run reads it.
- What reaches the model: levels, results, confidence and counts as fields; every finding, quote and summary only inside
  one untrusted `review_text` block per review; a planted instruction is counted (`instructions_seen`), never repeated.
  With `HIKU_REVIEW_SHOW_VERDICT` off the verdict, the agreement and Christy's recommendation are left out and the
  result says the verdict is not shown yet.

**The job.** One candidate per job, queue `hiku.review`, run by a queue runner the Hiku runtime owns (one scheduler
loop `hiku-reviews`; nothing of Ashby is touched). Order: the switch; the same hold the chat uses (halted, sign-in
expired, allowance at its stop line, metered overage), which defers the job 5 minutes; the day's review budget
(defers 15 minutes); the refusals above, before any model work; the reuse check (so a job interrupted by a restart,
or run twice, is a no-op once the review is stored); the packet; a call that must be "cannot judge" is stored without a
model call; otherwise the brain's `/v1/step` with `prompt/reviewer.md` as the system prompt and the packet as the
input, no tools. A `busy` brain defers 30 seconds. An unusable reply is retried ONCE; a second failure marks the run
failed (nothing more is spent). Concurrency never exceeds `HIKU_REVIEW_CONCURRENCY`. An interrupted job is claimable
again when its lease lapses (a reclaim runs every minute).

**Budgets and cost.** About 0.10 to 0.15 USD and 40 to 90 seconds per candidate, measured by the first real run, not yet
known. A list of N costs about N times 0.12 USD (20 people about 2.4 USD, 80 about 10 USD) and takes N times about 70
seconds. `HIKU_REVIEW_DAILY_USD` (default 3, about 25 reviews) caps the day by IST day; the run rows hold the cost, and
the day's review spend is added to the global daily figure the chat's own budget checks (so a busy review day also
leaves less for chat). A failed step is charged as in section 5 (the step cap when the model may have run). Reviews
use the owner's Claude allowance: the allowance guard stops them at `HIKU_ALLOWANCE_STOP_AT`, like the chat.

**Switching on for one admin** (nothing else changes): on the API app set `HIKU_REVIEWS_ENABLED=true` and
`HIKU_ENGINE=continuous` (the review tools exist only there), keep `HIKU_REVIEW_CONCURRENCY=1`,
`HIKU_REVIEW_DAILY_USD=3`, `HIKU_REVIEW_SHOW_VERDICT` unset, and `HIKU_PILOT_USER_IDS` as that one admin's id; restart.
The brain needs no change. Look at `/api/hiku` status, ask for one candidate, then a short list, and read the stored
reviews. Only after the replay (design A6) shows the verdict is good enough set `HIKU_REVIEW_SHOW_VERDICT=true`.

**Switching off.** `HIKU_REVIEWS_ENABLED=false` and a restart: the tools disappear, queued jobs end without work and the
loop is not built. Stored reviews stay (they are the candidate's, 14.1). `HIKU_ENGINE=step` also removes the tools.
Nothing in the scorecard, the verdict or Ashby ever depended on a review.

### 14.4 The review on the candidate page

**Who sees it.** Admins only, and only on the Phone screening tab of the candidate page. An interviewer, a viewer and a
shared view-only visitor never see it and their pages never ask for it (the route is admin only and is not on the shared
viewer list). The page reads it with `GET /api/candidates/:id/hiku-review` (no-store), for a candidate the signed-in
admin can see, only while that tab is open.

**What it shows.** A panel titled "Hiku's review" below the transcript and scorecard, closed by default to one line: Hiku's
verdict (or, while the verdict is not shown, the confidence), the date of the review and, when the review may be out of
date, a "May be out of date" badge. "Show review" opens it: a note that it changes nothing in the scorecard or in Ashby;
when the verdict is shown, Hiku's verdict beside Christy's with the agreement in plain words and "Not yet measured
against TA decisions."; the confidence (High, Medium, Low) with a short reason (for example "89% of the planned answers
covered; every finding has a quote"); the summary; per scorecard metric Hiku's level beside Christy's, the finding and
the quotes ("T12: "..."", as text; a quote does not jump to the transcript); and "Questions asked", each question with
its result (Meets, Does not meet, Answered, Unclear, Not asked), finding and quotes. Every word of a review comes from the
candidate's call, so the page shows it as text and never as HTML or markdown.

**What it never shows or does.** The answer carries no audit field (who asked, the chat, the run, the cost) and no prompt
or packet hash. The verdict, the agreement and Christy's recommendation are sent only when `HIKU_REVIEW_SHOW_VERDICT` is
on. The fences are checked in this order: an open restriction or erasure request wins over everything and the answer is
`none`; then no current review is `none`; only then an open appeal (decision-use block) answers `withheld`, and the page
says only "Hiku's review is withheld while an appeal is open." So "withheld" is shown only when a review exists, and a
candidate with both an appeal and a restriction shows nothing at all. With the verdict hidden the per-metric levels beside
Christy's stay visible, as in the chat. The "Questions asked" are whatever any admin asked Hiku about this candidate, and
they are visible to every admin. A review is stale when a newer non-R1 assessment exists, or it is older than 90 days, or the reviewer
prompt or the packet version changed since. It changes nothing in the scorecard, a recommendation, a status or Ashby.

**Hiding it.** There is no separate switch. `HIKU_REVIEWS_ENABLED=false`, or Ask Hiku's master switch `HIKU_ENABLED=false` (and a
restart), makes the route answer 404 and the panel disappears (a 404 renders nothing). The stored reviews stay (14.1). The code is `lib/hiku/review/page.ts` (the one
read), `routes/candidates.ts` (the thin route) and `components/talent/HikuReviewPanel.tsx` (the panel).

## 15. Buckets (candidate buckets, owner 2026-12-19)

A bucket is a person's own saved set of candidates on the Candidates page (`routes/buckets.ts`; sharing and the
Yes / No / Maybe chat are the product's). Hiku had no bucket tool and said so ("I can't create buckets"); the owner
asked for a copilot that helps with this.

**What Hiku can do.** Three tools, all through the product's own routes with the user's own token (never a table),
so the route and the database decide what that user may do:
- `bucket.list` (read): the user's buckets and those shared with them: how many candidates, whether the user owns it
  (names are untrusted text).
- `bucket.create` (live, one click): a new bucket of the user's own with a name and, optionally, the candidates for it.
- `bucket.add_candidates` (live, one click): adds candidates to a bucket the user owns. Add only.

**Limits are the database's** (migration 0225, not the route's looser checks): a name is 1 to 60 characters, trimmed,
with no control characters; a user has at most 100 buckets and cannot have two with the same name (case ignored); a
bucket holds at most 500 candidates; one call carries at most 500. A name too long is refused before any card; a name
already taken, 100 buckets already, or a full bucket is refused at the card with its own sentence. At the click the
route's own refusal reason (`invalid_name`, `bucket_limit`, a taken name, a full bucket, not found, a shared view) is
passed through and each has its own plain sentence.

**One card per bucket action, up to 500 candidates per call.** The card names the bucket, how many candidates, and
up to 10 of their names followed by "and N more" (names read from the product's candidate read with the user's own
token at the card, at most 10 lookups); it says in one line that candidates the user cannot see, and ones already in
the bucket, are skipped. After the click confirm.ts writes the change-log row (account, bucket name as the user typed
it, before and after), calls the route once, then reads the bucket list back and compares the size.

**The outcome is the real one.** The route's `added` and `skipped` are what Hiku reports (and "already in the bucket"
is what is left of the request). The change-log row's outcome code keeps them (`created_added_3_skipped_2`,
`created_empty_skipped_5`, `added_4_skipped_2_present_1`). A bucket created with none of the candidates added is
reported as created but empty. Adding to an existing bucket and adding nobody is NOT a success: the action ends
failed (`nothing_added`), Hiku says nothing was added and why, and no "it is done" claim is allowed.

**Unclear outcomes.** If the route's answer is lost (a timeout, a 5xx), the next turn reads the bucket back: an add is
applied when the bucket's size is above the card's size-before (adding again is safe when it is not); a create is
found by its name, which was free when the card was built (the bucket list holds no creation time). After three
read-backs that cannot be answered the action is closed as unclear, the user is told once to check the bucket on the
Candidates page, and it no longer blocks later bucket actions in the chat.

**What Hiku cannot do, by construction.** Share a bucket by e-mail, remove candidates, rename or recolour, archive,
move candidates between buckets, post a mark or a message. The route client's closed list holds only three bucket
routes (`GET /api/buckets`, `POST /api/buckets`, `POST /api/buckets/:id/members` with `add`), and a test proves every
other one is refused before it leaves; the model is told to say the user does the rest on the Candidates page. A
bucket changes nothing in Ashby or on a scorecard. Bucket writes are not counted by the daily Ashby write cap; they
are limited by the database's 100-bucket and 500-per-call limits and by one click each.

**Roles and switch.** Interviewers and admins (the chat's own roles); a shared viewer has no chat and the route refuses
them anyway. Under a "My Hiku agent" the two writes also need its Actions area (`bucket.` tools belong to the
Candidates area). `HIKU_BUCKETS_ENABLED` (default off) gates the two writes; both are `live` tools on a live
capability, so they can only ever be carded. No migration: the change log's target kind is left empty (its CHECK has no
bucket kind), and the bucket's name is kept as the user typed it.

**Switch on / off.** On the API app set `HIKU_BUCKETS_ENABLED=true` and restart; off: unset it and restart (the buckets
stay; `bucket.list` keeps reading). Evaluation case `x1-bucket-create` (`--on buckets`) in section 6.

## 16. Reply feedback: thumbs up and down on each reply (owner's item "4", 2026-12-23)

**What staff see.** Under each Hiku text reply (not their own messages, cards or notices, and not while that reply's
turn is still running) two small buttons: helpful and not helpful. Pressing one stores it; pressing it again takes it
back; the other one switches it. "Not helpful" offers an optional note ("What was wrong?", up to 500 characters) with
Save and Skip; the rating is stored the moment it is pressed, so a skipped note leaves it. One rating per user per
reply, kept across reloads and on old chats. The page says that the rating, with this question and answer, is shared
with HIKU admins to improve Hiku: the sentence is in plain sight under the newest reply, drawn under an older reply as
soon as its control is hovered or focused (and at all times on a device with no hover), shown again at the note box, and
read with every button (each button and the group are described by it). When the note box opens it takes focus only if
focus is still on the not-helpful button; a person who has gone to the composer is not pulled back.

**What is stored** (migration `0237_hiku_reply_ratings.sql`, table `screening_v2.hiku_reply_ratings`, service role
only): the user, the chat, the reply (id and place in the chat), the turn that wrote it when known, the rating, the
note, the model that turn reported, the engine (`step` or `continuous`), the "My Hiku agent" in use (id and name) and
the times (the database's own `now()`). It never copies chat text: the admin read joins the reply and the question to the
rating at read time, and a rating is deleted with its reply (`ON DELETE CASCADE`). The model is the one the reply's own
turn reported, and a later press never overwrites a stored model, engine or agent with nothing. The turn does not record
its engine: it is stored only when the reply was written after the API process started (the engine is read once at start),
else it is left empty.

**A deleted chat's words are not readable by admins.** Deleting a chat only hides it, but in the admin read a rating of a
hidden chat returns `chat_hidden: true`, its rating, note and day, and `reply: null` and `question: null`: the text is not
even read from the database. The delete dialog's wording is unchanged.

**Who reads it.** One admin-only read, no page yet: `GET /api/hiku/feedback/ratings?rating=up|down&from=YYYY-MM-DD&to=YYYY-MM-DD&limit=1..50&cursor=`
(India days, both ends inclusive, default the last 30 days, at most 92; at most 50 rows a call). It answers 404 to anyone
who is not an admin, newest first, each row with the question that led to the reply, the reply text, the note, the model,
the engine, the agent and the user's id (never an e-mail address), plus per-day totals on the first page. Each reply and
each question is cut at 4,000 characters with a `truncated` flag per field. The "question" is the latest earlier user
text message in that chat, so after a card or in a turn that wrote several replies it can be an older message than the
one that prompted this reply. Every read is audited fail-closed (`resource.list`): the audit row is written before
anything is sent, names the rating ids returned (at most one page of them) and never any chat text, and when it cannot be
written the call answers a plain 500 with no text. Use it to find bad answers and turn them into cases for the
offline evaluation (section 6).

**Deploy order.** Migration 0237 first (it also takes a short lock on `hiku_messages` for its one key; it gives up after
10 seconds instead of queueing), then the API, then the web app. With the table missing, ratings answer a plain 500 and
the chat read simply shows none (the page shows the sentence "Your rating was not saved. Try again."). No switch and no
setting: it exists whenever Hiku does. **Rollback:** revert the pull request; the table can stay.
