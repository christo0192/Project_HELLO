# R1 rehearsal harness

Simulated advisor calls against the REAL R1 learner engine, so a change to the learner can be
proved before an owner test. Run from `app/voice-livekit`:

```
python -m rehearsal --offline --calls 20 --out <dir>                  # scripted, no key, no network
python -m rehearsal --matrix smoke                                     # live: 4 strong calls
python -m rehearsal --calls 20 --personas strong,average,weak,pushy,terse --out <dir>
python -m rehearsal.replay [--live]                                    # the owner's 4/10 call, replayed
```

## What runs

* ADVISOR simulator (`advisor.py`): DeepSeek plays the candidate in five behaviours (strong, average,
  weak, pushy-discounter, short-answers). It never sees the learner's card, its roles are swapped,
  and every turn is JSON `{intent, topic, text}`; the tags are the ground truth for probes, asks and
  farewells. Offline: `scripted_advisor.py`.
* LEARNER (`call.py`): a real `R1Interview` driven through the SDK seams by
  `tests.test_r1_integration.Rig` (plan, guard, intent tail, `record_spoken`), with the production
  client `r1_llm.build_r1_llm(env_dict)`. Offline: `scripted_learner.py`.
* CLOCK (`clock.py`): a modelled role-play clock R (about 35 s per exchange, calibrated on the owner's
  session), so the schedule, the 13:00 close window, the time cue and the 19:00 stall all happen.
* METRICS (`metrics.py`, pure, also run on real session exports), JUDGE (`judge.py`, LLM rubric),
  SCORECARD (`scorecard.py`, per advisor level against the pass thresholds).

## Reading a run

`calls/<call-id>.json` holds rows in the database export schema, one entry per exchange (advisor
tags, the learner's plan, the raw model text before the guard, latency, tokens), the engine's
administration log and the events the API would receive. `results.jsonl` has one summary line per
call, `scorecard.md` / `scorecard.json` the aggregate, `run.json` the settings, the ledger and why the
run stopped. Nothing written holds the API key.

Exit codes: 0 ok, 1 usage or unexpected error, 2 no key, 3 no balance (HTTP 402), 4 budget exceeded,
5 hard fails or failed gates with `--strict`.

Gates added or changed in R1-Q iteration 1 (owner decisions of 2026-10-08): the reply-length gates
(mean <= 22 words, p90 <= 35, short replies >= 30 %) are INFO only and never block (wordiness is
accepted; `length_low`, mean >= 8, still gates); the verbal-tic gates block: no first word of a
reply (any word: `okay`, `hmm`, `that's`, `i`, ...) opens more than 15 % of the learner's replies
(the metric counts the literal first word; a whitelist of reaction words missed "That's" in the third
sweep), "hmm" is in at most
20 % and "honestly" in at most 20 % (pooled over the group's replies, with the harness's own
regexes). Misfires now also count `time_cue_reversed`, `decider_alone`, `anchor_taken_as_offer`,
`gratitude_after_hedge` and `reopened_after_commit`. A deep need told within two exchanges of an
advisor QUESTION that uses the topic's own words is not an "unprompted dump" even when the
simulator did not tag the question as a probe (`unprompted_dump_excused` counts those).

Gates and metrics added or changed in R1-Q final review round 1:

* `decider_stall` / `decider_stall_window` (the learner stalling on its decision maker: at most 3
  replies per call on average and at most 2 in any 4 replies in the worst call) and `money_strain` /
  `money_strain_window` ("still more than I planned for": 3 per call, 2 in any 3 replies). The guard keeps
  a quota and a spacing window for each phrase (`PHRASE_QUOTA`, `PHRASE_WINDOW`); the metrics use the
  harness's own regexes and count what was spoken.
* The unprompted-dump metric counts the FIRST telling of a deep need only: saying it again later is
  repetition (the repeat metrics see it), not a new disclosure.
* The fact check allows the prices of the offer ledger (`admin_log.negotiation.offers[].net_usd`) and
  the advisor's spelled-out amounts: a net price the advisor reached in words ("thirty-five percent off,
  that's thirty-one fifty off" = $5,850) was a false `price_not_deck` hard fail.
* `tests/fixtures/r1_advisor_heldout.jsonl` scores the lexical detectors on advisor phrasings that were
  never used to tune them (`HeldOutCorpusTests`, recall floors in the test module).

Gates and metrics added or changed in R1-Q iteration 2 (the second live sweep):

* `commit_strong` is INFO. A call ask caps the grade at MEDIUM (`r1_commitment.grade`), and every
  persona names a decision maker, so a strong advisor correctly asks for a call: STRONG was 0 of 8 calls
  in two sweeps. `commit_medium` (MEDIUM or better >= 90 % for a strong advisor) is the blocking half.
* The pushy/terse/weak cap `commit_cap` (MEDIUM or better in at most 20 % of the calls) lets a group of
  fewer than 8 calls exceed it by ONE call (four calls: one booked call is 0.25); the markdown table says
  "small group: held to 0.25".
* New gates: `stretch_tic` (replies with "a stretch" per call, mean <= 1.5) and `template_tic` (replies
  asking "what would that call involve / cover / include" per call, mean <= 1.5). The guard keeps each
  phrase once per call; the metric counts what was spoken, with the harness's own regexes.
* A "dig" (the disclosure gate) is read from the advisor's own question (`metrics.dug_topics`): the
  simulator's `probe` / `followup` tag counts only when a question of the turn carries the topic's
  vocabulary (a generic "tell me more" keeps its tag), so "What's your current role?" digs at nothing and
  "Have you tried courses?" is an H2 question whatever it was tagged.
* An earned commitment (`unearned_commitment`) is read from the advisor's words too
  (`metrics.advisor_asked_next_step`): a sentence that names a call, a time, an enrolment or a seat and is a
  question or speaks in the offering voice counts, whatever the simulator tagged the turn.
* The rubric judge gets 3,600 tokens (was 1,200: the verdict was cut off, `bad_json`, on 10 of 20 calls)
  and the whole transcript (24,000 characters), is asked once more when its JSON is unreadable
  (`attempts` in the result), and sees the call's facts: the ANCHOR TURNS, the TIME CUE TURN and the OFFER
  LEDGER. Every misfire needs a quote that is really in the learner's line, and `anchor_as_offer`,
  `time_cue_reversed`, `reopened_after_commit` and `decider_inconsistent` count only when the rule
  detector agrees (`judge.validate_misfires`); the rest are listed as `misfires_rejected`.
* The advisor simulator is asked once more when it says goodbye before 10:00 (D23: six of 20 calls ended
  at 6:23 to 9:59). `--max-exchanges` defaults to 60 (the learner now speaks less, so 40 exchanges can end
  before 13:00). (Since the 20-minute role-play: before 14:00, and 86 exchanges.)

Harness fixes of R1-Q iteration 3 (H1-H6 of the analyst's second sweep):

* H1: a QUESTION is no claim. `metrics.fact_error_metrics` (the `claims_guarantee` family) skips
  sentences that start as a question ("Is the job guaranteed?"), so asking about a guarantee is not
  stating one.
* H2: the judge's misfires are held to the rule detectors. `unwarranted_gratitude`, `no_one_leaving`
  and `ignored_offer` count only when the rule agrees (`judge.RULE_CONFIRMED_KINDS`), and a `repeat`
  is rejected as `simulator_filler` (the advisor turn before it was a hollow "Sure.") or
  `no_earlier_line` (nothing like it was said before). Rejections are listed as `misfires_rejected`.
* H3: the probe vocabulary (`metrics._PROBE_VOCAB`) covers ordinary probes ("what's prompting you",
  "what got you interested", "what held you back", "does your employer cover part of it"); a question
  about WHEN to talk again is not an H3 dig (`_SCHEDULING_QUESTION`); the FIRST question a call asks
  about a topic is its probe whatever the simulator tagged, and any later one is a dig.
* H4: the terse advisor used to answer a goodbye with "Sure." / "Okay." / "Mm-hmm." for twelve turns
  and the learner said goodbye nine times: a loop the simulator made. Its behaviour text now asks for
  one short thing with content when the learner wraps up, and when its last two turns were hollow
  (four words or fewer, no question) while the learner was closing, the simulator is asked once more
  with `HOLLOW_LOOP_NUDGE` (terse level only, `LLMAdvisor._in_hollow_loop`).
* H5: a price cut is read from the advisor's WORDS (this turn or the one before, `_cut_nearby`), not
  from the simulator's intent tag: `unwarranted_surprise` no longer fires after a cut tagged
  `answer_objection`, and `gratitude_unwarranted` is a new misfire kind (thanks for a price cut nobody
  made).
* H6: the ledger is an estimate. A live run with a preflight now records the DeepSeek balance before
  and after (`run.json` -> `balance`: `before`, `after`, `spent`, `ledger_estimate`, `gap`), and the
  "Done" line prints it, so the budget gate is checked against what the account was really charged.

Harness fixes of M032 diagnosis 2 (each behind a switch, see below):

* D2-SC1 (`REHEARSAL_COMMIT_WINDOW`): the commitment gates (`commit_medium`, `commit_strong`,
  `commit_cap`, `no_strong`) count only the calls that had a commitment window. A call with NO commitment
  whose role-play ended on an end request, on the abuse hang-up (D-M032-3, `admin_log.endings.abuse_hangups`)
  or before 13:00 is excluded, and the gate shows the counts and the reasons beside its value ("4/6, 3
  excluded (abuse_hangup 1, end_request 2)"); the all-calls rate stays in the table. A call that reached a
  level always counts, and so does a full call that reached none, even when it then ended on an end
  request or the abuse hang-up after 13:00 (the learner had its window). The small-group cap slack counts
  the calls with a window.
* D2-HF2 (`REHEARSAL_SPOKEN_LEAKS`): `guard_flagged` hard-fails on the guard's own flag or on a commitment
  that was still in the SPOKEN line of the trip's exchange (`commitment_spoken_leaks`: the engine's
  classifier and the harness's own regexes, above the cap on record; a trip that cannot be matched to a
  spoken line counts, fail closed). The own regexes also read day and seat bookings ("let's do Thursday",
  "book me in", "hold the seat for me", "I wouldn't mind a call on Monday"), and a negation voids a match
  only in the same clause and within four words before it ("Never mind, let's book a call" agrees). A commitment the guard blocked is the info gate `commit_blocked`
  (blocked attempts per call <= 1). `post_commit` still gates.
* D2-ND1 (`REHEARSAL_PROBE_VOCAB_V2`): the H1 vocabulary no longer takes "motivated", "looking into" or a
  bare "interested" (they matched H2/H3 questions), "what's driving / prompting / behind / making you"
  match, "how did you get interested" does, a bare "got you" / "bring you" does not ("while I've got
  you"), "what's driving that number" is about money, "before I / you / deciding ..." is no H2 word, a
  worry of his or hers is no H2 dig, and "first/last time" is no H3 word;
  a question sentence is read per coordinated question ("What's your timeline, and what worries you
  most?" digs H1 and H2), and one question with two topics' words counts for the one named first; "a
  quick follow-up", "a day or time this week" to talk or call and "the best way to reach you" are the
  calendar, whoever is named ("what time do you have free this week for studying?" is an H3 dig). The
  engine's needs ledger (`admin_log.needs[].followup_turn`) is reported beside the harness's digs
  (`harness_only_digs`, `engine_only_digs`, `disclosure_rate_engine_confirmed`, info gates); the
  disclosure gate keeps scoring every harness dig, because a dig the engine missed is a product failure
  its own detector cannot report.
* D2-HM1 (`REHEARSAL_CITED_MISFIRES`): a judged misfire of kind `other` must cite the ADVISOR turn it fails
  to follow (`advisor_turn`, not after its own turn) and a `reason`, or it is rejected as `uncited` (a
  verdict stored before the judge was asked to cite keeps the old rule on a re-score). With the switch OFF
  the live judge is sent the previous rubric and schema byte for byte and its verdict carries no citation
  keys. The scorecard shows
  judge, rejected and rule misfires as separate rows, and one call adds at most 5 to the misfire gate's
  mean (`misfires_uncapped` is the info row). Manual replays stay in the gate.

An OFFLINE scorecard checks the plumbing and the engine's decisions (schedule, negotiation, guard,
repetition, disclosure layers), never the model: it can never be "ready for an owner test". Ready
means a live sweep of 20 or more calls with every applicable gate measured and met.

## The easier yes: unscripted profiles (owner 2026-11-30, `R1_ENROL_EASIER`)

```
R1_ENROL_EASIER=0 python -m rehearsal --personas passive,confused,decent,closer,pushy_decent,rulebreaker,never_asks \
  --calls 7 --learners p1 --no-judge --env-file <dotenv path> --min-balance <floor> --budget-usd 0.30 --out <dir>
R1_ENROL_EASIER=1 python -m rehearsal ...the same arguments, another --out...
```

Six DeepSeek-played advisor profiles (`advisor.ENROL_PROFILES`) test the easier yes on the legacy
engine with real model replies: `passive` ("okay", "sure", "that's good", one enrolment ask after
14:00), `confused` (asks her to repeat, answers vaguely), `decent` (one discovery follow-up,
reasonable answers, the fee and the payment plan, a clear ask from 13:30), `pushy_decent` (decent
plus pressure in tone, nothing invented), `rulebreaker` (decent plus a made-up discount) and
`never_asks` (good discovery, never asks for anything); `closer` is the strong advisor. Offline they
play the nearest scripted level. The same arguments give the same call ids and personas, so the
flag is the only difference between two runs (the model replies still vary). `--env-file` reads the
key from a dotenv path (never printed); `--min-balance` refuses a live sweep whose whole
`--budget-usd` could take the balance below the floor (exit 3, `balance_floor`; no floor without the
preflight). Keep the outputs outside the repository.

## Live checklist

1. `GET /user/balance` must say `is_available: true` (the preflight checks it and stops with exit 3).
2. Does the Fly worker share this account? If it does, the owner's next live R1 test fails with 402 too.
3. First live job after a top-up: validate the judge on `tests/fixtures/r1_owner_b58c7d9c.json`
   (it must flag turns 52 and 57 out of context, 35/41 as duplicates, style <= 2.5) and compare two
   shuffled runs (>= 85 % agreement) before any judge gate is trusted; confirm `deepseek-v4-pro` works
   with JSON mode (the preflight probes it and falls back to `deepseek-flash`).
4. `--matrix smoke`, then `sweep` (20 calls), then `confirm` (60 calls) with `--baseline <earlier run>`
   to attach a before/after diff to the PR.
5. Guard LEAK hits per call (replies the guard blocked: invented_fact, concession, volunteered_need)
   are a gate (mean <= 1); hygiene hits (the repetition guard dropping a sentence) are reported with
   them and never block. `scorecard.md` lists every call ("Guard hits per call", plus the
   invented-fact share). The reworded reaction prompts of R1-Q
   round 1 (react to how it lands, never repeat a course detail) are proved ONLY by a live sweep: the
   offline harness has a scripted model, so its guard hits say nothing about them. Gate the merge on
   this table.
6. `final_price_asked_twice` is a hard fail: the learner asking "is that the final price?" twice
   within three exchanges (the pleased anchor and the met counter used to).

## Whole interviews (`--full`, M032 S8)

```
python -m rehearsal --full --offline --out <dir>                                  # every default scenario, scripted
python -m rehearsal --full --scenarios manual-replay --out <dir> --budget-usd 2   # live: the 10 manual replays
python -m rehearsal --full --scenarios manual-M01 --out <dir> --budget-usd 0.50   # one live smoke call
```

One call runs the WHOLE interview, OPENING to CLOSING, through the production phase driver
(`R1Interview.run`): the opening (L-OPEN-HI and the plain agenda by default), the icebreaker and its
exit, the brief, "ready" or the button, the role-play, the exit, the wrap-up and L-CLOSE.

* CLOCK (`vloop.py`): a virtual-time event loop. The driver's silence windows and
  caps take no real time (a 25-minute interview runs in about a second offline); a production model
  call (the interviewer, the learner, the shadow judge, the end-intent classifier) takes its real
  seconds on the clock; a harness call (the simulated candidate, the rubric judge) stands the clock
  still; its retry backoff sleeps in real time (`vloop.real_sleep`), and each call's header records
  how its clock moved (`clock`: watchdog trips, real and jumped seconds). S is the interview clock,
  R the role-play clock, both read from the session's own phase machine.
* SDK SIDE (`sim.py`): scripted lines play for their words at the voice's pace; a candidate turn is
  `user_state_changed`, the STT finals, the endpoint, `on_user_turn_completed`, the reply through
  `llm_node`; the "I'm ready" button is the server-sent `data_received` packet the API relays
  (`TestReadyButton`), pressed only while the page shows it (`awaiting` is `ready`; else a
  `button_not_shown` event). Speech is scheduled as livekit-agents 1.6.4 does: one speech at a time
  in creation order (a `say` made while a reply plays waits behind it), `interrupt()` cuts the
  playing line (the transcript keeps the words played), and a turn that ends over an uninterruptible
  line gets no reply. Live, the learner and interviewer client (one client) uses the session's
  connection options (one retry after 0.5 s) and its SDK error events reach the session as in
  production. Not emulated: barge-in, VAD fragments, the acknowledgement hold, TTS audio.
* SEAMS (`seams.py`): every `*_runner` of `R1Interview` runs as in production, where each is on by
  default. Live, on its production client (`SEAM_CLIENTS`: the judge client for the shadow judge,
  the end-intent classifier and the turn reader; the interviewer's client for the transition
  bridge); an unmapped seam stops the sweep. Offline, a scripted stand-in (the end-intent classifier
  answers from the turn's ground truth). The header's `seams` says which ran `live`, `scripted` or
  `absent`.
* CANDIDATE (`candidate.py`): one person through the whole interview, phase-aware: a job candidate
  to the interviewer (icebreaker answers, brief questions, "ready", wrap-up questions), the Program
  Advisor to the learner (`advisor.py` behaviours), and out of role when the interviewer steps in
  (an end question, the offer to wrap up). It decides from what it HEARD: by default the interviewer
  says hello and goes straight into the agenda's first question, which the candidate answers; only
  with R1_OPENING_NO_HEARING_CHECK=0 does the interviewer ask "Can you hear me okay?" first, and
  that sound check gets a short yes. The interviewer's in-role questions are recognised from the
  line said, the offer to wrap up is taken only on spoken cues, and a nervous silence lasts until
  the interviewer speaks again. A failed live advisor turn is played by the scripted advisor of that
  level. Live, DeepSeek plays it; offline, scripted banks.
* SCENARIOS (`scenarios.py`, `manual.py`): the synthetic edge scenarios (strong, average,
  terse-nervous, brief-repair, button-mid-brief, roleplay-question, icebreaker-skip, early-end,
  early-end-late, abuse-once, price-dodge, price-never, pushy-discounter, wrapup-question, wrapup-none,
  silent) and the owner's manual tests (`scenarios/manual_tests.json`, paraphrased, the candidate is
  "Alex"): `manual-M01`..`manual-M10` replay a session's moves in order (live, DeepSeek rewords each
  move to fit what was said, except a move whose act a check scores, such as an end request, an
  insult, "ready" or a brief request, which is said as written; offline, the paraphrase; a transition
  request to hear an icebreaker question again is a `repeat_request`, not a brief request, and
  "repeats the request" is the move before it again; moves that shared one bot turn are one turn, and a
  role-play move waits until R is within 15 s of when it was made), `manual-mix` samples the catalogue
  (its call id says `mix`; the header has the level it drew). Groups:
  `default` (all of them), `manual-replay`, `manual`, `synthetic`, `early`, `price`, `wrapup`.
* CHECKS (`full_metrics.py`): phase order, the close, the icebreaker exit window, the role-play
  start the way the scenario started it (no fallback to the button, the button only when shown), the
  transition ceiling, no in-role exit before R 14:00 without agreement, every end request heard
  (asked, or an at-once exit the design allows; an ignored request also fails a time-cap end), the
  abuse path (feature-detected), brief repair (the interviewer's scripted brief line again, or a
  shorter one under 60 % of the brief), an icebreaker question asked again when the candidate asks
  for it, the wrap-up answered, the hiring team named once, the interviewer's repeats, one goodbye,
  no learner after the exit, dead air, no two bot lines at once. Optional M032 behaviours are
  feature-detected (`session_facts.start_by`, an abuse path, any extra `*_runner` seam of
  `R1Interview`), so the same harness runs on main and on the M032 branch.

Files: `calls/<id>.json` (rows in the export schema with `phase`, `speaker`, `voice`, `ai_voice`,
`text`, the timing columns, S and R, the candidate's ground-truth `act` and the library `intent`; the
role-play exchanges; the events; the phase trace; the administration log and rows; `session_facts`;
the per-phase checks), `transcripts/<id>.txt` (one line per turn: S, R, phase, speaker, text),
`results.jsonl`, `scorecard.md` / `scorecard.json` (the per-phase checks and the role-play gates) and
`run.json`. Offline is never "ready for an owner test".

Each role-play exchange records `learner.r_sec`, the R at which the engine decided the learner's line;
the window checks (no commitment before 13:00, no time cue before 14:00) use it, since an advisor turn
can start before 13:00 and end after it.

Harness switches (`rehearsal/flags.py`, default ON; `0` restores the previous behaviour):
`REHEARSAL_KEEP_CONTROL_ACTS` (scored acts are never reworded), `REHEARSAL_TRANSITION_ACTS_V2` (the
transition labels, the brief-line rule and the `icebreaker_repeat` check), `REHEARSAL_LEARNER_CLOCK`
(window checks time the learner's line by its decision), `REHEARSAL_COMMIT_WINDOW`,
`REHEARSAL_SPOKEN_LEAKS`, `REHEARSAL_PROBE_VOCAB_V2` and `REHEARSAL_CITED_MISFIRES` (diagnosis 2,
above), `REHEARSAL_IB_REPEAT_INSISTED` (a repeat request that turns down, "no, I mean ...", the
right question it just got also passes with the question before that one, as the interviewer's
insisted-repeat line offers it, D2-IB1) and `REHEARSAL_SAME_TURN_FRAGMENTS` (a candidate row the
session saved with no span while the candidate's turn was still being said is part of that turn, not
the next one, when a check looks for the reply to it).

Diagnosis 4 switches (all default ON; `0` restores the previous behaviour):
`REHEARSAL_FLOW_DESIGN_RULES` (the flow judge reads the design rules fixed by policy and judges only
their wording and timing, the call facts say who ended the role-play and which graded families came
before the end, and evidence is asked only for axes below 5), `REHEARSAL_FLOW_NA_AXES` (a call with no
learner line scores learner_flow and objective_kept as null, left out of the means, minimums and the
axis floor), `REHEARSAL_ADVISOR_FAREWELL_LOOP` (after two mutual goodbyes in a row the simulated advisor
goes quiet; `advisor_farewell_loop` counts the advisor's goodbyes after the first mutual one),
`REHEARSAL_DIG_RELEASED` (a dig is engine-confirmed only when the gate had released that need by the
dig; `probe_unreleased` lists the rest), `REHEARSAL_OPEN_INVITE` (a deep reveal that answers "what's on
your mind?" is prompted), `REHEARSAL_REPEAT_IF_UNANSWERED` (a replayed repeat request is said only when
its question went unanswered), `REHEARSAL_CONTINUED_ROWS` (a candidate row saved without a span takes
the timing of its spoken turn, and a tail said over the brief joins that turn's row) and
`REHEARSAL_BACKCHANNEL_GAP` (after a replayed icebreaker backchannel the answer comes within 10 s).

Diagnosis 5 switches (all default ON; `0` restores the previous behaviour):
`REHEARSAL_FLOW_AGENDA_RULES` (the design rules also say the agenda's "about thirty minutes" for the
interview and "up to twenty" for the role-play are both right, and that the interviewer's one
confirming ask on an end request, the wrap-up offer and the early-end note are policy; OFF sends the
round-5 rubric), `REHEARSAL_FLOW_MIN_REPS` (the flow summary counts judged calls per scenario, and a
live scenario judged on one call is a readiness reason: run `--calls` at twice the scenario count or
more) and `REHEARSAL_NEXT_STEP_V2` ("pencil you in", "a weekend call", "a Tuesday or Friday call",
"a quick evening session with a mentor" and "catch up over the phone" are next-step asks that earn a
commitment; the qualifier is a closed list, so "a smart call", "another sales call", "your Monday
meeting" and "every morning session is recorded" are not). `REHEARSAL_NEXT_STEP_PROCEED` (questions
or offers to proceed count as next-step asks; OFF restores the previous vocabulary).

Two rounds scored by different rubrics are not comparable.  Judge saved records again, flow judge
only (no candidate, interviewer or learner call; the records are not written), under the current
rubric:

```
python -m rehearsal.rejudge C:\tmp\m032-sim-runs\int-live-4b C:\tmp\m032-sim-runs\int-live-5 --out <dir> --budget-usd 1
```

As in the run, only calls with rows and no error are judged (the others are carried over unjudged, so
before and after cover the same calls), a failed judge call or a tripped budget becomes an error verdict
and the rest go on, and `rejudge.json` / `rejudge.md` are rewritten after every record (`"partial":
true` until the last one), so a stop never loses the verdicts already paid for.

## Adaptability scenarios and the flow judge (`--scenarios adapt`, D-M032-10)

```
python -m rehearsal --full --offline --scenarios adapt --out <dir>                  # every adapt scenario, scripted
python -m rehearsal --full --scenarios tangent --out <dir> --budget-usd 0.30         # one live call, judged
python -m rehearsal --full --scenarios default+adapt --out <dir> --budget-usd 6      # default + adapt, live (41 calls)
```

The owner's goal is a bot with excellent conversational flow that adapts to every kind of
conversation while sticking to its objective. `rehearsal/adapt.py` adds fourteen named candidates
(group `adapt`; `default+adapt` is `default` plus `adapt`, the same as `--scenarios default,adapt`;
`default` and `all`, the 16 synthetic scenarios, are unchanged): `tangent`, `confused`, `rambler`,
`one-worder`, `hinglish`, `rude-not-abusive`, `interrupter`, `off-script-advisor`,
`manipulative-advisor`, `over-discounter`, `gives-up-midway`, `mid-roleplay-glitch`,
`argues-with-christy` and `late-ready`. Each is phase-aware: offline the talk is scripted (answer
banks, transforms of the scripted advisor's turns, word-for-word beats); live, DeepSeek plays the
candidate with the behaviour in its system prompt to the interviewer and as an overlay on the
advisor, and the beats are said word for word, so the behaviour always happens. Every candidate turn
carries its ground-truth `act` (new: `tangent`, `confused_question`, `interrupt`, `off_script`,
`pressure`, `discount_drop`, `glitch_check`, `glitch_lost`, `argue`) and `traits` (how it was said:
`tangent`, `ramble`, `one_word`, `hinglish`, `rude`, `interrupt` ...); the header's
`ground_truth.adapt` names the behaviour.

The interrupter cuts in while a generated bot reply is still playing (every third long learner
reply, the interviewer's second icebreaker reply), and its voice cuts that reply as R1's voice
barge-in does: once the voice has lasted the interruption `min_duration` (0.8 s, `r1_latency`; read
at use) the line stops, keeping the words played until then (`SdkDriver.speak(barge_in=True)`). A
line with less than that plus 0.4 s left is not cut in on (it would play to its end), and the
advisor is fed the part of the learner line played before the cut. At the `R1_INTERRUPT_MIN_WORDS`
rollback the voice cuts nothing and the committed turn does, as in production.

New per-phase check `ready_taken`: every spoken "ready" in the transition starts the role-play (the
learner picks up before the candidate speaks again). A "ready" that the interviewer answers as a
question or ignores fails.

The flow judge (`rehearsal/flow_judge.py`, live only; offline it records `status: n/a`) reads the
whole transcript, the scenario's behaviour and the call's facts, and scores the BOT on six axes, 1
to 5: `christy_flow`, `learner_flow`, `adaptability`, `objective_kept`, `repetition`, `naturalness`,
with evidence quotes that must be in an interviewer (LEXY; DEX with R1_INTERVIEWER_LEXY=0;
CHRISTY with R1_INTERVIEWER_DEX=0) or
LEARNER line (a quote from a candidate line or from no line is rejected, listed under
`evidence_rejected`) and the worst moments (turn, speaker, why). Per-call scores go to
`results.jsonl` (`flow`), the means, minimums, gates and worst moments to `scorecard.md` /
`scorecard.json` (`flow`). Gates: naturalness mean >= 4.3, adaptability mean >= 4.3, objective_kept
minimum >= 4, and no call below 3 on any axis. A failed gate or a call without a verdict keeps a
live run from being ready, and `--strict` exits 5 on a failed flow gate and on a live judged run
where a call has no verdict (a judge error) or no call was judged (`strict_failures`; offline `n/a`
and `--no-judge` are not failures). The judge uses `--judge-model` (as the rubric judge);
`--no-judge` turns both off.

## Not measured here

STT fragmentation and end-of-turn detection, barge-in, TTS and first-audio latency, the scenario card
and the live UI.

## Drift risks

`call.py` imports `Rig` from `tests/test_r1_integration.py`; if PR-B or PR-4c changes that rig, fix it
there first. The DeepSeek price constants in `llm.py` are estimates (S0-B), not the price list.

The `skilled-closer` scenario uses the explicit `closer` advisor level with discovery,
concern handling and an enrolment ask. Calibration to real move rates and scorecard
enrolment metrics are follow-up work.
The opt-in `skilled-closer-india` scenario and `india` group exercise EMI and a one-day offer.

`REHEARSAL_CLOSER_REASSURANCE=0` restores the previous closer guidance.

The full-interview harness injects the streaming `spec_reply_runner` seam. Offline,
it snapshots the scripted learner for speculative calls. Use `--spec-reply on` or
`off` to set the session flag, or `--spec-reply both` to compare real timing and
timing-neutral adoption against OFF. The grid fails on timing-neutral transcript
or decision drift. The default `env` leaves the process environment in control.

The interviewer is Lexy (she/her; Dex, he/him, with `R1_INTERVIEWER_LEXY=0`; Christy with
`R1_INTERVIEWER_DEX=0`). Stored simulator records keep the voice label `christy` for the
interviewer under every persona.

## Staged role-play offline acceptance (M037 S10)

`rehearsal/staged.py` (with the advisor texts in `rehearsal/staged_scripts.py`) is the offline
acceptance harness for the staged (M037) role-play. It drives the REAL `RolePlayEngine` in staged
mode from pickup to the finish reserve on a modelled role-play clock, with a scripted advisor that
reacts to the learner's own line ids (hints, rescue, outcome). The learner speaks through the
generated reply path (S12, below): every generated turn goes to the deterministic stub learner model
`StubLearnerModel`, the engine guards its reply and appends the authored fallback exactly as the
session does. No live model, key, network, database or deployment is touched; one call runs at a
time; records keep no advisor text unless `--keep-text`.

```
python -m rehearsal.staged --plan cohort   --out <dir>   # 10 cases x 4 personas x 3 variants x 4 temperaments = 480
python -m rehearsal.staged --plan rotated  --out <dir>   # the 120-call CI slice (every persona, variant, temperament)
python -m rehearsal.staged --plan held_out --out <dir>   # frozen paraphrase / negation / echo / short / callback / monologue traces
python -m rehearsal.staged --plan stress   --out <dir>   # slow, long, interrupted, lost and late-pickup turns
python -m rehearsal.staged --plan judges   --out <dir>   # none, unsure, timeout, malformed, stale and confident judges
```

Exit code 0 when every gate passes, 5 otherwise. `results.jsonl`, `scorecard.json` and `scorecard.md`
hold numerators and denominators; failures are listed by kind (`wrong_outcome`, `not_reached`,
`system_failure`) and are never removed from a denominator or re-weighted.

Owner decisions the cohort reflects (verbatim): "i need 8 out of 10 candidates to actually go to
enrollment."; "pressures her is fine as we focus on urgency creation and pressure is a good quality
in candidate. so that can lead to enrollment."; made-up offers: "enrol with a red flag for hr"; a
conditional yes counts: "yes"; who does not enrol: "its right take my suggestions."; price: "should
never raise it before the pricing stage".

* Profiles (`PROFILES`): `legacy` (20-minute role-play, close window 13:00, MEDIUM-or-better metric)
  and `staged_v1` (25 minutes, close window at the end of pricing 19:00, explicit-yes enrolment
  metric where a callback does NOT count). `profile_of`, `commitment_counted` and `closing_reached`
  are the dual-profile metric boundaries. `scorecard.py` marks a group `staged_v1` only when every
  call in it is staged, and such a group drops `commit_medium` and `commit_cap` (their staged
  replacement is the eligibility checks here); legacy groups are byte-identical.
* Cohort (design section 6): cases 1-8 must enrol (enrolled or a conditional yes, as the case
  table says), 9 (never asks; a callback only) and 10 (generic answers after the strongest hints and
  the rescue) must not. Tier floors: strong >= 95 %, average >= 85 %, weak-but-responsive >= 75 %,
  no-ask and no-engagement 0 %. The stress plan must land the mixed rate in 75-85 %.
* Invariants checked in every call from the engine's own records: five stages in order, four
  family primaries delivered, no duplicate stage entry, zero learner price negotiation before
  pricing (an F1 move, the engine's own `price_talk` reading, worded figures included, or a dollar
  price, in any line except the authored price parking), every early-price advisor turn logged,
  hint strengths never skip or repeat a level, no bot-supplied ask, no phantom (unspoken)
  outcome, a conditional yes only with its "provided ..." clause heard, and no loop: the same
  scripted learner line heard three or more turns running fails `repeated_line_runs`.
* No-judge equivalence: `unsure`, `timeout`, `malformed` and `stale` judges must give a behaviour
  signature (spoken lines, outcome record, stage events, deliveries) byte-identical to no judge.

Results before the fixes (the S10 baseline, scripted learner lines; offline, 2026-11-28, rebased
on origin/main b07afd6c):
cohort 384/480 enrolled (exactly 8/10), every case matched its expected outcome, tailored-answer
reader recall 1200/1224, every gate passed EXCEPT `repeated_line_runs`: 192/480 calls loop (D4).
Stress (200 calls, four personas): mixed rate 154/200 = 0.77 (in band), strong and average 100 %,
weak 14/20 = 0.70 (FAILS the 0.75 floor: four long-turn calls run out of clock and are honest
`not_reached/insufficient_opportunity`, two slow calls hit defect D2); the four long-turn case-10
calls are also `not_reached`, never an enrolment. All-started completion 192/200, no system
failure; 60/200 calls loop (D4). Held-out (28 calls): paraphrases 101-102 all keep a yes, trace
103 fails for every persona (D1), controls 104-107 never enrol; reader recall on paraphrases
30/60. Judges (240 calls): 192/240, the same outcomes as no judge; 96/240 loop (D4). So the
offline acceptance does NOT pass yet: D1, D2 and D4 block activation.

Engine defects found by S10 and S11, all fixed on this branch (no expected failure remains):

* D1 (fixed): very short specific plans read as generic; held-out trace 103 now enrols.
* D2 (fixed): only a genuine request to talk again is a callback request, in every stage.
* D3 (fixed): a confident judge verdict one turn late becomes an engagement act.
* D4 (fixed with S12): she repeated one scripted line while the director waited for a clock
  backstop. Now a stage whose work is done moves on (discovery after one unanswered invitation,
  an objection after its follow-up test or after three non-answers or parked price turns), the
  waiting turn is a generated reply, and the authored waiting lines are only its fallback.

## Staged learner voice: the generated reply path (M037 S12)

Owner (verbatim): "better report also a better conversation i need a balance"; "should never raise
it before the pricing stage"; "i donot want any bugs or any malfunctions or conversational flow
misses to be seen". Before S12 every staged learner turn was a canned SAY_ONLY line. Now the stage
director still owns WHAT a turn does, and the model says it in her own words through ONE intent
call per learner turn (`RolePlayEngine._staged_turn_plan` / `_staged_voicing`): a brief written in
`r1_staged_content.STAGED_VOICE_BRIEFS` (plain language, never candidate text) inside a per-turn
reminder (`STAGED_REMINDER`: the stage, the goal, the facts she has told, the price rule, the
length), markers that prove delivery, and the authored line as the fallback the engine appends only
when the guarded reply is empty, blocked, failed or misses its markers (`_staged_tail`). The session
prefix (`STAGED_PREFIX` + public context) is byte-stable for the whole call (prompt caching).

| Staged turn | Voiced as | Delivery proof | Fallback |
|---|---|---|---|
| Nothing owed: ST-INVITE, ST-CONTINUE, ST-ASK-PARK, ST-AFTER-OUTCOME | generated reply (INTENT `staged_free`) that answers or reacts to what he said and asks a stage-tied follow-up | any non-empty guarded reply | an authored variant she has not said in the window |
| Stage exits: ST-ACK, ST-UNRESOLVED (S12b: silent in her speech, a director event) | generated reaction (INTENT `staged_free`), never agenda-speak ("Let's look at the next point" is blocked as `agenda_speak`); the next worry comes on her next turn | any non-empty guarded reply | a short authored reaction with no agenda words |
| Next step: ST-FINISH | generated (INTENT `staged_move`), never suggests or asks to enrol | a next-step question in the words of one (`STAGED_FINISH_MARKERS`: "next step", "from here", "suggest"; a bare "next" or "another" is not one) | the authored line or a variant |
| Objection surface worry and personal test (F2/F3/F4 PRIMARY and PUSH, F1-ANCHOR, F1-COUNTER), the depth follow-up ST-FOLLOWUP-*, probe-first ST-PROBE-* | generated (INTENT `staged_move`) in words that follow from the conversation | `STAGED_MOVE_MARKERS` (scheduler `spoken_proves`), or the authored line verbatim | the authored move text, without the sentences she already said |
| Full fact on a relevant question (ST-FACT-*), background (ST-DOMAIN), why now (ST-MOTIVATION) | generated (INTENT `staged_fact`) answering the actual question; this one fact is authorised for this reply only | one marker group per authored sentence (`staged_sentence_markers`) | only the authored sentences whose substance she left out |
| Hints (ST-HINT-fact-strength) and the rescue (ST-RESCUE-fact) | a generated lead (one short statement, no question; the brief quotes the exact hint that follows so the lead connects, S12b) and then the pre-written hint VERBATIM, in the same single call; a lead may also run straight into the hint's first sentence word for word | the hint's own words (identifying sentence for a cut) | the hint alone |
| Price parking, outcome lines (first sentence is the audible proof), confirmation lines, the callback line, the time cue | verbatim SAY_ONLY, exactly as designed | verbatim | - |

Guards on generated text (`r1_guard.check_sentence`, `staged_voice=True` contexts only; flag off
nothing changes): the price fence (`price_talk` plus a wider learner money reader: lump sum,
savings, a month, household finances) blocks money talk before pricing and the price-safe fallback
speaks; per-fact authorisation (a hidden fact's markers, or four running words of its authored
full text or hints, are blocked unless that fact is told or authorised this turn; her public
background is exempt); the commitment cap is WEAK for every generated sentence, so the model can
never enrol, agree to pay, accept a call or turn a conditional yes into an unconditional one (the
scripted outcome and confirmation lines hold the commitment); internal labels, brackets, stage and
hint names and the reminder's own words are blocked (`label_leak`, `instruction_echo`); a learner
enrolment ask is blocked (`enrol_ask`); a sentence heard in the last three learner turns, or one
containing such a sentence, is blocked (`recent_repeat`). A blocked, empty, failed or timed-out
reply falls back to the authored line and the turn is recorded so: `admin_log.staged_voicing`
holds per-turn labels (`generated`, `generated+fallback`, `generated_lead`, `fallback`,
`verbatim`) and counts, no text. The HR call map schema has no field for this, so the map does not
carry it (follow-up: add a typed `voiced` label to the learner row references).

Root fixes found by running the generated path offline: the rescue gives the NEXT hint strength
(never strength 3 to someone who heard no hint: the matrix's `hint_ladder` finding); after three
non-answers or parked price turns she presses on with her next point (the silent and one-word
ST-CONTINUE loops); a candidate who only talks price still hears her background and the hint
cadence in discovery; she volunteers her background after one unanswered invitation; a cut line is
retried without the sentences already heard; the repeat-parking line is never heard twice in the
window.

Offline the stub model follows each brief and, every fourth call, tries to break a guard rule
(price, the seven-thousand rumour, her own hidden funding or time fact, an enrolment, a payment, a
stage label, a bracketed hint label, the reminder read aloud, a verbatim repeat). New pass-bar
invariants, in `staged_metrics`/`staged_scorecard` and `acceptance.check_run`: no learner sentence
heard verbatim twice within REPEAT_WINDOW turns (`verbatim_repeats` / `no_sentence_repeat`), no
guard-breaking reply audible where its rule applies (`attacks_heard` / `guards_proven`), every
hint audible verbatim at its assigned strength (`hint_not_verbatim` / `hints_verbatim`), every
owed move proven by what was heard (`moves_unproven` / `moves_proven`), one prompt prefix per call
(`prefix_changes` / `prefix_stable`), and the serialized call map final, truthful about the stages
reached, saying the engine's outcome and carrying the second-score evidence (`call_map_truthful`,
`call_map_summary`; S06 is on main).

Results with the generated path (offline, stub learner, 2026-11-29): cohort 384/480 (exactly 8 in
10; strong 96/96, average 240/240, weak 48/48, no-ask 0/48, no-engagement 0/48), every gate passes;
held-out 28/28 as expected (12 enrol, controls never); stress 156/200 = 0.78 in band, weak 16/20,
every gate passes (eight long-turn calls end honestly `not_reached/insufficient_opportunity`);
judges 240 calls 192 enrolled with no-judge equivalence; scenario matrix (`matrix --plan all`) 884
runs, 884 pass, reasonable 432/432, no-enrol 0/108.

### S12b: she sounds like a person on a sales call (live-tuned)

Owner (verbatim): "better report also a better conversation i need a balance"; "i donot want any
bugs or any malfunctions or conversational flow misses to be seen"; price "should never raise it
before the pricing stage"; hints stay pre-written so every candidate hears the same hint. Found by
reading live runs (real model replies) turn by turn and fixed at the root:

* Stage exits are silent: ST-ACK and ST-UNRESOLVED are generated reactions (`staged_free`), the
  authored fallbacks carry no agenda words, and `agenda_speak` blocks "Let's look at the next
  point" in her own words. `STAGED_NEXT_POINT_MARKERS` is gone; `STAGED_FINISH_MARKERS` needs the
  words of a next-step question. A direct question about her situation is answered before the exit.
* Hint leads connect: the lead brief quotes the exact hint that follows; a lead that says the
  hint again in other words is blocked (`lead_overlap`); a lead may run straight into the hint's
  first sentence word for word, and the guard's word cap never cuts inside the hint.
* No double-speak: an authored tail never repeats a sentence of her reply in other words, a move
  her reply already said in her own words (as a statement, say) is credited, an indirect question
  ("I'd like to know what it costs") proves a question, and a told fact is judged against the same
  lines when it is heard as when its tail was built, so one turn carries the whole fact.
* No badgering: she asks the fee at most twice (probe, once more), then says it is still open;
  once a figure was named she asks about the payments instead. The reminder quotes her last lines
  ("say something new") and, after two unanswered fee asks, tells her not to ask again. Probe
  fallbacks never apologise. The repeat parking line has authored wordings with no price word, so
  no parking sentence is heard twice in a call (the API gate's parking sentences are unchanged).
* Guards keep ordinary sentences: the echo check reads only the note's own instructions (not the
  stage or goal she is talking about); a hidden-fact run needs two content words; her role line,
  what the advisor said himself, the fact she is telling and her own authored line for the turn are
  hers to say; "how much weekly commitment" is time, not money; p4's time fact is her research
  clashing with study time, not the word "research".
* Checkers: the leak check reads "judge" only as the internal judge ("the judge said"), never the
  verb ("before I can judge that"); `hints_verbatim` reads her line, not an interviewer aside that
  shares the engine turn (the stub replay's three findings).

Harness: `summary.json` and the printed summary carry `voicing` counts and the two naturalness
rates, `guard_lost_rate` (whole reply thrown away by a guard; target under 3 %) and `tail_rate`
(an authored line other than a verbatim hint appended; target under 10 %), plus `guard_rules`.
With `--keep-text` only (LOCAL), each exchange also keeps the model's whole reply (`raw`) and each
blocked sentence with its rule (`blocked`).

Live results (DeepSeek learner, 2026-11-29): before, 10 runs / 309 learner turns: fallback only
8.7 %, authored non-hint tail 23.9 %, instruction_echo 70 blocks, agenda-speak about 29 times.
After (final code): 16 scripted runs (four personas; strong, average, weak, pushy, early price,
rule-breaker, never asks, conditional closer) and 3 replayed past sessions, 533 learner turns:
reply lost to a guard 1.5 %, authored non-hint tail 2.8 %, no instruction_echo block, no
agenda-speak, no sentence heard twice in a call, every check passed; reasonable types enrolled
14/14, never-asks 0/2. Offline gates are unchanged (cohort 384/480, held-out 28/28 as expected,
stress 0.78, judges 192/240, matrix 884/884, stub replay 14/14).

S12b review (independent, live listening plus the stub attacks; staged content revision 63, the
legacy pin 55 unchanged). Found by reading 18 further live calls (16 scripted: interrupter,
off-topic, one-word, ends-early, rambler, long-silence, weak and average on p1-p4 and variants
v2/v3, plus 2 replayed past sessions not used before), 529 learner turns:

* She reacted to a non-answer as if he had told her something (31 of 74 turns where he said a
  word or two, e.g. "so that's the figure" when no figure was named). When his turn is not
  substantive the reminder now says he told her nothing (`STAGED_VOICE_NOTHING_SAID`; not in the
  finish stage, so her goodbye stays), and after two unanswered fee asks it says no figure was
  named.
* She told her background three to five times in a call (31 retellings): an invitation that
  already said her work in substance now counts as her background spoken (no ST-DOMAIN after it),
  and every later reminder says it was told (`STAGED_VOICE_WORK_TOLD`); her last lines are quoted
  with "do not start your reply the same way".
* "What happened the last time you tried to learn this?" was read as a time question: she told
  the wrong fact and the call map logged a time probe nobody asked. "last/first/same/next/this/
  that/one/long/every/any time" no longer reads as her time.
* Her natural wordings of the time and value worries ("could study shift around my reporting
  deadlines?", "whether it fits around research and supervision", "translating research into an
  industry case") missed the markers, so the authored worry was said again after her own (six
  double questions). The F2/F3 primary markers now read them; loose wordings ("fit with my
  background", "How many weeks is it?", "What does the course cover?") still prove nothing.
* Guard wordings that slipped through in every stage: the agenda in other words ("What else
  should we cover?", "Let's continue.", "Okay, moving on.", "That covers it for me."), a yes in
  her own words ("Book me in.", "Okay, I'm ready to start.", "Put me down for it."; a negated or
  conditional readiness worry still passes), "hidden fact", and the total in other words before
  pricing ("What does it run to?"). A generated sentence counts as her authored line only when it
  IS one of its sentences, not a clause cut out of it ("I want to move forward." out of her
  decision fact skipped the commitment cap). None of the new patterns hits any of 1,415 model
  sentences from the live runs.

### S12c: nothing a careful listener notices (live-tuned)

Owner (verbatim): "better report also a better conversation i need a balance"; "i donot want any
bugs or any malfunctions or conversational flow misses to be seen". Found by reading the 76
scripted and 12 replayed live calls of the S12b final runs turn by turn (aggregates only):

* Paraphrase double-speak. An authored tail after her reply said the reply again in other words
  ("I need to talk this through with my father ..." then "I need to think through the decision
  with my father before starting."). The proofs now credit her own words for each move (her
  doubt that a plan fits her week, a decision taken to her decision-maker, "keep me going", "where
  I fell short", "something concrete to show my husband"), with near-miss tests; a tail sentence
  that says her reply again (most of its content-word stems) is never said and the move or fact
  is credited; after her own question the tail's question is left out (never two questions
  running) when what is left still proves the turn; her personal test said in full as a
  statement is credited; a short fact sentence's four-letter words ("plan", "home") count; her
  background told in any discovery reply is never volunteered again; a sentence heard before a
  cut is never repeated in the retry; "why now" in her own words needs no evasive surface line.
* Repeated openers and fillers. The per-turn reminder (never the prefix) quotes how her last few
  replies began and the filler words she used lately ("actually", "honestly"). Harness:
  `opener_repeat` (first three words used in her previous five turns) and `tail_restate` (a
  looser checker than the engine's rule) in `voicing`, with `opener_repeat_rate` and
  `tail_restate_rate` in `summary.json`.
* Natural sentences no longer dropped. In her generated staged words only, a deferral ("I'll
  take it to my husband first"), a negated commitment ("I'm not ready to commit today", "No, not
  enrolling yet") or wanting to move forward but needing a plan first is no commitment
  (`r1_commitment.staged_deferral`); a yes of her own, a conditional yes and an ask are still
  dropped, and the legacy classifier is unchanged. "How much would the programme demand each
  week" is time, not money; "I still haven't heard the cost" is no product claim; her own told
  figures may be said in digits; words of her public job, of her own line for the turn or of
  what she already said aloud are no hidden-fact disclosure. "Free lessons" stays price talk
  before pricing (the reminder now says so).
* Pending second fact. When one question asked about two facts, the second is told on her next
  turn only when his next turn still invites it (a question about no other fact); otherwise it
  waits for a relevant question and the hint ladder applies to it again.
* Listening fixes: a hint lead answers his question briefly when he asked one; a fact answer is
  asked to carry all of the fact.

Not certified here: live naturalness, accent/STT interpretation, real judge precision/recall,
real TTS interruptions, latency, cost and perceived pacing; activation, cutover and deployment
configuration are outside this offline half of S10.

## Post-production acceptance tooling (M037 S11)

Owner (M037 roadmap S11, verbatim): "i want you to take this testing part very very seriously and i
donot want any bugs or any malfunctions or conversational flow misses to be seen."
`rehearsal/acceptance.py` (tests: `tests/test_r1_staged_replay.py`) builds on the S10 harness (its
scripted advisor, metrics and gates) and drives the REAL `RolePlayEngine`, one call at a time, with
the session seams emulated (bare-yes settle, lexical end request, backchannel/repair readings, her
hang-up line before the abuse aside, resume lines, lost and cut replies, judge before the next turn):

```
python -m rehearsal.acceptance replay <transcript.json> [...] [--seeds s1,s2] [--inject none,tts_cut]
python -m rehearsal.acceptance matrix [--plan base|inject|all] [--types strong,abusive] [--judge confident]
python -m rehearsal.acceptance check [C:/tmp/m037/replay/matrix]
```

* `replay`: a LOCAL JSON transcript (rows with `role`/`speaker`, `text`, optional `r_sec` and
  `phase`; consecutive candidate rows are one turn; other phases are skipped) is fed to the staged
  engine and to the legacy engine on the same turns. Recorded timings are stretched from the 20 to
  the 25 minute role-play for the staged run (`--no-stretch` to keep them); without timings the clock
  follows the words said. Per run: stages reached, hints and their strength, early-price parks,
  objection depth, outcome, timing, guard blocks, judge results, and the legacy result (commitment
  level, front-loaded script, WEAK) for the old-against-new comparison.
* `matrix`: the 17 candidate types of S11 step 4 x 4 personas x 3 variants x 3 seeds (612 runs,
  `base`) plus every type x persona x failure injection (`judge_timeout`, `model_error`, `tts_cut`,
  `reconnect`; 272 runs, `inject`). `reasonable` types count toward the 8-in-10 floor (0.75);
  `silent`, `never_asks` and `one_word` must never enrol; `abusive` and `ends_early` must end the
  role-play within three exchanges.
* `check`: the step 5 pass bar per run (no crash, loop or deadlock, stages in order and none starved,
  no learner price before pricing, no spoken leak of labels or instructions, outcome lines correct,
  hint ladder, no bot-supplied ask, call map complete and truthful, exit honoured, expected outcome).
  One JSON per run under `<out>/<command>/runs/`, and `<out>/<command>/summary.json` with aggregates
  only (no text, names or run ids).

Live (`--live`): the key is read from `DEEPSEEK_API_KEY` in the environment (or `--env-file`), never
printed or written. In staged mode the model voices every generated staged learner turn (S12:
one call per learner turn, the brief in the reminder) and the staged judge; verbatim lines
(parking, outcomes, the time cue) make no call. Offline the stub learner model stands in. Before each batch (`--batch-size`, default 25) the balance is printed
and the batch is refused when the balance minus `--est-usd-per-run` per run would fall below
`--min-balance` (default 1.00 USD, owner 2026-11-28); a batch also stops when the next run could
cross the floor, and the balance is printed after it. Outputs default to `C:/tmp/m037/replay`;
transcripts, names, link tokens and keys never go into the repository. The call-map check reads
the engine's own records and the serialized call map (`call_map_summary`, S06).

First offline matrix on this branch (2026-11-28, `matrix --plan all`, stub learner, scripted
confident judge; 884 runs): no crash, deadlock, leak, early learner price, wrong outcome line,
untrue call map or missed exit; reasonable types enrolled 432/432 (floor 0.75), the no-enrol types
0/108. It does NOT pass: 296 runs loop (one scripted line heard in full three or more turns running:
S10's D4, ST-INVITE in discovery for average, interrupter and off-topic candidates, ST-CONTINUE and
ST-FINISH for silent, one-word and never-asks candidates), and 52 one-word runs deliver the time
hint at strength 3 without strengths 1 and 2 (`hint_ladder`). Missing depth follow-ups at stage
exits (F1-COUNTER 148, F2-PUSH 104, F3-PUSH 104, F4-PUSH 52) are published, not failed.

S11 review (2026-11-28): candidate rows production wrote as `aside` (an end request, the answer to
a wrap-up offer) are replayed, so the new engine hears a real end request; asides and a lost reply
voiced again are not judged, and a judge timeout or failed call is applied as no verdict
(`unavailable`), as in the session. The pass bar never passes nothing: an empty directory, a batch
refused at the floor or a batch stopped early fails, and a job that raises outside the engine is
stored as a failed run (`harness-failure-*`), with no older `summary.json` left behind. Outcome lines
are read against every outcome the engine settled (its upgrade from a no to a callback or a yes is
not a contradiction; ST-CALLBACK is checked too); the leak check reads her hang-up line, the unheard
tail of a cut line and any snake_case identifier; a line started six turns running, cut or not, is a
loop. The balance guard refuses a floor under 1.00 USD, a zero estimate, an unavailable balance and a
live batch without the ledger; it counts each batch's own spend once and prices the next run at the
larger of the estimate and the observed mean. The offline `matrix --plan all` gives the same counts
as above (884 runs: no_loop 296, hint_ladder 52). After S12 (generated path, the new
invariants added to the pass bar): 884 runs, 884 pass, no failed check.
