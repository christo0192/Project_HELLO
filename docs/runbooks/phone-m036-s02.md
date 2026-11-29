# Phone M036 S02: bounded, speech-aware first-audio recovery

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

Flag: `PHONE_WATCHDOG_SPEECH_PAUSE` (voice worker, phone app only). Effective only
when `PHONE_M036_BUNDLE` is also `on`; master OFF always wins. Both default OFF and
`fly.phone.toml` pins the child `"off"`. The flag is read once per call when the
screening coordinator starts. Code: `app/voice-livekit/phone_recovery.py` plus
marked `M036 S02` lines in `app/voice-livekit/agent.py`.

This slice is activated only as part of the full M036 bundle release, never alone.

## What changes when ON

The 4.0 s first-audio watchdog still decides when a reply has stalled. From the
moment it fires, one recovery episode owns the exchange:

| Step | Bound | Named exit when it cannot proceed |
|---|---|---|
| Force-cancel the exact stale handle | once per handle, at most 2 per logical exchange | `interrupt_refused`, `drain_failed`, `cancel_cap` |
| Wait for its drain | 1.0 s, then keep observing completion; nothing is spoken until it completes | `drain_unconfirmed` (10 s after qualifying quiet) |
| Hold while a candidate turn is being processed | the turn hook is running and has not armed its reply yet; nothing is spoken and no missing objective is declared | `turn_unresolved` (10 s of holding); a hook that ends without arming resumes the episode |
| Wait for real quiet | 1.5 s after the latest confirmed end-of-speech; 4.0 s when fresh speech arrived after the fire. No speak-regardless ceiling over transcribed speech | after 60 s of continuous transcribed speech the one fallback is released (`forced_release`, reason `speech_cap`) |
| VAD "speaking" with no words | 6.0 s without a transcript, counted from the later of the fire, the latest VAD start and the latest transcript: treated as noise or a stuck latch, the one interruptible fallback is spoken (never later than the baseline re-ask) | |
| Lost VAD end | reconciled only from a fresh VAD inference: not speaking, at least 1.5 s of silence | |
| Missing VAD inference heartbeat (latch set) | detected after 2.0 s | the one fallback is released 10 s after detection (`forced_release`, reason `missing_evidence`); `missing_evidence` only if the stale drain is still unconfirmed |
| Resolve the action | the CURRENT authorized reply snapshot, read just before speaking | `missing_objective` (no generic goodbye) |
| Speak one fallback | one per episode; a late-created reply that is already playing is not doubled | `first_audio`, `fallback_failed` (one attempt) |
| First worker output | alert at 2.0 s; healthy target <= 7.0 s from the quiet anchor | `fallback_no_output` (10 s after quiet; the fallback is cut) |

While an episode is active the silence ladder ("Are you still there?") defers to it.
The episode ends as soon as the fallback's first output is confirmed, so a wedged
fallback playout never holds the ladder; a playout error after that output is not
counted as a fallback failure.
A new candidate turn supersedes the episode (`superseded`); a continuation rearm keeps
the same episode as owner. Teardown retires it (`cancelled`). No exit ever marks the
call completed or declined.

OFF (or master OFF): the inherited path is byte-for-byte unchanged, including the
known 4.0 s + 6.0 s speak-over-a-monologue limit and the captured-snapshot fallback.
The only OFF-side effect is content-free timing keys (`started_mono`, `inference_*`,
`transcript_mono`) written to the shared speech-state dict, which inherited code
never reads; the turn hook is installed unwrapped.

## Logs (content-free)

`error_type=phone_m036_recovery`, `error_category` one of: `eligible`,
`eligible_adopted`, `ownership_transferred`, `drain_confirmed`,
`drain_timeout_observing`, `drain_completed_late`, `deferred_candidate_speaking`,
`missing_inference_detected`, `missing_inference_resolved`, `inferred_speech_end`,
`defer_released`, `late_stale_output_cleared`, `silence_deferred_to_recovery`,
`fallback_spoken`, `fallback_first_output_late`, `fallback_first_output`,
`recovery_output_gap`, `recovery_gap_over_target`, `held_for_turn_in_flight`,
`turn_hold_released`, `no_words_treated_as_quiet`, `forced_release`, `episode_exit`.
Fields: `rejection_reason` (cause or exit name), `phase`, `duration_sec`. Exits other
than `first_audio`, `superseded`, `cancelled` and `fallback_spoken` log at
warn level.

## Tests

```powershell
Set-Location <worktree>\app\voice-livekit
python -m unittest tests.test_m036_recovery tests.test_m036_timing_bank tests.test_phone_teardown tests.test_phone_drain -v
```

## Rollback

`PHONE_WATCHDOG_SPEECH_PAUSE=off` (or `PHONE_M036_BUNDLE=off`) restores the inherited
watchdog. Follow the Fly secret-shadowing rules in `phone-stt-shadow.md` section 8: fix
`fly.phone.toml` and deploy before unsetting any emergency secret. Change secrets only
when no call is live.
