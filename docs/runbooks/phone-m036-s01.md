# M036 S01: interrupted-question credit

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

This slice is dark by default. It requires both `PHONE_M036_BUNDLE=on` and
`PHONE_INTERRUPTED_CREDIT_GUARD=on`. Values are trimmed and case-insensitive;
unset, empty, `false`, invalid values and `off` disable the child. The master
always overrides the child. No independent candidate activation is authorized.

## Behavior when ON

The phone coordinator snapshots delivery observations before awaiting another
task. It classifies a cut or not-yet-delivered plan line even when the old
overlap router is inactive or cannot find its exact speech sequence. Nothing
played (`CUT_NOTHING_PLAYED`), a cut bridge (`CUT_BRIDGE_ONLY`) and unknown
delivery (`CUT_UNKNOWN`, also used for speech that began before the latest
line) never establish that the next question was heard. Worker output remains a
proxy, not proof of handset audibility.

The immediately preceding in-memory exchange keeps continuation ownership.
Before its CAS, continuation words are merged into that same source answer.
After CAS, the original row is unchanged; the ordinary SDK transcript path
keeps the new words. No historical row, stored question plan or server cursor
is rewritten. A cancelled handle does not by itself move ownership to the next
key. The guard waits (bounded, 3 s) for the source CAS before choosing the owed
key, using the same rule as the inherited router.

A reached question (`CUT_QUESTION_REACHED`) starts from the baseline
answer rule (structured evidence, or an answered, non-question turn) and
withholds credit only for clearly wrong pairings: a bare yes/no to a question
that is not yes/no, an off-topic full sentence, a work-history duration offered
for notice period, or an introduction offered for sales targets. Ordinary short
answers are answers: "Immediately.", "It's one month.", "Two months but
negotiable.", "not employed, can start right away", "Sure." / "Yes I do." to a
yes/no question, "Currently 6 LPA, expecting around 8.", "Salesforce and Zoho
mostly.". A qualified yes/no ("Yes, I have a bike and a licence.") or an
acceptance phrase ("That works for me.") answers a yes/no question, and a
place reply ("I stay in Whitefield, Bangalore.") answers a which-city
question, even with no word shared with the question. Explicit structured
facts survive mixed answer/question turns.
A volunteered fact for an unheard ask is recorded `volunteered_with_evidence`
without setting `ask_delivered`. A reached explicit decline stays
`asked_declined`.

Actions (logged as `phone_interrupted_recovery` categories):

- `advance`: supported, volunteered or declined; commits once.
- `reask`: a guarded re-ask of the owed key from existing budgets only. An
  unheard ask (nothing played, bridge only, unknown) is charged to the
  inherited continuation allowance (`PHONE_CONTINUATION_ASK_CAP`, 2) and then
  the interrupted re-ask (1), all under the combined per-key cap (3). A
  reached question gets the interrupted re-ask (1) with the inherited
  interrupted re-ask wording, not the "you kept going" continuation framing.
- `advance_bounded`: budget spent. Commits once with an honest outcome:
  `skipped_bounded` for an unheard ask, `asked_unanswered` for a reached one.
  A skipped row carries the fixed marker `[no answer: question not heard]` as
  its candidate turn, never the candidate's words (they stay with the source
  exchange and in the transcript). The call continues; it is never aborted.
- `ask_unsettled`: the source CAS is still in flight past the bound, so no
  boundary for the owed key may be populated yet. For an unheard ask the owed
  key is asked again without credit or counter. For a heard question answered
  (or declined) the answer is held for that key and the line plays it back and
  checks it instead of asking it again; the reply joins the held words and that
  one boundary commits once through the normal path (`held_answer_joined`).
- `delivered_key_inherited`: the owed key was already heard (a fully played
  line whose objective was that key's question, or a reached cut). A later cut
  re-ask, clarification or patience line on it is not an unheard first ask;
  the inherited interrupted-recovery path owns the turn.
- `reask_fragment_kept`: another final arrives while the guarded re-ask (or
  an `ask_unsettled` line) is still pre-audio. It is the same logical turn:
  words are merged into the source exchange (or the held answer), the line
  keeps playing, no counter is spent.

Each guarded boundary carries an immutable decision bound to its exchange,
input revision, text revision and key. Appended words (split finals,
continuations, corrections) re-derive evidence, can only add evidence, and
never change the routed action. At commit, a decision whose text revision does
not match is re-derived from the current text only (`stale_credit_decision`);
one bound to another key/exchange keeps no credit (`foreign_credit_decision`).
Both still commit exactly once, because the hook has already authored the next
reply. Duplicate CAS tasks consume one boundary.

Budgets are unchanged: interrupted re-ask at most 1 per key, answer re-asks at
most 2, all holds together at most 3 per key. No new retry allowance. No
endpointing, VAD or cancellation threshold changes.

Identity and conflict ownership:

- A name-check instruction turn keeps the baseline staging of the source
  answer (normally the introduction) and holds it uncommitted. The candidate's
  reply to the name check commits that held answer once, with its original
  words, and the next key is asked (the introduction is never asked again).
  The reply itself is attached to no key. A bare filler ("Umm") is not the
  reply: the patience gate holds it and the check keeps waiting. With OFF, the
  reply is committed as the key's answer (known baseline defect, pinned by a
  test).
- A cut name-check or conflict-probe line is not a planned ask: the guard does
  not own the next turn and the inherited machinery re-authors it.
- Resume-conflict probes keep the inherited flow: the source answer commits its
  own key and the existing fences keep the clarification reply off the next key.

## Known limitations

- If the source CAS is still in flight even after the `ask_unsettled`
  check-back line, the held answer waits for the next turn on that key.
- A line that fully played but whose delivery callback has not landed yet at
  end of utterance is classified `CUT_UNKNOWN`, which costs one re-ask unless
  the answer carries objective evidence.

## Tests

`tests.test_m036_interrupted_credit` reuses S12's virtual clock and the real
native coordinator with an inert session and in-memory API. Every matrix
schedule compares OFF, master-OFF/child-ON and master-ON/child-OFF normalized
traces before the separate ON assertions. Coverage: router on/off/no target;
all four cut kinds; committed/uncommitted source; cancelled handles; split
compensation corrections; yes/no and duration controls; mixed intent;
unrelated statements; explicit decline; identity/conflict instruction, reply
and resolution; cut instruction lines; callback/CAS races; stale revisions;
interruption/delivery caps; unsettled source CAS; a final during a pre-audio
re-ask; the owner script below; teardown with no live tasks. These are
deterministic coordinator tests, not production-model or audio simulations.

Run from `app/voice-livekit`, in small groups:

```powershell
python -m unittest tests.test_m036_interrupted_credit -v
python -m unittest tests.test_phone_overlap_merge tests.test_event_replay_harness -v
python -m unittest tests.test_codex_b_durable_outcomes tests.test_codex_d_mixed_intent -v
python -m unittest tests.test_m036_timing_bank -v
```

Linux Python 3.12 with the pinned Agents/plugins 1.6.4 remains the SDK
authority; the Windows SDK venv has a `local_inference` stub and cannot run the
REQUIRED real-SDK contracts.

## Owner test (full bundle battery only)

Pause during the introduction, resume before the targets ask, then answer
targets only after hearing it. The continuation stays with the introduction
and targets is credited only from the answer given after hearing it.

## Rollback and release boundary

Set either switch to `off`. OFF preserves existing prompts, provider kwargs,
ownership traces and known baseline behavior. The child is absent from browser
and API manifests. Legal wording and browser/R1/Meet code are unchanged.

No deployment, merge, provider request, database write, backfill, rescore or
candidate-data mutation is part of this slice.
