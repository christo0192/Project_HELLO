# M036 S07: essential-answer repair (pay, notice)

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice is dark by default. It is effective only when all three literal
switches are `on`: `PHONE_M036_BUNDLE`, `PHONE_ESSENTIAL_ANSWER_REPAIR` and
its prerequisite `PHONE_REPEAT_PRESENCE_REPAIR` (S06 owns the arbiter and the
commit-side decision consumer). Values are trimmed and case-insensitive;
unset, empty, `false`, invalid values and `off` disable it. The master always
overrides the child. `fly.phone.toml` pins the child `"off"`; the flag is
never in `fly.toml` or any API manifest. No independent candidate activation
is authorized: it ships only inside the qualified bundle.

## Behavior when ON

One narrow predicate, `phone.phone_essential_repair_kind`, is registered at
rank 4 (`narrow_essential_repair`) of the S06 clarification arbiter. It
returns `notice` or `compensation` only when ALL of these hold:

* the owed objective is a compensation or notice / joining question;
* the reply is not a repeat / presence control (S06 outranks it);
* the inherited turn dimensions read answered, with no answer evidence, no
  compensation slots, no question, no clarification, no decline and an
  `unrelated` topic;
* the reply is a complete substantive declarative sentence (at least seven
  words, `PHONE_ESSENTIAL_MIN_TOKENS`, not ending mid-thought);
* the reply is not written in a non-Latin script and does not open on a
  back-reference ("That works for me", "It should be manageable");
* the reply carries no digit, no number word and none of the answer, stance,
  decline, hold, back-reference or line-quality vocabulary
  (`_ESSENTIAL_ABSTAIN_WORDS`). The list covers dates (month and weekday
  names, ordinals, "tomorrow", "fortnight", "whenever", "free"), part answers
  ("works", "fine", "manageable"), stances and declines ("market", "trend",
  "leave", "skip", "decide", "jump", "better", "talk"), not employed
  ("graduation", "exams", "housewife", "preparing"), second-person address
  ("you", "aap") and romanised Hindi number, time and function words
  ("teen", "hafte", "kal", "hai", "mujhe", "theek").

The inherited `unrelated` label alone is never the trigger: "Negotiable",
"Zero variable", "I am not currently employed", "It depends", "Yes" and
"I'm a fresher" all read `unrelated` there and are never repaired. Numbers of
any shape ("980 lakhs", "1:30", "fixed 6", "two crore") are audit signals,
never triggers: nothing is inferred, converted or read back.

The hook runs after the delivery gate and before the answer gate, i.e.
before `pending.update`. It applies only when the ask was delivered (the
latest line covers the objective, playout completed, not interrupted, not an
overlap, no delivery / interrupted cap forced advance), no protected flow
(withdrawal, stop, callback, identity, conflict) owns the turn, the previous
answer's commit is not still in flight, and no other machinery owns the
exchange (revision 1).

When it holds, nothing commits and the reply is fixed copy (screening copy,
not Legal wording):

| Objective | Line |
|---|---|
| names "notice period" | Sorry, I didn't quite catch that. Could you say your notice period once more? |
| any other essential ask | Sorry, I didn't quite catch that. + the owed question, verbatim |

The targeted notice line asks only the notice duration. When the planned
notice question is compound (for example "...would you be able to start by
November 10th?", 88 of the 115 production plans), the start-date part is not
re-asked after a repair. This is intended: the owner treats the joining date
as unknown, and dated facts belong to S09.

### A correction of the previous answer (lane D, 2026-11-29)

Asked the notice period (or pay), a candidate sometimes corrects the PREVIOUS
answer instead: "Sorry, correction: five years, not six." Before lane D that
was saved as the notice answer and the real notice answer landed later.
`phone_essential_self_correction` treats such a reply as the one essential
repair, with its own lead:

| Objective | Line |
|---|---|
| names "notice period" | Thanks for correcting that. Could you tell me your notice period? |
| any other essential ask | Thanks for correcting that. + the owed question, verbatim |

It fires only when every condition holds (else the inherited path runs,
exactly as before lane D):
- an explicit correction marker ("correction", "I meant", "I misspoke",
  "let me correct", "I made a mistake");
- the reply is TIED to an earlier answer: a number right before an
  experience unit ("five years", "12 years"), or a content word shared with
  the previous exchange's candidate text that could not itself be a notice
  or pay answer ("team", "operations"). A bare marker ("Sorry, correction:")
  is never tied, so it never fires on its own;
- no word of the essential topic (notice, days, join, CTC, lakhs, ...), no
  refusal word (continue, withdraw, apply, ...), no other word that could be
  a notice or pay answer or stance ("ASAP", "free", "negotiable", "fresher",
  "working", "now", "market", ...), no number that is not tied (a bare
  "twelve" could be the pay itself; "not six" as the contrast is allowed),
  no question, clarification, decline, answer evidence or slot.

A pre-audio fragment that continues a held correction ("...five years," |
"not six years, I counted wrong.") is the same turn while the joined text is
still a correction: the thank-you line is kept, no second repair is spent,
nothing commits. If the joined text brings the notice answer, the inherited
continuation path owns it. The earlier answer's saved record is never
rewritten; the correction stays in the per-item transcript in spoken order
(the scorer reads that), and with S01 on it also rides the next boundary
payload as a carried turn (payload only: with per-item rows present the
boundary RPC stores no turns).

## Time admission (shared with S13)

A NEW repair is refused (baseline path, logged) when any of these holds, via
`phone.phone_spontaneous_probe_time_gate` (constants once in `phone.py`):

* connected elapsed time is 420 s or more (`essential_connected_elapsed`);
  connected time is measured from the session's answered anchor, so the
  consent leg counts;
* the key's episode (from its first candidate final seen by the hook) has
  used 45 s or more (`essential_episode_elapsed`);
* the known session limit (`SESSION_MAX_RESIDENCY_SEC`) leaves under 30 s
  (`essential_session_remaining`);
* connected time is unknown (`essential_time_unknown`).
* only under the rollback value `PHONE_RECONNECT_PROBES=none` (also `off`,
  `false`, `0`): the coordinator started on restored progress (cursor > 0 or
  completed keys) or on a leg whose gate applied `consent.resumed` (S16's
  flag-independent `resumed_leg` fact) (`essential_budget_unknown`, shared
  with S13 through `_probe_refused_on_restored_leg`). See "Restored and
  resumed legs" below for the default.

### Restored and resumed legs (M036 lane L, owner choice 2026-11-29)

`PHONE_RECONNECT_PROBES` is a bundle configuration value (no child flag),
read once per coordinator and only while S07 or S13 is effective. The default
`fresh` gives such a leg a fresh allowance for that leg: the repair runs
exactly as on a never-dropped leg, inside the same per-leg caps (one per key,
three per leg, two essential per leg) and S20's per-leg ledger, and the
420 s window counts from this leg's answered anchor (it restarts on every
leg; the owner accepted this). Nothing is stored and the database is not
touched, so the caps count per call-back:

| Situation on the new leg | S07 repair / S13 follow-up |
|---|---|
| Call never dropped | unchanged (the value is never consulted) |
| Key saved before the drop | never: it is completed and is never the current key again |
| Entry key (owed at the restored cursor) | once on this leg; logged `essential_reconnect_entry_key` / `general_reconnect_entry_key` because an earlier leg may already have asked it (worst case: heard once more per drop) |
| Key after the entry key | once on this leg (never current on an earlier leg) |
| Second reply on the same key, same leg | `essential_exhausted` / `general_exhausted` |
| `PHONE_RECONNECT_PROBES=none`, master off or child off | today's behaviour |

Only the entry key can have been probed on an earlier leg: the cursor moves
only on a server-confirmed commit, and S07 / S13 abstain while a commit is
in flight. Bounds per conversation: a question is asked at most
1 + (resumed legs that enter on it) times; "heard twice" events are at most
the number of resumed legs; total probes are at most 3 per leg. An
unrecognised value keeps `fresh` and logs one content-free
`phone_reconnect_probes` / `reconnect_probes_unrecognized` warning, only on
a restored or resumed leg (a never-dropped leg stays byte-identical).

A held line that is already authored is not re-checked (its split final keeps
the same line). Answers are never truncated to satisfy the guard.
## Budgets (all existing caps unchanged)

* Spends one existing answer re-ask (cap 2) under the combined per-key cap
  (answer + drift + interrupted, 3).
* Reserves the shared bot-initiated probe ledger
  (`PhoneSpontaneousProbeLedger`): one per key, three per call, essential
  subset two per call. S13 reuses the same ledger. Constants live once in
  `phone.py`.
* Reservation is idempotent per logical exchange (`essential:<id>:<key>`). A
  further unrelated final while the held line is still pre-audio is the same
  turn (`essential_fragment_kept`): no second count, no commit. A spent or
  unheard repair is never refunded by later finals.
* When the predicate matches but any allowance is spent, the decision is
  `essential_exhausted`: the inherited path advances once, the commit
  consumes that exact decision object, and the inherited disposition mapping
  records the key `asked_unanswered` with the raw words kept.

## Logs

`error_type="phone_essential_repair"` with `error_category` in
`essential_hold`, `essential_exhausted`, `essential_fragment_kept`,
`essential_owner_unsettled`, `essential_hold_commit_skipped`,
`essential_connected_elapsed`, `essential_episode_elapsed`,
`essential_session_remaining`, `essential_time_unknown`,
`essential_budget_unknown` (rollback value only),
`essential_reconnect_entry_key` (a repair admitted on a restored leg's entry
key; an upper bound on "heard twice" events, since it also fires when the
earlier leg never repaired that key), and an integer `turn_index`. No text, names, numbers or keys are logged.

## Known limits

* A short answer ("Thirty days.") said while the repair line is still
  pre-audio takes the inherited not-yet-delivered path (one interrupted
  re-ask of the same key) before it is credited; it is never credited to a
  wrong key.
* Connected time is measured from the current leg's answered anchor; a
  reconnect leg does not add the earlier leg's time (the window restarts on
  each leg; owner choice 2026-11-29, no stored record).
* A drop while a repair is held loses the held first answer (S07 has no
  terminal flush, unlike S13): the key is owed again on the next leg and may
  be repaired once more there (inside the accepted bound).
* The `delivery_cap_exhausted` and `interrupted_cap_forced_advance` terms of
  the delivery proof are implied by the other terms in every reachable
  schedule (a capped delivery gate means the ask was off-objective; a forced
  interrupted advance means playout was not complete). They are kept as
  defense in depth; their schedules are tested, but removing either alone
  cannot change an outcome.
* The ledger is in-memory per coordinator run (per leg); no cross-leg
  counter exists without new durable data (the `record_phone_probe` RPC is a
  later hardening option, not used).

## Rollback

Set `PHONE_M036_BUNDLE=off` (master rollback). Disabling S06 also disables
this slice at runtime.

To stop only the repairs and follow-ups on reconnect legs, set
`PHONE_RECONNECT_PROBES=none` on the phone worker (`fly.phone.toml` pins
`"fresh"`). The worker fingerprint changes with it. The voice
`configRollback` block names `"PHONE_RECONNECT_PROBES": "none"`, so the
release tool generates and validates the `rollback:PHONE_RECONNECT_PROBES`
state (all-on plus `none`); see the bundle runbook section 5 for the
commands and its fingerprint row. The tool accepts only the exact value
`none` (the worker also reads `off` / `false` / `0` as the rollback).

## Tests

```powershell
Set-Location app\voice-livekit
python -m unittest tests.test_m036_essential_repair tests.test_m036_repair_budget_races tests.test_codex_b_durable_outcomes tests.test_codex_d_mixed_intent tests.test_phone_overlap_merge -v
```
