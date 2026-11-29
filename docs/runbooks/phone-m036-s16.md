# Phone M036 S16: natural reconnect and the opening seam

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

Two phone-only switches. Both default to off and are pinned `"off"` in
`app/voice-livekit/fly.phone.toml`. Each one works only when the
`PHONE_M036_BUNDLE` master is also on. If the master is off, both stay at
baseline even when a child switch is on. Neither switch is in `fly.toml`
(browser), the API, R1 or `prompting.py`.

| Switch | What it changes when ON |
|---|---|
| `PHONE_NATURAL_RECONNECT` | Changes legs whose gate **applied** `consent.resumed`: one continuity line replaces the cold role line, the question still owed at the server cursor is asked once, and a bare "yes" to the rejoin line is not taken as an answer. |
| `PHONE_OPENING_SEAM` | On fresh calls, cleans the model's role line and first question when they are read, before anything is spoken or rendered: no hand-over fiction and no repeated "let's get started" lead-ins. |

## PHONE_NATURAL_RECONNECT

- **Authority stays with the gate.** The leg counts as resumed only when the
  gate's event list contains an applied `consent.resumed`. All of these keep
  the baseline line `Before we dive in, just to confirm — …` and the baseline
  Q1 path:
  - a fresh call (disclosure path)
  - a fail-open resume (answer or resume unconfirmed)
  - a refused resume (terminal or superseded; no screening runs at all)
  - a leg whose cursor owes no question
- **Continuity line.** The resumed leg speaks
  `PHONE_RECONNECT_CONTINUITY_TEXT`: "Hi, it's Christy again. Sorry, we got
  cut off. Let's pick up where we left off."
  - It is ordinary fixed copy. It asks no question and says nothing about
    consent or recording.
  - It is registered as gate copy, so it is never a screening turn, a
    boundary, or `latest_assistant`.
  - The Legal lines are unchanged.
- **Owed question.** The question at the server cursor is rephrased while the
  continuity line plays (`phone_rephrase_reconnect_question`: no greeting, no
  "first question", no role restatement, no second apology). Any miss
  speaks the verbatim planned text. The answer binds to the cursor key exactly as before.
- **Rejoin acknowledgement.**
  - A bare acknowledgement is dropped as `phone_turn_drop` /
    `reconnect_rejoin_ack` and is not counted as a logical turn. Examples:
    "Yes", "Okay sure", "Haan ji, I can hear you", "Sorry, the network
    dropped", "Hello, can you hear me?", "Haan ji bolo", "Yes, tell me",
    "Am I audible?".
  - This applies while the continuity line is the latest bot line, or when
    the turn's VAD start is before the owed question began.
  - Any real words disarm the drop for the rest of the leg ("I'm busy",
    "call me later", "stop", an answer), and they take the normal supported
    route: callback, withdrawal, answer. A "No" is never treated as an
    acknowledgement.
- **Prompt.** The bounded history replay (`RESUME_MAX_TURNS`, clipped) is
  unchanged. Only its closing sentence changes, from "briefly re-establish
  the role and say you will continue" to "do not greet again or restart".
- **Not changed:**
  - consent, identity, recording or redial policy
  - admissions
  - existing per-key re-ask budgets (they still start per leg, as on
    baseline)
- **Resumed-leg fact for other slices.** Whatever the switch, the per-leg
  seam records `resumed_leg` (the flag-independent
  `phone.phone_leg_consent_resumed(result)`). Follow-up allowances (S07,
  S13) read that fact, not `leg`, even with this switch off: by default
  (`PHONE_RECONNECT_PROBES=fresh`, M036 lane L) they get a fresh per-leg
  allowance on a resumed leg; the rollback value `none` makes them fail
  closed there.
- **Logs, content-free:**
  - `phone_reconnect_seam` / `continuity_armed`
  - `phone_q1_prefetch` / `reconnect_rephrased` or `reconnect_verbatim`
  - `phone_say_after_close` / `preloop_reconnect_continuity` (hang-up during
    the line)
  - `phone_turn_drop` / `reconnect_rejoin_ack`

## PHONE_OPENING_SEAM

- **Role line.** `phone_compose_role_opening` cuts a trailing hand-over
  clause from the model's role line, for example ", so I'll hand things over
  for the questions now."
  - If transfer wording is still left ("hand over", "colleague", "someone
    else", "pass you"), or the line no longer names the exact role cleanly,
    the draft is rejected and the fixed role line is spoken.
  - The instruction sent to the model is byte-identical ON and OFF.
- **First question.** `phone_rephrase_first_question` removes leading
  lead-ins from the rephrased Q1 before the audio prefetch renders it, so the
  rendered text and the spoken text are the same string. Examples: "Let's
  jump right in —", "To get us started,", "My first question is".
  - Only a lead-in followed by its own separator is removed.
  - If no single speakable question is left, the draft is used unchanged.
  - The prefetch cursor and key are unchanged.
- **Open check before release.** The shorter role line is also the mask for
  the Q1 rephrase and audio prefetch. The bundle battery must compare the
  `phone_q1_prefetch` outcomes (prerendered vs timeout or
  render_unavailable) and the role-end to Q1 first-audio gap ON vs OFF.

## Turn on / turn off

The switches are only part of the bundle release (S11). Do not flip them
alone.

- **Rollback:** set `PHONE_NATURAL_RECONNECT=off` or `PHONE_OPENING_SEAM=off`
  (or the master off). Follow the secret-shadowing note in
  `phone-stt-shadow.md` §8: fix `fly.phone.toml` and deploy before you unset
  any emergency secret.
- **Kill criteria:**
  - a resumed leg plays the continuity line twice
  - Q1 is skipped or asked for the wrong key
  - a real answer is dropped as `reconnect_rejoin_ack`
  - the role line is spoken without the exact role
