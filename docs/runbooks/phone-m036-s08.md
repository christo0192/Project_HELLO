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
| `PHONE_CARRIER_CALLBACK_GUARD` | `off` | Pre-human carrier-message callback veto (judge + legacy) and grant veto (judge); judge request bytes unchanged. |

Only trimmed, case-insensitive `on` enables a flag; unset, empty, `off`,
`false` and invalid values disable it. Master OFF overrides child ON. The
only reader is `phone.phone_carrier_callback_guard_enabled()`; browser/R1
never read it, and it is absent from `fly.toml`.

- OFF: the judge prompt bytes, `PROMPT_VERSION`, provider request, gate
  routing, latch state and log lines are the baseline's.
- ON or OFF, the judge request is byte-identical (same system prompt, same
  `PROMPT_VERSION`, same DATA) at every phase. The first cut sent a
  carrier-aware copy of the prompt at the pre-human phases; on the real judge
  model it refused willing consent that today's prompt grants (lane I: the
  worker's captured consent request for "Yes" then "Please" was granted by
  today's prompt and judged `unclear` by the copy, on the same data), so the
  copy was removed. The human consent judgment is exactly today's; the
  carrier vetoes below are a separate, deterministic reading of the words
  that can only take a callback or a grant away.
- ON, at identity / consent / consent_retry only, and only before a PERSON
  was confirmed:
  - a `consent_granted` verdict whose own evidence utterance reads as a
    RECORDING SYSTEM (`agent._carrier_grant_shaped`: "please leave a
    message", "... after the tone / beep", "at the tone", "when you have
    finished recording", "your call has been forwarded / diverted",
    "automated voice messaging"; no person marker anywhere in the window)
    becomes `unclear` with `rejection_reason=carrier_grant_veto`. Carrier
    STATUS words ("the number / person you are calling...", "aap jis
    number...", "this number is not reachable") never veto a grant, because
    a willing person can echo them ("Haan, aap jis number pe call kar rahe ho
    wahi hai, boliye"). Carrier words in any other utterance never take a
    person's yes away, and the grant veto is never armed again once an
    identity reply of the call was judged `identity_confirmed`
    (`_GateJudgeWiring.note_identity_verdict`). A vetoed grant re-asks once,
    then defers (`deferred_pre_disclosure`); never a machine hang-up, never a
    callback.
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
- The judge reads carrier wording as it does today. Carrier words outside
  the narrow shape list that today's judge calls `not_now_busy` still get
  today's callback offer, and carrier words it calls `voicemail_machine` take
  today's machine path (which still needs `_voicemail_shaped` words to act).
  Nothing is looser than today; the veto only removes.
- Latency (ON only): a pre-human `not_now_busy` verdict on a turn that is
  still open waits up to the grant quiescence bound and makes a second judge
  call, also for a person's own split busy reply ("I'm a bit busy," + "call
  me at 6 pm": 2 calls instead of 1, callback still booked). The wait shares
  the `waits` budget with a later grant re-judge. Accepted for the dark
  slice; S11 measures it on the bundle battery.
- The grant veto has never fired on a real judge answer: in the lane I banks
  today's judge granted 0 of 62 carrier, voicemail and IVR items. It is
  defence in depth, tested on recorded and synthetic answers. With the judge
  unavailable at identity (legacy fallback), the identity disarm is not
  seen; only the narrow recording shape and the person markers protect.
- No prompt tripwire remains: S08 no longer edits the prompt, so other
  slices' prompt edits need no S08 re-anchor.
- Broader identity / post-consent machine redesign stays out of scope.

## Owner test (after the complete bundle release only)

One carrier-shaped pre-human message (no callback offered) and a separate
first-person human callback request (must remain schedulable), inside the
existing admitted owner-number limits.
