# M036 S25: casual, lightly funny acknowledgements (phone, dark)

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any surgical
> OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY.

Phone worker only. The browser (WebRTC) and R1 prompts are unchanged. Consent,
recording, disclosure, opt-out, withdrawal, appeal and jurisdiction copy is
unchanged and never touched by this switch.

## Switch

| Variable | Default | Effect when effective |
|---|---|---|
| `PHONE_CASUAL_ACKS` | `off` | On alternate screening turns the model may be relaxed, warm and a little funny before it asks the planned question. |

Effective only when the master `PHONE_M036_BUNDLE`, this switch and S09
`PHONE_WARM_FACTUAL_REPLIES` are all `on` (rule `s25_requires_s09`). With S09
off the bot already speaks the pre-M036 register, so S25 is inert. Turning S09
off surgically turns S25 off with it.

## Behaviour (owner decisions 2026-12-02)

- **Where the permission is offered**
  - An ordinary screening advance (the reply that acknowledges an answer and asks
    the next planned question), on at most every other such turn, never on the
    first question. There is no per-call cap and no length cap.
  - A question back from the candidate in the middle of a question (small talk
    such as "have you heard of my company"): a relaxed human answer, then the
    same question. Not counted in the alternation.
  - An S24 missed-answer repair (a correction, a garbled reply, a bare yes or no
    on a two-part question) and an S24 deferral question back: a separate
    message after S24's own instruction (S24's decision and wording are never
    touched). Not counted in the alternation. The S24 late statement in the
    closing Q&A is never offered.
- **Never offered**
  - Before consent and in the identity, recording and disclosure phase, which is
    fixed code-spoken copy.
  - On the role-opening line, the first question, name confirmation and
    résumé-conflict turns (including the anti-capitulation advance after an
    unreconciled conflict), S13 follow-ups, the wind-down invite, the candidate
    Q&A, the closing and goodbye, and every recovery or canned line.
  - After a no-banter trigger, for the rest of the call:
    - upset or hurried words;
    - a withdrawal, opt-out or decline (`classify_midcall_withdrawal`);
    - a callback request;
    - a bad line (a line or presence turn, or a second repeat request).
  - On the turn right after a stated hardship (the S13 kind word stays).
- **What the model is told on a permitted turn**
  - It is told to be a relaxed, friendly person.
  - It may add a quick remark, a friendly opinion, a gentle joke or a playful
    nudge on an obvious mix-up, using everyday knowledge.
  - It slides into the question in the same reply and keeps the question's key
    words. The remark stays a statement.
  - "I don't have that detail" is only for questions about the role, pay or the
    hiring process.
  - There is no forbidden list and no length cap. The model words everything; code
    authors no remark and no question.
- **Question backs (follow-up 2026-12-03)**
  - The paid combined test showed the permission losing to stricter text in the
    same request: "answer it briefly and honestly from verified context only"
    (the S24 deferral lead, and the answer gate's lead for a "?" counter-question)
    and the cached "If you do not know, say honestly that you don't have that
    detail" rule. The bot said "I don't have any details about that" to "have you
    heard about Scalar".
  - On a permitted question back, those two leads are scoped by anchored,
    count-checked swaps: a question about the role, the company being hired for
    or its office, the working conditions, pay, benefits or the hiring process
    is still answered honestly from verified context only (or the bot says it
    does not have that detail); small talk or a question about the bot gets a
    sentence of warm, light chat, not a bare yes or no and no disclaimer about
    missing details. The casual message after it says plainly that it refines
    the rules above for this reply.
  - S24's constant and the answer gate's text are never edited. S25 off, or a
    question back that is not offered the permission: every byte as before. The
    cached prefix is unchanged.
- **S09 guard**
  - On a permitted turn, the S09 acknowledgement checks stand aside for the
    remark: no clause is dropped and no stock line is spoken in its place. These
    are the sensitive-topic rule, the number checks and the follow-up judgements.
  - The S23 say-back check still runs, alone, and the S09 name cap is unchanged.
  - Every other turn is guarded exactly as before.
- **Pay words (`compensation_drift`)**
  - On a permitted turn the veto reads only the sentences that ask something,
    including a question still forming in the stream. A remark may mention pay; a
    question about pay on a non-pay turn is still vetoed.
  - The words read are a subset of today's, so the veto can only fire less.
- **Latency**
  - No cached-prefix change. A permitted turn's per-turn instruction gains about
    120 uncached tokens (a permitted question back about 140, with its scoped
    lead about 30 more). Every other request is byte-identical.

## Logs (content-free)

`error_type=phone_casual_acks` with `error_category`:
- `permitted_advance`, `permitted_question_back`;
- `declined_alternate_turn`, `declined_first_question`, `declined_hardship_turn`;
- `declined_sticky_upset_or_hurry`, `declined_sticky_withdrawal`, `declined_sticky_callback`,
  `declined_sticky_bad_line`;
- `guard_stood_aside` (llm_node).

## Rollback

Through the bundle runbook only: `surgical-off:PHONE_CASUAL_ACKS` (nothing else
turns off), or the master rollback.

## Tests

```powershell
Set-Location app\voice-livekit
python -m unittest tests.test_m036_casual_acks tests.test_m036_bundle tests.test_m036_warm_facts tests.test_m036_s24_s25_followups
```

## Release with S24

Release, roll back S25 alone, or roll back both through the bundle runbook's
named states: `state:launch-s24-s25-on`, `state:launch-s25-off`,
`state:launch-s24-s25-off`.
