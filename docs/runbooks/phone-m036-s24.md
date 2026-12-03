# Phone M036 S24: missed-answer repair (`PHONE_MISSED_ANSWER_REPAIR`)

One child switch of the M036 bundle, voice worker only, default `off`. It is
effective only with the master `PHONE_M036_BUNDLE` and its prerequisites S06
(`PHONE_REPEAT_PRESENCE_REPAIR`), S20 (`PHONE_REPAIR_BUDGET`) and S13
(`PHONE_GENERAL_FOLLOWUPS`) on. With the master or the child off, every
behaviour and every request byte is as before.

Why: on the 2026-12-02 owner demo call the bot moved past four planned
questions whose replies did not answer them (an off-topic correction, a bare
"Sure." to the two-part day-shift and office question, a deferral with an
unpunctuated question back, a garbled reply) and answered a late clarification
in the closing Q&A as if it were a question. RCA: `rca-jerin-call.md`.

## What it does

| Shape (reader in `phone_missed_answer.py`) | Where | What the bot does |
|---|---|---|
| Correction of an earlier detail, topic unrelated, no figure, no answer evidence (`missed_answer_kind` = `correction`): with an explicit marker (`by the way`, `correction`, `I meant`, `I misspoke`, `let me correct`, `to correct you / that / myself`) as before on every question; a contrast alone (`it is not X, it is Y`, no marker) only on a question with a reviewed slot shape and only when the two sides are names ("it's not the money, it's the growth" and "It's not Mumbai, it's Bangalore." to a question with no reviewed shape are answers) | answer path, after S07 / the answer gate / S13 | ONE repair: the model acknowledges what was said and asks the SAME question again in its own words |
| Follow-up 2026-12-03: a correction that carries a work word (the shared topic reader then says "related"): the WHOLE reply is one naming statement, `<my last company / the company name / my manager's name> is Scalar, not Scale` (or `is not Scale, it is Scalar`), with nothing after it (no further sentence) and only a marker or filler before it (never an answer word such as yes, no, okay, sure, haan); both sides are names; no content word and no word family in common with the question. WITHOUT a marker it is ambiguous and is repaired only when the question is clearly about something else: never on a who / whom / whose / which / where / "name of" question or a question about the candidate and their work (role, experience, profile, career, employment, product, industry ...); a bare `the name is ...` always needs a marker (`correction`) | same | same |
| Garble on a reviewed question with two or more askable parts: every part UNCERTAIN, topic unrelated, no first person, no figure, at least four words (`garble`) | same | same |
| A bare yes / no that settles no part of a reviewed question with two or more askable parts, a leading filler allowed (`bare_binary`) | same | ONE ask that names the open parts (S13's neutral part descriptions); the model words it |
| An explicit deferral ("I'll come to that", "tell you later") or an indirect question to the interviewer ("I want to check whether you ...") with NO question mark (`question_back_shape`) | route stage, screening only | the inherited question-back route: answered / acknowledged briefly, then the SAME question (S20's question-back cap applies) |
| A filler before a yes / no ("um, yeah.") | S13's slot reading | S13 reads past the filler and asks its one missing part, as for "yeah." |
| A declarative late answer or correction in the closing Q&A ("When I said X, I meant Y.") with no question mark and no request (`qna_late_statement`) | Q&A question branch | acknowledged as a statement; never told to answer it or to say it lacks details; the round accounting and the close at the round cap are unchanged |

Never repaired ("when in doubt, advance"): any reply with a figure, compensation
slots, coverage evidence or a plain answer (`phone_question_slots.plain_answer`,
for example "Whitefield."); a decline; a question mark (the inherited question
paths own it); a short yes / no to a question with no reviewed shape (a closed
question); anything another repair claimed (S06, S07, S13, the NONANSWER
re-ask, identity / conflict, continuation, S23); an undelivered or cut ask.

## Budget

- One S24 repair per question, ever (ledger family `s24_missed`, reason
  `missed_key_spent`; the question-back reading is also once per question).
- A plan question marked `mandatory: true` always keeps its one repair: it
  never uses, and is never refused by, the shared per-call probe pool of S07 /
  S13 (three per call). An optional question uses that pool. This is the first
  live phone reader of the plan's `mandatory` flag, and it reads it for this
  budget rule only.
- Every repair also spends the existing per-key answer budget (answer cap 2,
  combined 3, the last slot kept for delivery). No cap was raised.
- Never a fourth ask: a question already re-asked or questioned back twice is
  not repaired (`asked_enough`). A fragment ending in `:` `,` `-` `;` or `...`
  is never repaired (its continuation may follow).
- Time: an optional question follows the S07 / S13 time gate (420 s connected,
  45 s on one question, 30 s left); a mandatory one is refused only when less
  than 30 s of session is left. A resumed leg with `PHONE_RECONNECT_PROBES=none`
  gets no S24 repair.
- After a key's S24 repair, S13 asks no further follow-up on that key.
- Budget exhausted: today's advance, recorded `asked_unanswered`.

## Logs (content-free)

- `phone_missed_answer`: `missed_repair_correction`, `missed_repair_garble`,
  `missed_repair_bare_binary` (`option_count` 1 for a mandatory question),
  `missed_refused` (`rejection_reason` = the ledger reason or the time gate,
  `phase` = the kind), `question_back_deferral`, `question_back_indirect`,
  `qna_late_statement`.
- `phone_m036_repair_budget`: `answer_admitted` / `answer_refused` with
  `phase=s24_missed`.
- S21's per-turn `phone_m036_turn_trace` names the repair in
  `rejection_reason`: `s24_correction`, `s24_garble`, `s24_bare_binary`,
  `s24_question_back`, `s24_late_statement`.

## Rollback

Surgical OFF: `PHONE_MISSED_ANSWER_REPAIR=off` (nothing depends on it). Turning
off S06, S20 or S13 turns S24 off with it. Fingerprints: see the bundle
runbook (`phone-m036-bundle.md`).

## Tests

`tests.test_m036_demo_call_missed_answers`, `tests.test_m036_demo_call_tables`,
`tests.test_m036_s24_s25_followups` (follow-up tables),
`tests.test_m036_demo_call_whole_call`, `tests.test_m036_demo_call_decision_chain`,
`tests.test_m036_missed_answer` and `tests.test_m036_bundle`.

## Release with S25

Release, roll back S25 alone, or roll back both through the bundle runbook's
named states: `state:launch-s24-s25-on`, `state:launch-s25-off`,
`state:launch-s24-s25-off`.
