# Phone screening — dialing SOP (as built)

> **Source of truth:** derived on 2026-10-05 from code on `main` (`eec54af`) and the
> **live production database** (migration 0114 applied; all 20 phone functions verified
> byte-identical to their latest migration). Not derived from older design docs, several
> of which are stale. Re-derive after any phone migration or dialer change.
>
> Every rule cites where it lives so it can be re-checked. "Verified live" means the
> behaviour was observed in production attempts on 2026-10-05.

## 1. When calls go out

| Rule | Value | Source |
|---|---|---|
| Calling window | A call may **start** 09:00–21:00 IST (end exclusive). A call in progress may run past 21:00. | `phone_ist_window_open_at/close_at`, `phone_ist_window_open` (0111); TS mirror `ist-window.ts` |
| Days | **Every day**, including Saturday/Sunday. There is **no weekend or holiday rule.** | none exists (`ist-window.ts`, `slots.ts`, 0042) |
| Temporary 24×7 window | Expired 2026-09-09 (owner test night 2026-09-30 also expired) | `phone_temporary_247_until()` (0092, 0111) |
| Operator halt | Stops all new dials. Reasons by severity: `operator_pause` < `cost_control` < `provider_incident` < `legal_hold` < `emergency_stop`; a halt can only be escalated, never downgraded. Clearing requires a named actor. | `set_phone_halt` / `clear_phone_halt` (0114) |
| Test call while halted | Only under `operator_pause`, one armed candidate, gate expires in ≤ 15 min | `arm_phone_test_gate` (0081), `admit_phone_test_attempt` (0063) |

## 2. Volume limits

| Limit | Value | Source |
|---|---|---|
| Concurrent calls (fleet) | **10** | `phone_max_concurrent()` |
| New dials per day (fleet) | **1000** since 0170, 2026-12-09 (500 from 0135, 2026-11-04; 250 from 0132, 2026-11-03; 50 before that) (first attempts + same-day retries; scheduled callbacks are counted but never refused; reconnects not counted) | `phone_max_daily_dials()`, `admit_phone_attempt` (0114) |
| Dials per candidate engagement per IST day | **2** (`ist_day_seq` 1–2, DB CHECK + unique index) | `admit_phone_attempt` (0114), 0095 |
| Gap between the 2 same-day dials | **5 hours** from the first dial's admission | `phone_same_day_retry_delay()` (0095). Verified live: 11:46 → 16:46 |
| Same phone number across two applications | One first/retry dial per number per day | Guard B in `admit_phone_attempt` (0114) |
| Dialer cadence | Due loop every ~7.5–15 s; candidates offered oldest-first (`updated_at`), one per candidate and per phone line per pass | `due-loop.ts`, `read.ts`, `phone-runtime/config.ts` |
| Calls offered per pass | At most `PHONE_RUNTIME_DUE_LIMIT` (default 3, bounds 1–25) offers to admission per pass. Since 2026-12-10 this is a budget of **offers**, not of rows read: a skipped row, or one refused for a reason about that row (paused mapping, consent, suppression, the candidate's daily attempt…), does not use it up; a lane-wide refusal (`at_capacity`, fleet cap, window, halt) does, as before. When the first `limit` rows do not fill it, the pass reads once more, at most 4 × limit rows (never more than 100). | `due-loop.ts` (`phoneDueReadWindow`, `PHONE_DUE_ROW_REFUSALS`) |

## 3. Candidate does not pick up — the "lost" rule

**Counted as a miss** (`no_answer_attempts + 1`): **no answer, busy, voicemail**.

**When the count reaches the limit (default 3)** the engagement becomes terminal
**`abandoned_no_answer`** (shown on the dashboard as "Abandoned: no answer") and dialing stops.
Source: `apply_phone_event` (0114), `phone_engagements.no_answer_limit` default 3 (0057).

Typical timeline, first dial at 10:00:

| When | Dial | Result | Count |
|---|---|---|---|
| Day 1 10:00 | 1 | no answer | 1/3 → `awaiting_retry` |
| Day 1 15:00 | 2 (5 h later) | no answer | 2/3 → `awaiting_retry` |
| Day 2 09:00 | 3 (day roll) | no answer | 3/3 → **`abandoned_no_answer`** |

- A first dial after ~16:00 cannot get its 5-hour retry the same day (window closes), so day 1 gets
  one dial and day 2 gets 09:00 + 14:00. **Either way a non-responder is lost within 2 IST days and 3 counted dials.**
- Being marked lost changes **nothing in Ashby** (no stage move, no note). Only our UI label changes.
- **Restart:** HR rescreen (`request_phone_rescreen`) creates a new cycle with a limit of **1**; at most
  cycle 3 exists → lifetime maximum **5** counted misses. "Call now" cannot revive a terminal cycle.

**NOT counted** (the candidate's limit does not move):

| Event | Why | Next dial |
|---|---|---|
| Our infrastructure deferred the dial (`infra_deferred`) | Phone never rang | +5 min backoff |
| Lease reclaimed (attempt `abandoned`, no reason) | Treated as a system fault (phone did ring) | +5 h, or next day 09:00 |
| Provider/transport failure | Separate provider budget (5) | Next day 09:00 |
| **Picked up, then hung up before the disclosure** (`abandoned_pre_disclosure`) | Not a miss. Since 0195, **3 such hang-ups in a row** close the cycle as `abandoned_no_answer` / `pre_consent_hangup_limit`, shown as **"Abandoned: hung up"** (see below) | Next day 09:00; after the 3rd in a row, none (rescreen as for no answer) |
| "Not available / call later" at the identity question | Callback deferral | Next day 09:00 |

**"In a row" for the hang-up cap (0195).** The run is read from the cycle's own attempts, oldest to
newest, at the moment of each hang-up; there is no counter to reset or backfill.
- A call that never reached a person does not break the run: no answer, busy, voicemail, a provider
  error, or an abandoned / cancelled / consent-failed attempt that was never answered.
- Any other answered call ends the run, including a "call me later" before the disclosure (it books a
  callback) and a lease-reclaimed call that had been answered.
- Every rescreen is a new cycle, so its run starts at zero. A candidate already past 3 is closed by
  their own next hang-up, not retroactively.
- Caveat: very old history (before 0114) and a reconnect leg that has no session plan can count as
  a hang-up even after an earlier consented call dropped; such a cycle can close one hang-up early.
- Off switch: a migration making `phone_max_pre_consent_hangups()` return null (and its line in
  `scripts/verify-prod-function-drift.sh` changed to match). Full revert: re-issue the 0168
  `apply_phone_event` and remove its drift line in the same change.

**One-time close of the queued backlog (0197, 2026-12-14).** The cap above is not retroactive, so
0197 closed, once, every waiting cycle (`eligible` or `awaiting_retry`) that was already at or past
the limit with the same rule, provided it was not bound to a session and held no live appointment.
Each closed the way the cap closes: "Abandoned: hung up", nothing charged, HR can rescreen.
- Count: `select count(*) from screening_v2.phone_call_events where source = 'internal' and
  event_type = 'engagement.hangup_limit_closed';` (one row per closed cycle, id `hangupclose:<cycle id>`).
  The migrate job's log also shows a `hangup close 0197:` notice with what it closed and left open.
- If it fails (for example a 10 s lock timeout on a busy row), the whole file rolls back, nothing is
  closed, `migrate-production` fails and the API deploy is skipped. Recovery: re-run the Deploy (Fly)
  workflow; a second run is safe.
- It is not re-runnable for new candidates by design: from now on the live cap closes them at their
  next hang-up.

**Three dials per cycle (0199).** A cycle is dialled cold at most 3 times, whatever happened on
those calls. When the queue offers a cycle that already has 3 dials, admission closes it instead of
dialling: `abandoned_no_answer` / `dial_limit_reached`, shown as "Abandoned: no answer" (no badge of
its own yet). No call is placed, nothing is charged, nothing is written to Ashby, and HR can rescreen
as for no answer (a rescreen is a new cycle, so its count starts at zero). A cycle 3 cannot be
rescreened, so closing one is final.
- What counts as a dial: the same rule as "dialed N" on the Candidates page. Every attempt that
  reached the phone counts, answered or not. Not counted: a provider error, a dial our infrastructure
  deferred, and a cancelled or window-closed attempt that was never answered.
- Two cases count although the candidate may have heard nothing useful: a dial whose worker died and
  was reclaimed (the phone may not have rung), and a call that ended because our consent step failed.
- Exceptions (the cycle is still dialled after 3):
  - a callback the candidate booked (a scheduled call, or a live appointment on the cycle);
  - a callback we owe: a booked slot that came and went (fulfilled or missed) with no real dial
    placed after its start;
  - a reconnect after a call dropped once the candidate consented (the cycle is bound to a session).
- A "call me later" on the 3rd call keeps today's next-day retry; if no callback is booked by then,
  that next cold dial is refused and the cycle closes. A wrong number on the 3rd call behaves as before.
- The queue may list a cycle at 3 dials once more; its admission closes it (`engagement_terminal`,
  which the due loop treats as normal), and it is never listed again.
- When dialling is halted, nothing is closed; the check runs after the halt check.
- Count after deploy: `select count(*) from screening_v2.phone_call_events where source = 'internal'
  and event_type = 'engagement.dial_limit_closed';` (one row per closed cycle, id `dialcap:<cycle id>`).
  This counts both the one-time close below and every later close at admission.
- Off switch: a migration making `phone_max_dials_per_cycle()` return null, with its line in
  `scripts/verify-prod-function-drift.sh` changed from `|select 3` to `|select null` in the same
  change. Cycles already closed stay closed (HR can rescreen them, except a cycle 3). The off switch
  needs a deploy. To stop at once, use the operator halt, which stops every dial. Full revert: re-issue the 0130
  `admit_phone_attempt` and remove the four 0199 drift lines in the same change.

**One-time close of the waiting cycles already at 3 dials (0200).** The rule above acts only when a
cycle is offered for a dial, so 0200 closed, once, every waiting cycle (`eligible` or
`awaiting_retry`) that already had 3 or more dials, with the same rule and the same exceptions
(bound to a session, a live appointment, a callback owed). Closed the same way as above.
- The migrate job's log shows a `dial limit close 0200:` notice: closed (and how many of those were
  cycle 3), left open after the recheck, bound to a session, live appointment, callback owed, not
  waiting, limit. The count query above includes these rows.
- If it fails (for example a 10 s lock timeout on a busy row), the whole file rolls back, nothing is
  closed, `migrate-production` fails and the API deploy is skipped. Recovery: re-run the Deploy (Fly)
  workflow; a second run is safe and closes nothing twice.

## 4. Candidate picks up

### Opening (`phone.py` gate)
1. Answer = SIP status becomes active (not merely "joined"); up to 60 s ring wait.
2. Identity: "Hi, this is Christy… Am I speaking to {first name}?" (does **not** say why it is calling).
   Unclear/silence → continue (fail-open). Wrong person twice → wrong-number line, next day, recording discarded, **number not blocked**.
3. Disclosure + consent: "This call is recorded so the hiring team can review it. Is it okay to continue?"
   Opening is capped at 116 s after answer.

| Candidate response at the consent question | Result |
|---|---|
| Yes / okay / sure / haan / theek hai … | Interview starts (`in_call`) |
| "No", "not interested", "don't record" | **Permanent opt-out**: `opted_out` + number suppressed for all future applications (no confirmation question) |
| Wrong number | `wrong_number` + number suppressed |
| "Call me back", "busy", "who is this" | Re-ask once; never treated as consent |
| Unclear / silent twice, or voicemail phrases | Treated as **voicemail** → counts as 1 miss |
| Hangs up | `abandoned_pre_disclosure` → next day, not counted; the 3rd hang-up in a row closes the cycle as "Abandoned: hung up" (0195) |

### During the interview
| Event | Result |
|---|---|
| "Stop calling", "withdraw my application" | Ends call, `opted_out`, number suppressed, nothing scored |
| "I'm not interested in this role" | One stop-or-continue question; stop → opt-out |
| Call drops | Reconnect after 120 s, up to **3** reconnects; after 21:00 → system appointment at next 09:00 |
| Silence | "Are you still there?" at 30 s, second prompt at +20 s, ends at ~+8 s more; not scored |
| "Call me back" | Bot books a 15-min slot **tomorrow or later**, 09:00–21:00, ≤ 2 alternatives offered; 3rd failed deferral → `failed` |
| Callback slot unanswered | Counts as a miss (normal ladder) |
| Maximum call length | 60 min (`SESSION_MAX_RESIDENCY_SEC`) |

### Scoring and Ashby
- Complete call → scored. Partial call → scored only if **≥ 75 %** of planned questions were answered; otherwise human review.
- Recommendation: **≥ 65 advance, ≥ 45 hold, < 45 reject** (stored values; the app shows them as Select, Borderline and Reject).
- Only a **scorecard** is written to Ashby. No stage move, no auto-reject, no email.
- Recording starts at answer and is kept even without consent (0105), except wrong number / identity mismatch.

## 5. Known gaps (2026-10-05)

1. **"Don't call me again" said at the consent question is ignored**: the bot says it will pass it on, but no suppression is written and the candidate is redialed. Compliance risk.
2. ~~**Pick-up-then-hang-up before disclosure is never counted** and has no cap: such a candidate can be called every day indefinitely.~~ Closed by 0195 (2026-12-14): 3 hang-ups before consent in a row close the cycle as "Abandoned: hung up". Still not a miss, and history is not backfilled: a candidate already past 3 is closed by their next hang-up (see the caveat in section 3).
3. **"Call me back" twice at the consent question is charged as voicemail.**
4. **The opening does not say why the bot is calling.** On 2026-10-05, 5/5 answered calls hung up during the opening (11–34 s).
5. **Mid-call reconnect has never succeeded live** (0/2); partial finalization (180 s) can race the reconnect (120 s backoff).
6. A non-responder is lost within **2** days, while code comments assume 3.
7. `next_eligible_at` on `awaiting_retry` rows can be stale; sweeps key off `last_attempt_at`. Do not report from it.
8. Lease-reclaimed attempts (the double-ring bug fixed in #326) rang the candidate but are not counted; several candidates have 3–6 real rings with 0–2 counted.

## 6. Reporting cautions

- "Answered" counts before 2026-10-04 are inflated (ringing was recorded as answered, fixed in #328).
- 2026-10-02 had zero dials (no_session bug, fixed in #326). 2026-10-04 had zero real dials (agent-join barrier outage, fixed in #332).
- 2026-12-10 had no dials 09:55–11:00 and from 11:16 with ~430 waiting: **head blocking** (below). Worked around
  by `PHONE_RUNTIME_DUE_LIMIT=25`; the code fix makes the limit a budget of offers (section 2, "Calls offered per pass").

### Recognising head blocking from the log

The due pass logs `phone_due_diag` as `gate.N:exE:ofO:diD` (rows examined, offered to admission, now dialling),
then `phone_due_status` and one `phone_due_skip` / `phone_due_refusal` line per code.

- **Head blocking (before the fix):** `ex` equal to `PHONE_RUNTIME_DUE_LIMIT` on every pass, `di0`, status `ok`,
  the same handful of codes every pass (`appointment_not_due`, `no_session`,
  `admission_refused:mapping_not_enabled`), no halt, no `fleet_daily_cap_reached`, window open, and a backlog of
  due candidates. The oldest rows could not be dialled and were the only rows the pass looked at.
- **After the fix:** a blocked head shows as `ex` **greater** than the limit (up to limit + 4 × limit) with the
  same skip codes and `di` above 0. `ex` stuck at limit + 4 × limit with `di0` and only skip or row-refusal codes
  means more undialable rows sit at the head than one widened read covers: find them (oldest due
  `phone_engagements`) rather than raising the limit.
- A paused or drifted Ashby job mapping is now predicted before admission and still counted as
  `phone_due_refusal admission_refused:mapping_not_enabled`, but no longer as an offer (`of` excludes it).
- `di0` with `admission_refused:at_capacity` or `fleet_daily_cap_reached` is the lane being full, not head blocking.
- Use **consent given** as the true pickup measure for 2026-10-01 to 2026-10-03.

## 7. Dashboard (from PR "dashboard dial status, call recordings, candidate search")

- **Status column:** a queued candidate who has been dialed reads **"Queued (dialed N)"**, where N counts
  every call that reached the phone across all cycles (lease-reclaimed legs and reconnects included;
  infra deferrals, provider errors and calls cancelled before ringing excluded). This is NOT the
  per-cycle no-answer counter in section 3. Finished phone outcomes show their own label instead,
  e.g. **"Abandoned: no answer"**, **"Abandoned: hung up"** (3 hang-ups before consent in a row, 0195;
  a viewer, who sees no phone reason, still reads "Abandoned: no answer"), "Opted out", "Wrong number".
- **Call recordings:** every answered call with a ready recording can be played on the candidate page,
  including calls that ended before consent (tagged "Recorded before consent"). Each playback mints a
  short-lived link and is audited; quarantined or deleted recordings are never playable.
- **Search:** the Candidates page search matches name and email (and phone digits for users allowed
  to see phone numbers), and is kept in the URL as `?q=`.
