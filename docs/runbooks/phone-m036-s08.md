# M036 S08: carrier callback veto

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice ships dark. Local tests replay synthetic, RCA-shaped text with
recorded judge answers on a virtual clock; they do not measure how the
production judge model reads a real carrier message and do not authorize
activation. Qualify and release the complete M036 bundle together.

## Flags and rollback

| Flag | Default | Effective ON behavior |
| --- | --- | --- |
| `PHONE_M036_BUNDLE` | `off` | Master prerequisite (declared by S12/S05). |
| `PHONE_CARRIER_CALLBACK_GUARD` | `off` | Pre-human carrier-message callback veto (judge + legacy). |

Only trimmed, case-insensitive `on` enables a flag; unset, empty, `off`,
`false` and invalid values disable it. Master OFF overrides child ON. The
only reader is `phone.phone_carrier_callback_guard_enabled()`; browser/R1
never read it, and it is absent from `fly.toml`.

- OFF: the judge prompt bytes, `PROMPT_VERSION`, provider request, gate
  routing, latch state and log lines are the baseline's.
- ON, at identity / consent / consent_retry only, and only before a PERSON
  was confirmed:
  - the judge gets a copy of the prompt whose `not_now_busy` rule is limited
    to a live person and which says a recorded carrier / voicemail-system
    message is never `not_now_busy`: words that only say the person is not
    available are `unclear` (what the deterministic veto below makes of a
    busy verdict on them), and only a greeting or a recording instruction is
    `voicemail_machine`, as the OFF prompt already says (two synthetic
    examples added). The
    decision line's `schema` carries the version actually used
    (`pv:<PROMPT_VERSION_CARRIER>`), also on the judge-unavailable fallback
    line.
  - a `not_now_busy` verdict whose cited + post-question words read as a
    carrier message (`agent._carrier_callback_shaped`, joined across split
    finals) becomes `unclear` with `rejection_reason=carrier_callback_veto`:
    the gate re-asks or defers; it never offers a callback to the machine.
    While more speech is pending on a busy verdict, vetoed or not, the judge
    waits (bounded, the grant quiescence budget) and re-judges the fuller
    window. The veto applies only once the line is quiet or the wait budget
    is spent, so a person who answers right after a carrier prompt on the
    same leg ("...please hold." then "baad mein") is never re-asked over, and
    a marker in their final keeps the callback.
  - the legacy classifier (legacy mode and the judge-unavailable fallback)
    returns "unreadable" instead of a callback for the same shape, and the
    legacy identity reader's first `unavailable` verdict on it fails open to
    `unclear` (logged `phone_carrier_callback_veto` / `legacy` or
    `identity_legacy`, category only). The veto line is written only by a
    reading that routes the call: with an acting judge, the judge's own
    decision line (`rejection_reason=carrier_callback_veto`) records it, and
    `legacy` appears only when its fallback decides. At identity the legacy
    pre-check and the identity reader may each write one line for the same
    reply.
  - the legacy identity reader asks the carrier predicate on the first reply
    whatever its verdict, so carrier words read as `unclear` or `self` still
    leave the consent veto armed (only `unavailable` is re-routed).
  - the carrier's own words latch exactly as before (no new machine
    hang-up), but `HumanSpeechLatch.person_confirmed` stays False, so the
    veto stays armed for the carrier's next words. Any later accepted reply
    that is not carrier-shaped is a person again.
- Never changed: post-consent / callback_time / qna_close readings, machine
  classification (`_is_machine_text`, `_voicemail_shaped`), identity
  fail-open, consent / recording / opt-out wording, retry and no-answer
  charging.

A person marker anywhere in the window (I / me / my, he / she / they, a
question, a wh-word, "call me / call back", a day or time, a spelled-out or
bare time such as "after six", "after 6", "in an hour", "in ten minutes",
Hinglish "hoon / hun") keeps the existing callback path: "I'm sorry, I'm not
available right now" and "Sorry, this person is not available, call after
six." stay schedulable. "Leave / record a message" counts as a carrier only
with the system's own framing ("please leave...", "would like to leave...",
"...after the tone", "voice mail ... leave your message"), so a person's
"Driving, leave a message." stays schedulable. "Please call later" and
"after some time" are NOT person markers: carriers say them.

Rollback is the complete bundle's dark profile with the master OFF.

## Known limits (reported, not solved)

- The shape list is narrow by design (subject-anchored carrier phrases,
  forwarded / recording instructions, a few Hindi forms). A carrier wording
  outside it is not vetoed and behaves as the baseline.
- Irreducible residual: a relative who says only "I'm sorry, this person is
  not available." (no time, pronoun or question) reads exactly like the
  carrier message and is vetoed. Nobody is hung up and no retry is charged:
  the gate re-asks or defers, but that relative loses a schedulable callback.
  "Driving, please leave a message." from a person is the same kind of
  residual.
- The ON prompt has no production-model evidence yet: every local test
  replays scripted judge JSON. Before activation, S11's bundle battery must
  run the recorded bank plus the S08 human controls (`HUMAN` in
  `tests/test_m036_carrier_guard.py`) through the real judge model with the
  ON prompt; any increase in `voicemail_machine` (or any new `not_now_busy`
  loss) on a human control blocks release. A judged `voicemail_machine` still
  needs `_voicemail_shaped` words to act as machine (otherwise it is the
  weak-latch deferral, as today).
- Latency (ON only): a pre-human `not_now_busy` verdict on a turn that is
  still open waits up to the grant quiescence bound and makes a second judge
  call, also for a person's own split busy reply ("I'm a bit busy," + "call
  me at 6 pm": 2 calls instead of 1, callback still booked). The wait shares
  the `waits` budget with a later grant re-judge. Accepted for the dark
  slice; S11 measures it on the bundle battery.
- Prompt tripwire: `gate_judge._carrier_prompt` raises at import if the OFF
  prompt's `not_now_busy` rule line or the voicemail example anchor changes,
  so the phone worker fails to import (CI fails loudly) even with every flag
  OFF. Any slice that edits those prompt lines (S07 / S13 touch the prompt)
  must re-anchor `_CARRIER_BUSY_RULE_OFF` / `_CARRIER_EXAMPLE_ANCHOR`; S11's
  integration checklist must include this re-anchor check.
- Broader identity / post-consent machine redesign stays out of scope.

## Owner test (after the complete bundle release only)

One carrier-shaped pre-human message (no callback offered) and a separate
first-person human callback request (must remain schedulable), inside the
existing admitted owner-number limits.
