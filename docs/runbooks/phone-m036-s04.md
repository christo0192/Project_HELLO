# Phone M036 S04: stale-reply cancellation before any output

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

Flag: `PHONE_STALE_REPLY_CANCEL` (voice, phone worker only). Default `off`;
`fly.phone.toml` pins `off`. It acts only when `PHONE_M036_BUNDLE=on` too.
It also needs S01 (`PHONE_INTERRUPTED_CREDIT_GUARD`), S02
(`PHONE_WATCHDOG_SPEECH_PAUSE`) and the active continuation router (toolless
turns, `PHONE_OBJECTIVE_PREEMPTIVE` off). With any of them missing it is inert
and logs one `phone_m036_stale_cancel` / `inert` line naming the reason
(`requires_credit_guard`, `requires_recovery_owner`,
`requires_continuation_router`). Master OFF always wins.

Module: `app/voice-livekit/phone_stale_cancel.py` (pure stdlib). Wiring:
`agent.py` (`_m036_stale_canceller`, the coordinator lines marked `M036 S04`,
the VAD / transcript / speech-created hooks) and one frame seam in
`phone.py` `tts_node`.

## What it fixes

The candidate pauses mid-answer, the turn commits, a reply is generated for
the first half, and the candidate goes on talking. livekit-agents 1.6.4 only
cancels that reply when the continuation's turn commits: its word floor runs
before the new STT final is added to the transcript it counts. A reply whose
first TTS frame lands between the continuation's final and its commit (the
0.8-2.0 s end-of-turn delay) plays into the pause and is cut a moment later
("Got it, so wh-").

## What it does when ON

- Holds one cancellation candidate per fresh resumption: a VAD start after the
  reply was armed, while that reply has released no TTS frame and the line is
  not speaking.
- Abandons it on an early VAD end (< 0.8 s), the reply's first frame or
  output, or a newer reply.
- Cancels only with >= 0.8 s sustained VAD AND >= 3 newly observed content
  words from that resumption. Acknowledgement, filler and yes/no tokens never
  count ("yes yes yes", "hmm hmm hmm", "Yes I am"); a final that repeats the
  previous answer does not count. Only STT finals count: interim transcripts
  are ignored (the 1.6.4 Sarvam stream, including the S03 Saaras v4 profile,
  sends finals only, and an unstable interim must never cancel a reply).
- Re-checks synchronously, immediately before `handle.interrupt(force=False)`:
  exact handle, generation, leg, phase, frame/output state, the recovery
  owner, the per-exchange cap and the flags. Never `session.interrupt()`,
  never `force=True`, never a `say()` line or a non-interruptible handle, never
  a gate, consent, identity, callback, withdrawal, name-confirmation, Q&A or
  closing line, and only an advance/ask reply whose exchange is known.
- At most two pre-output cancellations per logical exchange, counted in S02's
  per-exchange counter (shared with S02's own cancellations), and S04 never
  spends the last shared slot: it is reserved for S02's recovery of a later
  stalled or empty reply in the same exchange (`recovery_reserve`). In
  practice S04 cancels at most once per exchange, and only while S02 has not
  cancelled there. Refused, nothing is cancelled; the SDK's own rules apply.
- Marks the reply `superseded_before_output`; rejects its late frames until the
  exact handle completes. The veto matches the exact cancelled handle's own
  speech stream (the SDK speech-handle context), so a `say()` line spoken
  under the same generation (a nudge, a closing retry, a fallback) is never
  silenced. Restarts the same generation's first-audio deadline so it is due
  4.0 s after the resumption's own VAD end (never less than 1.5 s from the
  cancellation; the full 4.0 s if the candidate is still speaking), which
  keeps recovery inside the binding 4.0 s budget and still gives the
  continuation time to commit; routes the continuation turn to the same
  logical exchange, where S01's nothing-played path keeps the words and the
  still-owed key. If the continuation never commits, S02 adopts the cancelled
  handle (never re-cancelled or re-counted, its drain observed) and owns one
  bounded fallback.

Audible interruption thresholds, endpointing, VAD settings and preemptive
generation are unchanged.

## How often it can act (honest scope)

Only when the resumption's STT final arrives before the reply's first TTS
frame. On the legacy stream the final lands about 0.87 s after the
resumption's speech ends, so the earliest it can act is about 1.7-2.0 s after
the reply was armed. TTS synthesis starts when the reply is scheduled, not
when the candidate falls silent, so a normal reply often has its first frame
by then. Expect it to fire on early, short resumptions during slower replies,
not on most talk-over. The deterministic bank shows it firing at a 0.3 s
resumption with a 2.6 s first frame, and on two patterns (one correction
final; two short finals that only together reach three content words) with
slower replies. It does not fire at 0.8, 1.5 or 2.5 s with a 2.6 s first
frame. Real streamed rehearsals must still show it firing before the bundle
qualifies; if it never fires there, S04 must be reported as ineffective.

## Logs (content-free)

`error_type=phone_m036_stale_cancel`, `error_category` one of
`superseded_before_output` (`duration_sec` = time since the resumption began,
`option_count` = cancels on this exchange), `candidate_abandoned`
(`rejection_reason`), `cancel_cap_reached`, `late_frame_rejected`,
`recovery_reserve_kept`, `continuation_routed`,
`ownership_transferred_to_recovery`, `inert`.

## Rollback

Set `PHONE_STALE_REPLY_CANCEL=off` (or master OFF). Disabling S01 or S02 makes
it inert automatically.

## Tests

```
cd app/voice-livekit
python -m unittest tests.test_m036_preoutput_cancel tests.test_m036_timing_bank tests.test_phone_overlap_merge tests.test_barge_in_bank tests.test_phone_gate_turn_barrier -v
PHONE_STALE_REPLY_SDK_REQUIRED=1 python -m unittest tests.test_m036_stale_reply_sdk -v   # real SDK venv
```
