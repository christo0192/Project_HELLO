# M036 S08: carrier callback veto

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
    to a live person and which lists recorded carrier / voicemail-system
    wording as `voicemail_machine` (two synthetic examples added). The
    decision line's `schema` carries the version actually used
    (`pv:<PROMPT_VERSION_CARRIER>`), also on the judge-unavailable fallback
    line.
  - a `not_now_busy` verdict whose cited + post-question words read as a
    carrier message (`agent._carrier_callback_shaped`, joined across split
    finals) becomes `unclear` with `rejection_reason=carrier_callback_veto`:
    the gate re-asks or defers; it never offers a callback to the machine.
    While more speech is pending on a busy verdict, the judge waits (bounded,
    the grant quiescence budget) and re-judges the fuller window.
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
question, a wh-word, "call me / call back", a day or time) keeps the existing
callback path: "I'm sorry, I'm not available right now" stays schedulable.

Rollback is the complete bundle's dark profile with the master OFF.

## Known limits (reported, not solved)

- The shape list is narrow by design (subject-anchored carrier phrases,
  forwarded / recording instructions, a few Hindi forms). A carrier wording
  outside it is not vetoed and behaves as the baseline.
- With the prompt ON the judge may call a carrier message
  `voicemail_machine`; that verdict still needs `_voicemail_shaped` words to
  act as machine (otherwise it is the weak-latch deferral, as today).
- Broader identity / post-consent machine redesign stays out of scope.

## Owner test (after the complete bundle release only)

One carrier-shaped pre-human message (no callback offered) and a separate
first-person human callback request (must remain schedulable), inside the
existing admitted owner-number limits.
