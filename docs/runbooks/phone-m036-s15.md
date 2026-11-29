# M036 S15: delivered Q&A invite and bounded goodbye

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice is dark by default. It requires both `PHONE_M036_BUNDLE=on` and
`PHONE_DELIVERED_QNA_CLOSE=on`. Values are trimmed and case-insensitive;
unset, empty, `false`, invalid values and `off` disable the child. The master
always overrides the child. The flag is read once per call leg. No independent
candidate activation is authorized: it ships only inside the M036 bundle.

## Behavior when ON

**The invite must be heard.** When the last planned answer is committed the
closing state stays `WIND_DOWN_PENDING` (authorization is not delivery). The
"any questions?" invite moves the call to `CANDIDATE_QNA` only when its own
playout callback reports an uninterrupted line that is actually invite-shaped
(a question about questions, no sign-off after it). Toolless commits that land
after the invite already played are matched from the recent callbacks.

**Failed invite, one fixed re-invite.**

| Invite outcome | What happens |
|---|---|
| Delivered (an uninterrupted fresh line that ends on a question, or carries an invite phrase, with no sign-off after it) | Q&A opens (`invite_delivered=True`). |
| Interrupted by a question, decline, stop or callback | The candidate's words are kept and routed by the ordinary Q&A rules; Q&A opens with `invite_delivered=False`. |
| Interrupted by a filler or acknowledgement ("Sure.", "Okay") | The fixed re-invite is spoken once as the reply. |
| Drifted (another line played, not ending on a question) or empty/rejected generation | After the 1.5 s quiet grace and the first-audio watchdog (a newer fallback handle wins), the fixed re-invite is said once. Any fresh candidate speech inside the grace (speaking, or a speech end) cancels it: their turn or the silence ladder owns the invite. |
| Silence over an undelivered invite | The silence loop says the re-invite once, then the usual Q&A nudge and close. |
| Re-invite also fails | Q&A opens with `invite_delivered=False`; there is never a second re-invite. |
| Q&A opened but no attempt's question was ever heard (every attempt cut before "any questions" played) | The candidate's FIRST non-question reply in Q&A (a remark the judge reads as OTHER, or a bare "Yeah") gets the fixed invite once, as fixed copy: "Thank you for sharing that. " + the re-invite (a remark) or the re-invite alone (a bare yes), instead of a plain acknowledgement or "Sure, go ahead." Not when the candidate already engaged (an early question, decline or callback took over the invite, or a Q&A round was answered), and never twice (lane A final, `qna_invite_carried`). |
| A presence-only turn in Q&A ("Hello?", "Hello Hmm", "Are you there?") | Never read as "nothing more to ask" and never a close: fixed copy once, "Yes, I'm here. Is there anything else you'd like to ask me?" after an answered question, or "Yes, I'm here. " + the re-invite before any (lane A final, `qna_presence_answered`). A second one takes the ordinary routing. |

A candidate final that beats the invite's callback waits at most 1.0 s for it.

**Q&A judge.** The `qna_close` judge keeps its bound (`PHONE_QNA_JUDGE_TIMEOUT_SEC`,
default 1.6 s, clamped 0.8-3.0); on timeout or error the fallback grammar
decides, so a slow judge never produces silence. A whole-utterance STOP
("Can we wind up? Thank you.", "Let's wrap up", "Stop here", "We can stop the
call") closes the Q&A before the judge, whatever punctuation STT added; a bare
"Stop", "Stop stop" or "Enough" is a barge-in word, not a stop. A
whole-utterance DECLINE without a "?" ("No problem, that's all", "Sure, not an
issue, thank you") is read AFTER the judge, as a floor: a valid judge
`question` verdict (or a question-shaped override) always wins, and a "?"
decline ("No, that's all?", "That's it?") is left to the baseline readers. A bare
"Sure" or "Okay" is never a decline. A short topic fragment ("the salary
part", "office location") turns a non-question (OTHER) reading into a question;
it never overrides a judged or grammar decline, and a fragment with a predicate
("No, the process is clear", "Salary is okay") is a statement. Over an unplayed
goodbye a fragment reopens Q&A only when the reading became a question; "Can we
wind up?" never reopens it. When the SAME whole question is asked again and the
reply that played for it was a deferral, the answer instruction asks for fresh
words instead of the same deferral (never for a different question on the same
topic, a first real answer, or "can you repeat that?"). Q&A, invite and closing
recovery lines never get the screening re-ask prefix, and a Q&A deferral is
never re-spoken byte-identically back to back (compared with the line last
spoken). Existing caps are unchanged (Q&A max 5, filler cap, one late question
after the goodbye).

**One goodbye, proven by its own handle.** At teardown the coordinator waits on
the exact armed goodbye handle (bounded by the 10 s farewell floor) instead of
a fixed 2 s poll, so a candidate "Okay, bye" that beats the callback no longer
causes a second goodbye and a long goodbye is never cut. A disconnect ends that
wait at once, and no grace is added when no goodbye speech was ever created for
the armed sequence. The fixed closing
fallback counts as delivered only if its handle played uninterrupted; when the
room is already closed it is not spoken and is logged undelivered. A failed
goodbye never moves the state to `CLOSING_PLAYED`. Callback, withdrawal and
candidate-end terminal semantics are unchanged.

## Bundle wiring with S02 / S14

When S02's recovery owner is enabled (`PHONE_WATCHDOG_SPEECH_PAUSE`), the
re-invite follows its single-owner rule:

- the drifted/empty settle path waits until the shared first-audio watchdog
  slot is idle, re-reading it because S14's tail recovery takes over the same
  slot (one overall bound: first-audio timeout + 2 s); a newer handle (S02
  fallback or S14 owed ask) then owns the invite;
- a `session.say` re-invite (settle or silence path) is not spoken while an
  S02/S14 episode is active (`reinvite_yielded_to_recovery`); the re-invite
  allowance stays unspent, and the next candidate turn or the silence ladder
  (which already defers to the episode) resolves the invite;
- S14's tail fallback in `wind_down` / `candidate_qna` / `closing` uses the
  same no-screening-re-ask-prefix rule as the first-audio fallback.

With S02 off the reviewed S15-alone settle path is unchanged. Tests:
`tests.test_m036_closing_recovery_wiring`.

## Observability

Content-free categories only (no text, names or numbers):

- `phone_qna_invite`: `invite_authorized`, `invite_delivered`,
  `invite_interrupted`, `invite_drifted`, `invite_empty`,
  `invite_superseded_{question,decline,stop,callback}`, `reinvite_scheduled`
  (authored; `phase` = `turn` / `drifted` / `silence`), `reinvite_spoken`
  (only once its words actually played: played in full, or cut after part
  of it played), `reinvite_unheard` (an attempt cut before any of its words
  played, for example cancelled because the candidate resumed: the one
  re-invite is kept for their next turn or the silence ladder, at most
  `REINVITE_UNHEARD_MAX` = 2 times), `reinvite_delivered`,
  `reinvite_undelivered`, `reinvite_interrupted`, `reinvite_empty`,
  `invite_callback_wait_timeout`, `invite_silence_unresolved`,
  `invite_unresolved_turn`, `reinvite_yielded_to_candidate`,
  `reinvite_yielded_to_recovery` (bundle wiring, below), `qna_invite_carried`
  (the first Q&A reply carried the invite nobody heard; at most once),
  `qna_presence_answered` (a Q&A presence check answered; at most once).
  The drifted-invite grace counts candidate speech from the failed invite's
  playout callback (not from when its settle task first ran).
  `reinvite_unheard` is never logged for an invite that was already resolved.
- `phone_llm_node`: `fixed_reply_streamed` (the turn re-invite, and the
  S06 x S15 repeat of the invite, are fixed copy: the agent streams the
  line verbatim for that reply with no model call; lane A, 2026-11-29).
- `phone_qna_close`: `deterministic_stop`, `deterministic_decline`,
  `elliptical_question`, `repeat_question_rider`.
- `phone_terminal_reply`: `goodbye_handle_wait_failed`,
  `fixed_closing_undelivered`, `fixed_closing_undelivered_disconnected`.

## Rollback

Unset or set `PHONE_DELIVERED_QNA_CLOSE=off` (or the master) and restart the
phone worker outside the calling window; `fly.phone.toml` pins it `off`. A Fly
secret of the same name shadows the `[env]` value, so remove a secret only
after the manifest deploy. Nothing is persisted by this slice, so rollback
needs no data change.

## Expected ON differences in the pinned suites

`tests.test_m036_delivered_qna_close.TestBoundedCandidateQnaAllOn` re-runs all
of `tests.test_phone_gate.TestBoundedCandidateQna` with both switches ON. Its
only harness change is that the invite is delivered by its own playout callback
before the first Q&A turn (ON opens Q&A on delivery, not authorization), so an
all-ON battery must deliver the invite the same way. One pinned rule differs
by design and is overridden there with the ON assertion:

- `test_round5_judged_other_question_mark_alone_does_not_reopen`: "And the
  stipend for interns?" is a topic fragment, so with the judge reading OTHER it
  reopens the unplayed goodbye and is answered. A bare "?" on a greeting still
  never reopens.

`TestQnaClosingGrammar`, `TestGoodbyeLatch` and `TestGoodbyeLatchDetectors`
pass unchanged with both switches ON.

## Tests

`tests.test_m036_delivered_qna_close` (flags/wiring, readers, invite matrix,
judge faults, goodbye proof, OFF equivalence, review regressions, the ON
battery of the pinned Q&A rules), plus `tests.test_closing`,
`tests.test_codex_p0b_closing_vad`, `tests.test_phone_teardown`,
`tests.test_phone_teardown_edges`, `tests.test_phone_preloop_close`.

Lane A (fixed copy, truthful logs, unheard attempts, the carried invite):
`tests.test_m036_s15_fixed_reinvite` (bare), plus two real-SDK modules that
CI runs in a required step where a skip fails:
`tests.test_m036_s15_fixed_reinvite_sdk` (`M036_FIXED_REPLY_SDK_REQUIRED=1`)
and `tests.test_m036_s15_unheard_invite_sdk`
(`M036_UNHEARD_INVITE_SDK_REQUIRED=1`): the smoke2 ebe5f4b9 sequence replayed
deterministically on the production session (invite cut by a mid-answer
piece, the fixed re-invite cut before its first frame by the next piece, then
heard once, decline, goodbye), with a negative control and the OFF baseline.
