# M036 S13: general follow-up questions (slot arbiter)

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice is dark by default. It is effective only when all three literal
switches are `on`: `PHONE_M036_BUNDLE`, `PHONE_GENERAL_FOLLOWUPS` and its
prerequisite `PHONE_REPEAT_PRESENCE_REPAIR` (S06 owns the arbiter and the
commit-side decision consumer). Values are trimmed and case-insensitive;
unset, empty, `false`, invalid values and `off` disable it. The master always
overrides the child. `fly.phone.toml` pins the child `"off"`; the flag is
never in `fly.toml` or any API manifest. No independent candidate activation
is authorized: it ships only inside the qualified bundle.

## Behavior when ON

When a candidate answers ONE part of a compound plan question and clearly
leaves out another, the bot asks for only the missing part, once, before the
key is committed:

| Question shape | Missing part asked (wording in `phone_question_slots.FOLLOWUP_WORDING`) |
|---|---|
| Results versus targets | the actual result, when only the target was described |
| Talk time and calls per day | talk time when calls were given, or calls when talk time was given |
| Day shifts and office | the office part after a clear shift answer, or the shift part after a clear office answer |
| Tenure and reasons | durations when only reasons were given, or reasons when only durations were given |
| Expected CTC and flexibility | the stance when only an amount was given, or the amount when only a stance was given |
| Notice and availability | the notice period when only a start / availability answer was given (the stored start-by date is never asked) |
| Location | the area when local, or relocation when not local (never both) |
| Products and tech courses | tech-course experience when only non-tech products were named, or the products after a bare yes / no |

Introduction and current CTC are single-part asks: never probed. Every
candidate-specific (resume-derived) question matches no signature and keeps
baseline behaviour.

The line is fixed copy: `Thanks.` plus the one missing-part ask, held before
`pending.update` (nothing commits). The first answer's words stay held for
the key; the reply to the follow-up is joined behind them, so the key's
single boundary carries every part and correction. The reply is accepted in
every case (answer, partial, decline, "not sure"): there is never a second
follow-up on the key and the cursor advances exactly once.

The selector abstains (baseline behaviour) on any uncertainty: a bare yes /
no to a two-binary ask (day shifts + office), a number bound to neither unit,
any decline / deferral / "not sure" wording, a question back, a turn that
answered nothing (the inherited gates own a non-answer), or more than one
missing mandatory part. A spec is selected by the reviewed semantic signature
of the plan question text (`phone_question_slots.SPEC_VERSION`), never by the
q-number; nothing rewrites the stored plan, hints or candidate data.

Priority (S06 arbiter): protected stop / withdrawal, protected callback /
identity / conflict, continuation ownership, explicit repeat / presence, S07
essential repair, S13 missing-slot follow-up (rank 5), ordinary advance.

Delivery proof: the latest bot line must have completed playout without
interruption or overlap, and its question clause must carry one of the
spec's delivery anchors. The previous answer's commit must not be in flight.

Split finals: a further final while the follow-up line is still pre-audio is
the same logical turn. If the merged words still miss the part the line is
kept (`general_fragment_kept`); if they supply it, the unplayed line is cut
and the merged answer is committed (`general_fragment_resolved`). A short
fragment owned by the inherited not-yet-delivered path, or a barge-in over
the follow-up, gets the inherited single interrupted re-ask (same counter,
cap one), which asks only the missing part (`general_interrupted_reask`). A
barge-in that supplies (or declines) the missing part IS the reply: it is
accepted and committed with the held words, never asked again
(`general_barge_in_answered`). A candidate "repeat that" repeats only the
missing-part ask (with model wording: the model's own question only when its
line passed the delivery check; after a drifted line, one that asked another
part, two questions or none, the model words the missing part again,
`general_followup_repeat_reworded`), and every inherited recovery snapshot (hesitation,
watchdog fallback, re-ask) re-arms only the missing-part line while it is held.

Held words are never lost: if the call ends while the follow-up is held
(hang-up, silence halt, session deadline, withdrawal, candidate end), the
teardown commits the held first answer once, durably, exactly as baseline
would have (`general_terminal_flush`; `general_terminal_flush_skipped` when
the cursor moved or persistence halted, `general_terminal_flush_failed` when
the write failed). An accepted reply's boundary carries the planned question
line, and a spent S06 repeat / presence allowance on that reply never turns
the merged, answered words into an unanswered key
(`general_repeat_exhausted_kept`).

Evaluator bounds: each fragment contributes at most 2,000 characters and a
run of more than eight spoken-number tokens (an STT loop) is collapsed, so
the slot patterns stay linear on the event loop.

## Budgets and admission (shared, one source each)

* One bot-initiated probe per key across S07 + S13, three per call (S07's
  essential subset at most two): `PhoneSpontaneousProbeLedger`, reserved
  idempotently per logical exchange, never refunded (an unheard attempt is
  spent).
* Each follow-up also spends one existing answer re-ask (cap 2) under the
  combined per-key cap (3). Candidate-requested repeats keep their own reason.
* Time admission (`phone_spontaneous_probe_time_gate`): no new follow-up at
  420 s or more of connected time, once the key's episode used 45 s, with
  under 30 s of known session left, or when connected time is unknown.
* A coordinator that starts on restored progress (cursor > 0 or completed
  keys), or on a leg whose gate applied `consent.resumed` (S16's
  flag-independent `resumed_leg` fact, also at cursor 0), gets a fresh
  per-leg allowance under the default `PHONE_RECONNECT_PROBES=fresh` (owner
  choice 2026-11-29; rule table in the S07 runbook, "Restored and resumed
  legs"). A follow-up on the entry key (owed at the restored cursor) logs
  `general_reconnect_entry_key`. A key whose held first answer the terminal
  flush saved before the drop is completed and never followed up again; a
  failed flush leaves it owed, and it may be followed up once on the next
  leg. Under the rollback value `none` (also `off`, `false`, `0`) no new
  follow-up is asked on such a leg (`general_budget_unknown`), and S07
  refuses the same legs (`essential_budget_unknown`).
* Known residual: a part the candidate gave on an EARLIER leg (S23's
  early-answer ledger is per leg; restored turns are not read) is unknown on
  the new leg, so its missing part can be asked once there.
* When the allowance is spent the decision is `general_exhausted`, the commit
  consumes that exact object and the supplied part is accepted.

## Logs

`error_type="phone_general_followup"` with `error_category` in
`general_hold`, `general_exhausted`, `general_response_accepted`,
`general_slot_unresolved`, `general_fragment_kept`,
`general_fragment_resolved`, `general_interrupted_reask`,
`general_barge_in_answered`, `general_terminal_flush`,
`general_terminal_flush_skipped`, `general_terminal_flush_failed`,
`general_repeat_exhausted_kept`,
`general_held_dropped`, `general_owner_unsettled`, `general_not_delivered`,
`general_budget_unknown` (rollback value only), `general_reconnect_entry_key`,
`general_objective_guard`,
`general_hold_commit_skipped`, `general_connected_elapsed`,
`general_episode_elapsed`, `general_session_remaining`,
`general_time_unknown`, `general_early_partial_asked` (with S23 on: the bot has just
asked that very part as S23's partial ask, so no second ask of it), and an
integer `turn_index`. No text, slot values,
names, numbers or keys are logged.

## Known limits

* A mixed answer plus question to the interviewer abstains (baseline answers
  the question and advances); it is never probed in the same turn.
* If an inherited path other than the ones above moves the cursor while words
  are held, the held words stay in the transcript but not in the next key's
  boundary (`general_held_dropped`).
* With S09's `PHONE_DATED_ROLE_FACTS` on, a dated q8 is SPOKEN as the open
  "when would you realistically be able to join?" but S13 still evaluates
  it with the stored dated spec (`q8.notice_dated`): a bare "yes" is read
  as availability and only the notice period is followed up. Kept on
  purpose (bundle review A, minor): mapping the spoken form to
  `q8.notice_open` makes a bare "yes" UNCERTAIN, S13 then asks nothing and
  the call moves on with no notice period at all (measured in
  `tests.test_m036_clarification_wording_matrix`). The notice follow-up's
  answer also answers when the candidate can join, and the date is never
  spoken.
* Slot evidence is lexical and conservative by design; ambiguity abstains.
  Release evidence (precision, recovery, paired timing, blind warmth rating)
  comes from the bundle battery, not from this slice's unit tests.

## Rollback

Set `PHONE_M036_BUNDLE=off` (master rollback). Disabling S06 also disables
this slice at runtime.

## Tests

```powershell
Set-Location app\voice-livekit
python -m unittest tests.test_m036_general_followups tests.test_m036_question_slots tests.test_m036_repair_budget_races tests.test_m036_phone_simulator tests.test_codex_d_mixed_intent tests.test_phone_overlap_merge -v
```
