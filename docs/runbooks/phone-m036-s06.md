# M036 S06: repeat and presence repair

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice is dark by default. It requires both `PHONE_M036_BUNDLE=on` and
`PHONE_REPEAT_PRESENCE_REPAIR=on`. Values are trimmed and case-insensitive;
unset, empty, `false`, invalid values and `off` disable the child. The master
always overrides the child. `fly.phone.toml` pins the child `"off"`; the flag
is never in `fly.toml` or any API manifest. No independent candidate
activation is authorized: it ships only inside the qualified bundle.

## Behavior when ON

`phone.phone_repeat_presence_kind` classifies a SHORT, DIRECT control turn,
independently of punctuation and case:

* `repeat`: "Repeat the question again", "sorry I couldn't get you", "Can you
  repeat the question?", "say that again", "pardon", "come again", "what".
* `line`: "voice is breaking", "you're cutting out", "I can't hear you
  properly", "network issue".
* `presence`: "Hello", "Hello?", "Hello hello", "are you there", "can you
  hear me".

The whole turn must be made of control phrases and fillers (sorry, okay, yes,
ma'am, sir, please...). Any other word returns no control and keeps baseline
routing: "Hello, I handled ninety calls", quoted sales dialogue containing
"repeat", long answers, numbers ("Thirty days"), "One minute call handling",
a mixed answer plus question, "Yes", and "Can I repeat again?".

A control is held before any repair gate and before `pending.update`: the
cursor and key do not move, nothing is committed, and the reply is a fixed
lead plus the SAME owed question, verbatim:

| Kind | Lead |
|---|---|
| repeat | Of course. |
| presence | Yes, I can hear you. |
| line | Of course. |

The owed question is the one the latest line asked. When the previous
answer's commit is still in flight, the hook waits for it (bounded at
`PHONE_REPEAT_PRESENCE_COMMIT_WAIT_SEC`, 1 s, well under the inherited 3 s
overlap wait, and logged as `repeat_owner_wait` with `duration_sec`) and
otherwise targets the key owed after that exchange; it never re-asks an
answered key.

A greeting mixed with an answer-bearing token ("Hello, yes", "Haan hello",
"Ok hello") is NOT a presence check: it may answer a yes/no question, so it
keeps baseline routing. Affirmatives may still lead an explicit repeat or
line phrase ("Okay sorry, could you repeat it?").

### Fix-C additions (same flag)

* Real-call shapes the first matcher missed are now `repeat`: "Can you
  (please) come again?", "come again with the question", "Can you come back
  to the question?", "Could you (please) pardon (again)?", "I'm so sorry,
  could you...", "Sorry if you don't mind, could you...", "I am not getting
  you". A filler-only turn ASKED with a question mark ("Sorry?", "Excuse
  me?") is a pardon; it used to fall to the patience gate as a hesitation and
  be suppressed. "Sorry", "I am so sorry" (no question mark) and answers that
  merely contain "sorry", "again" or "come" keep baseline routing. Measured on
  the 115 real calls: 11 more repeat requests matched, 0 new matches on any
  other candidate turn.
* Late repeat after a bare acknowledgement. When an exchange is only an
  acknowledgement ("Yeah", "Okay, yes"), is still uncommitted, and the
  candidate is already speaking again when its background commit runs, the
  commit waits (at most `PHONE_REPEAT_LATE_HOLD_MAX_SEC`, 6 s; released by the
  next final's hook entry, or `PHONE_REPEAT_LATE_FINAL_GRACE_SEC`, 2 s, after
  that speech ended with no final; logged `late_repeat_commit_wait` with
  `duration_sec`). If that next final is a repeat / line request that began
  before the next line (or the next line was cut before its question), it
  repeats the question the candidate heard (`late_repeat_hold`): the
  acknowledgement is never committed as the answer
  (`repeat_hold_commit_skipped`) and the cursor stays. Any other final
  releases the commit, and the turn hook first waits (bounded by the
  inherited overlap commit wait) for that commit to land before it reads the
  cursor, so the final's words are filed exactly where the baseline files
  them (logged `late_repeat_release_settled` / `late_repeat_release_unsettled`
  with `duration_sec`). That wait is the only reply delay this adds: one
  commit round trip, only on a non-repeat final that arrives while a hold is
  active. The decision whether the final is the late repeat is made at the
  top of the hook, before any cursor read.

## Single clarification arbiter

`phone.phone_clarification_decision` returns one immutable
`PhoneClarificationDecision` per exchange revision. Priority (highest first):
protected stop/withdrawal, protected callback/identity/conflict, continuation
ownership, explicit repeat/presence (this slice), narrow essential repair
(reserved for S07), missing-slot follow-up (reserved for S13), ordinary
advance. S07 and S13 add their inputs to this function instead of running
their own loops.

The decision is recorded on the boundary at `pending.update`; the background
commit consumes that exact object (`_consume_clarification_decision`) and
never recomputes it from a counter. A held repeat is never committed. A
decision bound to another exchange, revision or key is logged
(`foreign_clarification_decision`) and the commit proceeds as baseline, so
no answer is ever dropped.

## Budgets (existing ones only)

* An unrouted held request ("Hello", "Repeat the question again") spends one
  answer re-ask (cap 2) for the owed key, under the combined per-key cap of
  3 (answer + delivery drift + interrupted). Without a bound, the baseline
  committed it as the answer.
* A routed request ("Could you repeat that?", "Are you still there?") keeps
  its existing separate, uncounted limit: it gets the lead plus the same
  question and spends no answer budget, exactly as many re-asks as baseline.
* One count per logical exchange. A further control final while the held
  line is still pre-audio is the same turn (`repeat_fragment_kept`): no
  second count, no second ask. A substantive final there is an answer.
* Spent budgets do not reset on later finals.
* No new spontaneous allowance is created or spent.
* At exhaustion (`repeat_exhausted`, unrouted only) the inherited path runs
  unchanged: the inherited bounded advance, recorded `asked_unanswered`
  (never as an answer).

## Ownership and protected turns

* Withdrawal, end-call, terminal replies, callback negotiation, a pending
  conflict probe, a name check and S01's held answer all outrank the repeat:
  the turn keeps its baseline machinery.
* A split final while the answer's reply is still pre-audio, a cut line and
  speech that began before the latest line keep continuation ownership
  (coalescer, S01 guard, post-cut routers, interrupted recovery).
* In those inherited paths a control is never answer evidence: the
  interrupted recovery does not credit it, the post-cut merge does not add
  it to the previous answer, and S01's reached-question rule does not
  support it.

## Logs

`phone_repeat_presence` with categories `repeat_hold`, `presence_hold`,
`line_hold`, `repeat_fragment_kept`, `repeat_exhausted`,
`repeat_owner_wait`, `repeat_owner_unsettled`, `repeat_hold_commit_skipped`,
`foreign_clarification_decision`. Only allowlisted scalar fields
(`error_category`, `turn_index`, `duration_sec`); never candidate text.

## OFF equivalence

All OFF profiles (both off, master off with child on, child off) produce the
baseline trace byte for byte, including baseline defects (an unpunctuated
"Hello" or "Repeat the question again" is committed as the answer and the
cursor advances). Legal wording (consent, recording, opt-out, appeal,
jurisdiction) is untouched. Browser/R1 code never reads the flag.

## Tests

```powershell
Set-Location C:\tmp\m036\wt\s06\app\voice-livekit
python -m unittest tests.test_m036_repeat_presence tests.test_m036_repair_budget_races tests.test_codex_d_mixed_intent tests.test_phone_answer -v
python -m unittest discover -s tests -p test_phone_conversation_ux.py
```

Synthetic coordinator schedules only (S12 virtual clock, in-memory fakes).
No production-model simulation result is claimed here.

## Owner test after the complete production release

Ask for a repeat, then say "Hello" without question intonation, then give a
meaningful partial answer. The same key stays active and advances once.
