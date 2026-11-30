# M037 staged role-play: parked

Status on 2026-11-30: **switched off in production and parked.** Production runs the previous
role-play flow again. The staged code stays on `main`, dormant behind its two switches, so the
previous flow is unchanged while it is off. This pull request is the place to continue the work
when there is time. Nothing here should be merged as it stands.

## What M037 is

A 25-minute staged role-play for the R1 interview: discovery, then the time and value objections,
then pricing, then the decision. Hidden persona facts, pre-written hints in three strengths, scripted
enrolment sentences, and for HR a call map and a second score. Merged in #460, #473, #477, #478,
#483, #485, #486 and #487.

## Why it was parked

It passed every offline gate and every scripted run with real model replies. The first real voice
call, made by the product owner playing a passive and confused candidate, went badly:

- **She led the call.** The learner ran her own agenda (a new question, objection or fact on most
  turns) where a real prospect reacts to the advisor.
- **Facts without probing.** A hidden fact was told on her third turn to a question that was not
  about her, and the fact sentences were heard twice in that turn. Hints then fired on each passive
  reply, four in the first three minutes, as stand-alone sentences.
- **Scripted lines outranked the conversation.** Direct questions were answered with a stage line
  or a hint, a request to repeat was skipped when the stage changed, and requests to explain her
  question got the same abstract question reworded.
- **She enrolled without being asked.** An ordinary interest question was read as an enrolment ask,
  and the conditional yes followed although three of four objections were unresolved.
- **Pacing.** Stages closed after a few exchanges, so the role-play took 12 minutes of 25.
- **Smaller defects.** A pricing line referred to a range she had never told; three dropped
  sentences were posted as guard rows; the interviewer's hand-over line began with a stage
  instruction; no assessment had been written 13 minutes after the call.

Reply speed was acceptable (about two seconds on a typical turn).

These causes are a first reading of the call map and transcript. They were not yet confirmed in the
code: the investigation was stopped when the work was parked.

## Why the tests did not catch it

- The scripted candidates were written to the design, so they asked what the design expected. None
  said only "okay", asked her to repeat, or asked what she meant.
- The checks counted rule violations (price too early, a yes too early). None judged whether a reply
  made sense after what had just been said.

## Direction for the rework

1. She responds to what was just said first: answer the question, repeat on request, explain in
   plain words. A stage move or hint never replaces that.
2. The candidate leads. Stage moves wait for a natural opening; the clock is only a backstop.
3. Hints are rare, later, and woven into a real reply.
4. A hidden fact is told only to a real question about her situation.
5. Enrolment needs a real ask and real engagement. A candidate who agrees with everything and asks
   nothing does not get a yes.
6. Authored lines are rewritten in plain spoken English and never refer to something not yet said.

## Before it is switched on again

- A model-driven, unscripted candidate that includes passive, confused and off-script behaviour,
  judged by reading whole transcripts as a listener.
- The same candidate turns run through the previous flow and the staged flow, side by side.
- A real voice call by the owner before any candidate meets it.

## Switching it on for a test

See "The staged switches and rollback order" in `docs/runbooks/r1-operations.md`. In short: pause R1,
`select screening_v2.r1_set_staged_rollout('staged')`, set the two mode switches, unpause. Rollback is
the same in reverse, database first.
