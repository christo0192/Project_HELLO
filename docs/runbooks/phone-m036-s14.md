# Phone M036 S14: streamed-tail recovery (no half-spoken tail clause)

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

Flag: `PHONE_STREAMED_TAIL_RECOVERY` (voice worker, phone app only). Effective only
when `PHONE_M036_BUNDLE` is also `on`; master OFF always wins. Both default OFF and
`fly.phone.toml` pins the child `"off"`. The spoken recovery additionally needs S02's
owner (`PHONE_WATCHDOG_SPEECH_PAUSE`); with S02 off, S14 still holds the tail in whole
clauses but speaks nothing extra (`owner_disabled`). Code: `PhoneStreamedTailGate` and
`phone_streamed_tail_recovery_enabled` in `app/voice-livekit/phone.py`, the S14 section
of `app/voice-livekit/phone_recovery.py`, and marked `M036 S14` lines in
`app/voice-livekit/agent.py`.

This slice is activated only as part of the full M036 bundle release, never alone.

## The problem

An A0-streamed screening reply checks its tail chunk by chunk for the three hard
vetoes (`premature_closing`, `instruction_echo`, `compensation_drift`). On a veto the
inherited stream stops after the clean prefix and does nothing else. Because chunks
are released one token at a time, the prefix can end mid-clause or mid-question
("So what is your notice"), and the owed question is not asked until the candidate
speaks again.

## Scope of the guarantee

The guarantee covers the streamed TAIL: a tail clause is released whole or not at
all. It does not cover the A0 leading segment, which is released at its first clause
boundary or at its 48-character cap. When that lead (or a 120-character hold-cap
release) ends mid-clause, tail chunks that carry no clause punctuation are released
straight away, exactly as OFF, so the open clause can finish ("...about your" +
" work"); a veto then drops the rest and the owed question is still asked. If the
veto arrives before the clause finishes, the candidate hears the lead as OFF would.

## What changes when ON

| Step | Behaviour | Named result |
|---|---|---|
| Tail release | Chunks are held until the held text ends at a clause boundary (a sentence boundary once a question was released) or reaches 120 characters. The same three vetoes run over released + held text first. | clean replies stream the same text as OFF |
| Veto | The held clause is dropped whole; the rejected tail is never spoken. | `tail_truncated_<action>` (warn) with `rejection_reason` |
| Action `question_complete` | The complete sentences on the line ask the owed objective (`phone_generated_objective_covered` over the question clauses, plus a narrow imperative ask such as "Please tell me your notice period.") and the line ends on a sentence end: nothing is re-asked. | record exit `no_owed_recovery` |
| Action `no_safe_continuation` | The objective was asked in a complete sentence but the line ends on an unfinished clause after it (hold cap). No validated continuation exists, so nothing is invented. | record exit `no_owed_recovery` |
| Action `ask_owed` | The objective was not asked. A question mark alone does not count: a confirmation echo ("Got it, 30 days? That helps.") is not the objective. One tail episode on S02's controller owns the exchange. | `tail_eligible` |
| Prefix still has no first audio | The reply's 4.0 s watchdog owns it (its one fallback). | record exit `watchdog_owned` |
| Prefix drain | Left to play out on its exact handle, bounded by 4 s + 1 s per 8 released characters (max 30 s). Past that the exact handle is force-stopped through S02's cancel path. | `tail_prefix_drain_timeout`, then `drain_unconfirmed` if it never stops |
| Candidate barged into the prefix | Their turn owns what comes next. | `tail_prefix_interrupted` |
| Quiet wait | S02's quiet rules with the prefix-output end as the anchor floor: 1.5 s after the later of the prefix end and the candidate's last speech end, 4.0 s when the candidate spoke after the prefix. A running turn hook holds. | `superseded`, `turn_unresolved` |
| Before speaking | Callback, opt-out, closing latch, a new or revised exchange, a newer speech than the prefix (the reply handle or speech sequence moved) or a moved objective make the ask obsolete. A fallback already claimed for the generation is never doubled. A missing objective is a named failure. | `tail_superseded`, `tail_already_recovered`, `missing_objective` |
| Speak | The bare owed question (`fallback_without_prefix`): the prefix's acknowledgement is not repeated. One per generation, shared with the watchdog's fallback claim. | `fallback_spoken`, `fallback_no_output`, `fallback_failed` |

The record carries the generation captured when `llm_node` started, so a re-arm
during the stream cannot relabel a late node as current. A stale generation, a
different leg or an unknown action is rejected
(`tail_stale_rejected`); a second veto report for the same generation is ignored
(`tail_duplicate_rejected`). A new turn or teardown cancels the recovery task the
same way it cancels a watchdog.

OFF (or master OFF): the inherited A0 tail loop runs unchanged and the coordinator
hook is a no-op.

## Logs

`error_type=phone_m036_tail` (truncation, rejection) and `error_type=phone_m036_recovery`
(episode steps, the 4/1/2/7/10 s contract, gaps over 7 s). Tail episodes share the
watchdog's `recovery_output_gap` / `success` records and also emit their own
`tail_recovery_output_gap` with `tail_success` / `tail_gap_over_7s` counters, so
dashboards can split tail recovery from watchdog recovery. Only fixed identifiers and
numbers: `error_category`, `rejection_reason`, `phase`, `duration_sec`, `option_count`
(released prefix length). No text, names or identifiers.

## Known risks

* A custom recruiter objective has no semantic contract, so any complete question on
  the line counts as asked there (a confirmation echo could suppress the owed ask).
  The eight standard screening objectives are checked semantically.
* Before the recovery speaks, the shared first-audio event is cleared (as in S02). A
  candidate final that lands in the recovery's pre-first-frame window (TTS
  first-frame latency) is treated as a continuation fragment (revision) rather than a
  new exchange. The window is small and no visible harm was found.
* The recovery task is created inside `llm_node`, so it inherits the SDK's speech
  handle context variable. `tests/test_m036_tail_sdk_contract.py` pins (real SDK,
  CI step, skips rejected) that `say()` and `wait_for_playout()` never read it and
  that the task is not linked to the prefix handle.

## Rollback

Set `PHONE_STREAMED_TAIL_RECOVERY=off` (or the master off) and restart the phone worker.
