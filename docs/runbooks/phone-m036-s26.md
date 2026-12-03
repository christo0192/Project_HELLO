# Phone M036 S26: ask only the doubted part (`PHONE_DOUBT_PART_ASK`)

S26 is one child switch of the M036 bundle. It runs in the voice worker only and
defaults to `off`. It works only when the master `PHONE_M036_BUNDLE` and S24
(`PHONE_MISSED_ANSWER_REPAIR`) are on, along with S24's own prerequisites: S06,
S20 and S13. When the master or the child is off, every behaviour and every
request byte stays as before, and no verdict request is ever made.

Why: on the owner's test call of 2026-12-03 the bot moved past five planned
questions without getting an answer (RCA `rca-kingson-call-1203.md`):

- q1: "give me a second" was not treated as a request to wait.
- q3: an off-topic line was taken as the answer.
- q6 and q8: a statement plus a question to the bot was taken as the answer.
- q10: half an answer was taken as the full answer.

The owner's rule, for every role: when in doubt, ask again, but only the part
in doubt, rephrased. Never read the whole question again.

## What it does

| Reply to a delivered planned question | What the bot does |
|---|---|
| The whole reply is a hold request ("just give me a second", "hold on", "one sec", "ek minute", "ruko"). "A bit" counts only after a hold verb ("wait a bit"). On a question asking how long or how much time, a bare "One minute." is an answer, not a hold. | It waits on the existing patience path: the inherited one-line go-ahead ("Take your time."), no new question, nothing committed. The next reply is read against the SAME question. At most 2 such holds per question; after that, the normal flow reads the turn. A turn the inherited reader already calls thinking ("let me think") is untouched: not counted, not capped. The go-ahead is never the question's ask: the reply after it is read against the line that asked the question (delivery checks and the stored commit), so an answer commits on that question with one ask. Silence after a hold: the existing silence ladder ("Are you still there?") takes over unchanged. |
| A reviewed two-part question with nothing settled and no word shared with the question | ONE short ask naming all of its open parts (S13's neutral part labels). |
| A reviewed question with one part settled and the other open (S13 abstained) | ONE short ask for the open part only. |
| A pay or notice question (reviewed single-part, unreviewed, or the cut-short template text) with no figure, no notice phrase, no temporal answer ("from next Monday", "immediately"), no shared word and no "fresher / not working", where the reply asks the bot a real question (the owner's call: the q6 second dodge, the q8 small talk) | ONE short ask for the figure or the notice period. The same reply with no question to the bot gets the verdict request instead. |
| Any other question (no reviewed spec, or a single-part one) whose reply shares no word with it, and a reviewed question with nothing settled whose reply shares a word but asks the bot a real question | ONE small verdict request (see below). PARTLY gives one short ask for what is missing. NOT_ANSWERED gives the question again, clearly shorter and rephrased. ANSWERED, or no usable verdict, advances. |
| Anything else | Advance, as today. |

In every ask, the candidate's own question (if any) is answered first and
briefly. A question about the role, the hiring company or its office, the
working conditions, pay, benefits or the hiring process is answered from verified
context only. Small talk or a question about the bot is answered briefly and
kindly. The model words the whole line. Where code knows the open part, the
instruction names only that part (and asks the model to name what it asks for)
and never contains the plan question. The verdict rows pass the plan question as
marked reference only. S25's casual permission rides the ask with its own S26 text
(`CASUAL_DOUBT_TEXT`): warm chat for small talk, then ask only what the
instruction names.

After S26's one ask on a question, no mechanism asks that question again: the
next reply is accepted and the call moves on. This holds whether or not the ask's
line used the question's key words. Specifically:

- the drift gate counts the ask as delivered;
- the NONANSWER gate, S07, S13, S24 and the question route stand aside;
- a cut line advances.

So a question is asked at most three times in total. After an S26 ask the question also stays delivered for the stored commit: an answer is never recorded `not_delivered`. S26 reads stemmed content words shared with the question (no word families).

These replies never get an ask (no request, nothing new runs):

- a figure (English, or spoken Hindi with a unit);
- compensation slots or answer evidence;
- S24's plain answer;
- a short yes or no;
- a reply opening with yes or no to a closed question, and on a reviewed question
  a reply opening with yes or no ("Yes I have, and ...") settles the yes / no
  part it asks first;
- an explicit cannot-answer ("I don't remember", "not sure", "no idea",
  "pata nahi", "yaad nahi");
- a short reply (4 words or fewer, no question, not a hold) to any question with
  no reviewed spec;
- a "not X, it is Y" reply to such a question;
- a first-person statement to a question about the candidate;
- a decline or a clarification;
- an unfinished fragment;
- anything another repair claims (S06, S07, S13, S24, the NONANSWER gate,
  identity / conflict, continuation, S23).

Thinking statements ("let me think", "give me a minute to think") keep exactly
today's handling.

## The verdict request

- **Shared plumbing, own prompt and breaker.** It reuses the gate judge's
  endpoint config (DeepSeek `deepseek-v4-flash`) and keep-alive transport. It has
  its OWN breaker (same thresholds), so its failures never open the consent /
  Q&A-close judge's breaker. It has its own static system prompt; the consent /
  Q&A-close prompt bytes are untouched.
- **Input:** the planned question and the reply only, bounded to 600 and 1200
  characters.
- **Output:** `ANSWERED`, `PARTLY` or `NOT_ANSWERED`, read tolerantly (any
  case, surrounding quotes or punctuation, a space or hyphen for the underscore).
  No text from the verdict ever reaches an instruction.
- **Limits:** one attempt, 1.2 s timeout, 12 output tokens.
- **Fails open:** it advances on a timeout, an error, an open breaker, a
  disabled config (missing key, wrong model or URL), or anything other than
  one of the three words.
- **When it runs:** only on the zero-overlap turns above, and at most once per
  question.

## Budget

- One S26 ask per question, ever (S20 ledger family `s26_doubt`, reason
  `doubt_key_spent`).
- It never uses, and is never refused by, the shared per-call probe pool.
- It spends the question's answer re-ask budget (the existing per-key caps).
- Never a fourth ask: re-asks plus question backs already at two refuses it
  (`asked_enough`).
- It is also refused on a restored leg with probes off, and with less than
  30 s of session left.
- Worst case per call: one extra ask per planned question, plus at most two
  go-aheads per question when the candidate asks for a hold.

## Logs (content-free)

- `phone_doubt_ask`:
  - `hold_wait` (`turn_index` = the hold's count), `hold_cap_reached`
  - `after_ask_no_reask` (`rejection_reason` = the mechanism that stood aside: `guard`,
    `interrupted`, `question_route`, `drift`, `answer_gate`)
  - `doubt_ask_parts`, `doubt_ask_essential`, `doubt_ask_partly`,
    `doubt_ask_not_answered` (`option_count` = the number of named parts)
  - `doubt_refused` (`rejection_reason`, `phase` = the doubt kind)
  - `verdict_answered` / `verdict_partly` / `verdict_not_answered` /
    `verdict_unavailable` (`rejection_reason` = the request's reason,
    `duration_ms`)
  - `doubt_superseded`
- `phone_m036_repair_budget`: `answer_admitted` / `answer_refused` with family
  `s26_doubt`.
- S21's per-turn trace names the turn: `s26_hold`, `s26_parts`,
  `s26_essential`, `s26_partly`, `s26_not_answered`.

No candidate words are logged.

## Rollback

Surgical OFF: `PHONE_DOUBT_PART_ASK=off` (nothing depends on it). Turning off S24,
S06, S20 or S13 turns S26 off with it. Release with `state:launch-s26-on`; roll
back with `state:launch-s24-s25-on` (the production of 2026-12-03, S26 off).
Fingerprints: see the bundle runbook (`phone-m036-bundle.md`).

## Tests

`tests.test_m036_doubt_part_ask` (readers, tables, texts, verdict request, the
owner's call replayed ON and OFF, an unreviewed support-role plan, the hold
bound), `tests.test_m036_bundle`, `scripts/m036-release-profile.test.mjs`.
