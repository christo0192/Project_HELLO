# Phone M036 bundle: release, rollback and release gate (S11)

Operator runbook for the complete M036 phone bundle. It is ONE release: every
child is enabled together, under one logical master, after every gate below
has passed. No child is ever rolled out to candidates on its own.

Nothing in this runbook is run by CI or by the bundle's builders. Every Fly,
API and phone action below is an operator action, at zero live calls, with
admissions halted. Never deploy, restart or change configuration over a live
call. Never rerun, rescore or rewrite a historical assessment or candidate
record; a rollback only changes what FUTURE calls and assessments do.

## 1. What the switch is

- `PHONE_M036_BUNDLE` is the master in BOTH apps: the phone worker
  (`project-hello-phone-voice`) and the API (`project-hello-api`). Every child is
  effective only with its own app's master `on` AND its own switch `on`.
  Unset, empty, `off`, `false`, `true`, `1` and any other value read as OFF.
- One reader per app: `app/voice-livekit/phone_m036_bundle.py`
  (`master_on()`) and `app/api/src/lib/scorecards/phone-bundle.ts`
  (`phoneM036BundleOn()`). Every child reader calls it, then reads its own
  name literally.
- There is no atomic cross-app variable. The master is one LOGICAL kill
  switch, applied by the transaction in section 4 while admissions are halted
  and both apps are quiet. A Fly secret update does not change two running
  services at the same instant.
- Committed, non-secret list of every switch, value and rule:
  `config/m036-bundle-profile.json`. The tool
  `scripts/m036-release-profile.mjs` reads it (offline: it never calls Fly,
  the API, a database or a provider). `node scripts/m036-release-profile.mjs table`
  prints the table below.
- Manifests pin every child `"off"` (`app/voice-livekit/fly.phone.toml`
  `[env]`); the API manifest lists none (code default OFF). The browser worker
  (`app/voice-livekit/fly.toml`) never carries a phone flag. Fly secrets
  override `[env]`, so the effective profile is whatever the secrets say: always
  verify it with the fingerprints in section 4, never from the manifest.

### Child flags and dependency rules

| App | Child | Slice | Requires, enforced in code | Requires, enforced by the profile |
|---|---|---|---|---|
| voice | `PHONE_SAARAS_V4` | S03 | - | - |
| voice | `PHONE_STT_FINAL_METRICS` | S03 | - | - |
| voice | `PHONE_BULBUL_V4` | S10 | - | - |
| voice | `PHONE_CARRIER_CALLBACK_GUARD` | S08 | - | - |
| voice | `PHONE_INTERRUPTED_CREDIT_GUARD` | S01 | - | - |
| voice | `PHONE_WATCHDOG_SPEECH_PAUSE` | S02 | - | - |
| voice | `PHONE_STALE_REPLY_CANCEL` | S04 | S01, S02 (and the continuation router: `PHONE_TURN_MODE=toolless`, `PHONE_OBJECTIVE_PREEMPTIVE=off`) | - |
| voice | `PHONE_STREAMED_TAIL_RECOVERY` | S14 | S02 for its owed ask (`owner_disabled` otherwise) | S02 |
| voice | `PHONE_REPEAT_PRESENCE_REPAIR` | S06 | - | - |
| voice | `PHONE_ESSENTIAL_ANSWER_REPAIR` | S07 | S06 | - |
| voice | `PHONE_GENERAL_FOLLOWUPS` | S13 | S06 | - |
| voice | `PHONE_WARM_FACTUAL_REPLIES` | S09 | - | - |
| voice | `PHONE_DATED_ROLE_FACTS` | S09 | - | cross-app pair with the API scorer |
| voice | `PHONE_NATURAL_RECONNECT` | S16 | - | - |
| voice | `PHONE_OPENING_SEAM` | S16 | - | - |
| voice | `PHONE_DELIVERED_QNA_CLOSE` | S15 | - (yields to S02's episode when S02 is on) | S02 |
| voice | `PHONE_TURN_INSTRUCTION_ORDER` | S19 | - | - |
| voice | `PHONE_SUSTAINED_SPEECH_YIELD` | S18 (lane B) | S01, S02 (inert otherwise; the false-yield recovery is an S02 `speech_yield` episode) | - |
| voice | `PHONE_ANSWER_ASSEMBLY` | S22 (structural stage 3: answer seal + carried-word provenance only; the assembly window was not built, so answer ownership is still an open go-live item) | S01 (inert otherwise; it seals S01's boundary payload and names the owner of S01's carried turns) | - |
| voice | `PHONE_REPAIR_BUDGET` | S20 (shared repair ledger) | - (routes S01, S06, S07, S13 and the inherited gates through one ledger; records S02 / S14 / S18 / S15 / S16 and the silence ladder) | - |
| voice | `PHONE_SPEECH_ADMISSION` | S21 (speech admission: one output lease owned by S02) | S02, S20 (inert otherwise; admits the S02 / S14 / S18 / S16 re-says, the S15 re-invite, the silence ladder and the legal / closing lines; the normal generated reply is not routed) | - |
| voice | `PHONE_EARLY_ANSWER_MAPPING` | S23 | S09 `PHONE_WARM_FACTUAL_REPLIES` (inert otherwise; the say-back of an earlier answer is checked by S09's acknowledgement guard) | - |
| voice | `PHONE_MISSED_ANSWER_REPAIR` | S24 (missed-answer repair) | S06, S20 and S13 (inert otherwise; S20's ledger holds its budget, S13's part table names open parts) | - |
| voice | `PHONE_CASUAL_ACKS` | S25 (casual, lightly funny acknowledgements on alternate screening turns; see `docs/runbooks/phone-m036-s25.md`) | S09 `PHONE_WARM_FACTUAL_REPLIES` (inert otherwise; it refines S09's per-turn text and makes S09's acknowledgement guard stand aside on a permitted turn) | - |
| voice | `PHONE_DOUBT_PART_ASK` | S26 (when in doubt, ONE short ask of only the doubted part; a hold request is a wait; see `docs/runbooks/phone-m036-s26.md`) | S24 `PHONE_MISSED_ANSWER_REPAIR` (and so S06, S20, S13; inert otherwise) | - |
| voice | `PHONE_AUTO_QUESTION_PARTS` | S27 (auto question parts: on a question with 2+ parts the API worked out when it was saved and no reviewed spec, ask only the parts the reply left open; see `docs/runbooks/phone-m036-s27.md`) | S26 `PHONE_DOUBT_PART_ASK` (and so S24, S06, S20, S13; inert otherwise) | - |
| voice | `PHONE_CANDIDATE_QNA_HOLD` | S28 (M061 candidate Q&A hold: from the candidate's 2nd question in a row the bot answers only, checks "anything else, or shall I carry on?", and asks the pending question again in full only after a go-ahead; candidate questions never count as failed asks) | none (the master only; it uses the S24 / S26 readers when those are on) | - |
| api | `PHONE_SCORE_STT_AWARE` | S05 | `PHONE_DATED_ROLE_FACTS` (API mirror) | - |
| api | `PHONE_DATED_ROLE_FACTS` | S09 mirror | - | `PHONE_SCORE_STT_AWARE` |
| api | `PHONE_SCORE_CARRIED_ANSWERS` | S01 API half (lane E) | - (inert while the voice S01 guard is off: nothing is carried) | - |
| both | voice `PHONE_DATED_ROLE_FACTS` == API `PHONE_SCORE_STT_AWARE` (effective) | pair | - | `s09_s05_pair` |

S22 notes for operators: the first time a commit reads a question's answer, that
exact payload is frozen for the rest of the call leg. After an ambiguous commit
failure the retry re-sends that first payload, so a newer answer to the same
question in the same leg stays in the transcript only (the server's duplicate
read-back would keep the first payload anyway). Words said after the final
question's commit stay transcript-only. Carried words name their owner in the
row's `source_event_id` (`q:<key>:cv1:<own index>:<owners>`); when the marker
cannot be built (more than 4 owners, a key over about 100 characters) the row
keeps `q:<key>` and the log says `assembly_provenance_unfit`.

Child configuration values (owner-pinned; the tool refuses any other value):
`PHONE_BULBUL_V4_VOICE=simran_en_conversation` (model `bulbul:v4-flash`),
`PHONE_BULBUL_V4_PACE=1.2` (the v4 voice's own speaking rate: at the v3 pace 1.0 it
read the Legal opener in 12.6-12.9 s against 9.0 s today; 1.2 lands within 4% of
today's voice time, see the S10 runbook),
`PHONE_ROLE_FACTS_PROFILE=UNKNOWN`, `PHONE_ROLE_JOINING_DATE=UNKNOWN`,
`PHONE_ROLE_PAY_CEILING=UNKNOWN` (the bot defers politely), `PHONE_SPEECH_YIELD_SEC=1.2` (voiced seconds of candidate speech that stop an interruptible generated screening line), `PHONE_SPEECH_YIELD_MAX_FALSE=2` (false yields before the call's yield turns itself off), `PHONE_FOLLOWUP_WORDING=model` (S13, see section 5) and `PHONE_RECONNECT_PROBES=fresh` (S07 re-asks and S13 follow-ups get a fresh per-leg allowance on a leg resumed after a dropped line; `none` is the rollback to no new probe on such a leg; read only when S07 or S13 is effective, see the S07 runbook). Known role facts
stay off on both sides (`PHONE_ROLE_FACTS_SCORER_PAIRED=False` in the voice
worker; the API resolves no profile) until a later change wires one shared,
owner-verified profile into both readers.

`PHONE_SCORE_CARRIED_ANSWERS` (API, first phone scores only): with the voice
S01 guard on, an answer split by the turn detector ("Hmm, between." then the
range) leaves its own question `asked_unanswered` and rides the NEXT
question's boundary as an extra candidate turn (that row's `turn_count` is
above 2). With this child on, the coverage read counts the owning row as
answered (`carriedAnswerOwners`, `app/api/src/lib/scorecards/evidence.ts`). It
changes `evidence_answered` only, so it makes auto-reject (answered >= half)
and the partial-call `decision` grade (answered >= 3/4) reachable where today
the card is held. It never changes the scorer prompt, a disposition or a
rescore. The SQL readers of dispositions (the 0090 funnel answered count, the
0114 repair) are unchanged and still undercount such calls. Rig call 00ace925:
6/10 today, 8/10 with the child on.

`PHONE_MISSED_ANSWER_REPAIR` (voice, S24): a delivered planned question whose reply
settled nothing of it gets ONE model-worded repair of the same question before the
call moves on (the 2026-12-02 demo call missed q3, q4, q6 and q10). See
`docs/runbooks/phone-m036-s24.md`. This is the first live phone reader of the plan's
`mandatory` flag, and it reads it for S24's budget rule only: a question marked
`mandatory: true` always keeps its one repair (it never uses or is refused by the
shared per-call probe pool of S07 / S13); an optional question uses that pool.

`PHONE_DOUBT_PART_ASK` (voice, S26): when the bot is about to leave a planned
question and is in doubt that the reply answered it, it stays ONE more turn, answers
the candidate's own question first (briefly) if there was one, and asks only the
part in doubt in its own words; a hold request ("give me a second", "ek minute") is
a wait. For every role: reviewed parts and the pay / notice asks are decided in code;
other questions whose reply shares no word with the question get one small
fail-open verdict request (1.2 s cap). See `docs/runbooks/phone-m036-s26.md`.

`PHONE_AUTO_QUESTION_PARTS` (voice, S27): the API works out each saved
question's parts in the background (`QUESTION_PARTS_AUTO`, API) and adds them to
the plan at call start. With S27 on, a question with 2 or more such parts and NO
reviewed spec is read against its parts on S26's doubt turn: a bare yes / no in
code, anything else by one fail-open reading request (1.2 s cap, its own
breaker); the bot asks only the parts the reply left open, once, in its own
words. Reviewed specs keep S26 exactly. See `docs/runbooks/phone-m036-s27.md`.

`PHONE_EARLY_ANSWER_MAPPING` (voice, S23): when the candidate already stated a
clear value for a LATER factual question (notice period, expected CTC,
location) while answering an earlier one, the bot does not ask it again. The
model acknowledges the value in passing, in its own words and with the
candidate's own value, then asks the next unanswered question; a partly
answered question is asked for its missing part only (the model is told that part
with S13's one missing-part table, `PART_LABEL`; S13 then asks no follow-up
for that same part, log `general_early_partial_asked`). A repeat request (S06)
or an essential repair (S07) right after that partial ask replays the bot's
OWN partial ask when it asked only the remaining part
(`early_partial_repeat_replayed`, `early_partial_repair_replayed`); otherwise
the model words an ask of only the remaining part
(`early_partial_repeat_reworded`, `early_partial_repair_reworded`). If that
generation stalls, the recovery is the planned question (no code-authored
question exists for a part). Strict rules decide
("when unsure, ask"); current CTC and years of experience are not mapped. The
skipped key is filed through 0086's own forward-skip row
(`volunteered_with_evidence`, no migration, no API change); that row points at
the source boundary's turn range while the words came earlier, which is
harmless because turn ranges are never read (the scorer reads answers from
the transcript; the S01/S22 carried-answer credit reads `turn_count` and the
`cv1` marker of primary rows only and skips every `:coverage:` row). S23 writes
no provenance marker of its own: words carried next to a skip are named by
S22's `cv1` marker on the next boundary (owner = the answer they continue,
never the skipped key), pinned end to end by
`tests/test_m036_early_answers_integration.py` and the API's
`phone-early-answer-credit.test.ts`, which read the same worker rows
(`tests/fixtures/m036_s23_progress_rows.json`). Log line `phone_m036_early_answer` (content-free:
`skip_full`, `skip_partial`, `skip_deferred`, `inherited_vetoed`,
`sayback_played`, `sayback_unheard`, `sayback_mismatch`, `corrected_after_skip`,
`contested`, `sayback_disputed`, `sayback_dispute_followup`,
`sayback_dispute_kept`, `early_partial_repeat_replayed`,
`early_partial_repeat_reworded`, `early_partial_repair_replayed`,
`early_partial_repair_reworded`). A later correction or move ("not Koramangala, I
meant ...", "I shifted to ...") before the question is reached reopens the
value, so the question is asked normally. A turn right after a played say-back
that disputes it ("no, that's not right") is held (nothing commits, no repair
budget is spent): the model acknowledges it and, if no new value came with
it, asks for the right detail, then asks the owed question again. The skipped
key's row stays as written (rows are write-once); the transcript keeps the
correction. A call that ends right after the say-back turn files no skip (the
terminal flush carries no covered keys); the words stay in the transcript.

S23 also credits a plain answer to the CURRENT question (lane J). The turn is
read with S13's per-shape evaluators (`phone_question_slots.plain_answer`;
the ten template shapes only, never q1 / q2 or a candidate-specific
question; q6 only with a pay marker or a pay-shaped figure, such as LPA,
lakh, CTC, fixed or 6,75,000, never a bare count, age or year). It abstains
on someone else's fact ("My brother stays in <area>."), an earlier office
or home for a question about now, a place of work for the location
question, a figure about the role or an offer, and a sentence that opens
as a question with no question mark ("Is the office near <area>"). A full answer ("I stay in <area>.", "I handled <courses>, and yes
...") is filed `asked_answered` even when its words share none with the
question; said over a line cut before its question played, it is credited as
`volunteered_with_evidence` instead of being carried to the previous answer
and asked again (the S01 guard, the inherited post-cut router and the
interrupted re-ask all read it; words that would equally answer the previous
question, such as "8 LPA" after the pay question, stay with that answer);
followed by a question of the candidate's own in a separate sentence, it is
kept (the answer gate's mixed case); the same holds when the candidate's own
question comes first ("Sorry, which part? I stay in <area>.": no longer a
question back) and when either shape is said over a cut line (the S01 guard,
the post-cut router and the interrupted re-ask read the statement sentences
too). A question back, a
decline, a bare yes / no, a repeat request, a part-answer or a location with
only a generic "in <word>" keeps today's handling. Log line
`phone_m036_plain_answer` (content-free: `related`, `volunteered`, `present`,
`router`, `mixed`, `question_first`).

`PHONE_REPAIR_BUDGET` (S20) also bounds a question back: a candidate who asks
something instead of answering is answered and the owed question asked again,
counted together with the answer gate's re-asks under its cap (2) and the
combined per-key ceiling (3). Question backs keep their own count, so one
question back alone is today's turn and spends no answer budget; a request to
repeat the question is not a question back and keeps its own limit. It was
uncapped (the location question was asked five and six times). Once
spent, the turn takes the gate's bounded advance (recorded unanswered; the
reply still answers the candidate's question). Log line `phone_answer_gate`
`question_back_cap_advancing`. The cap is one count in both directions:
question backs already taken on the key also close the answer gate's re-ask
(two question backs and then a non-answer advance; the question is asked at
most three times). When a full plain answer over an unheard line arrives
while the previous answer's commit is still in flight, the words are held
for that key and played back for a check (the inherited held-answer path),
never dropped and asked as new.

`PHONE_M036_SIMULATION` is a test-only switch of the S12 simulator; it is
never part of a target profile (the tool refuses it).

### `PHONE_TURN_READER` (M061), beside the bundle

Not a bundle child: it has three values and its own start-up line, and the
bundle fingerprint does not carry it. Set it on BOTH phone workers
(`project-hello-phone-voice` and the inbound one).

- `PHONE_TURN_READER=off` (default): the word rules read every turn, as before.
- `PHONE_TURN_READER=shadow`: the model reads every screening turn beside the
  word rules and logs labels only; the rules decide.
- `PHONE_TURN_READER=on`: the model's reading decides what a turn means. Only
  an answer it read ticks a question off; the candidate's questions, "I have
  more to ask" and "go on" drive S28's hold. Words may only make the bot more
  careful. Stop orders, wrong person, call-back, leaving and silence go first,
  as before.
- `on` needs `PHONE_STREAMED_TAIL_RECOVERY=on`: without it half a sentence about
  pay can be spoken before the pay check cuts it.

With `on`, a reply to a question of theirs has the role text (the agent's job
description, at most 1,500 characters) right beside it, so what stands there is
what she tells candidates. Private notes belong in the recruiter guidance,
which is never repeated there; pay and joining dates come from the role facts.
Interview rounds a candidate may hear about belong in the job description too:
she tells them from there. For an agent that has recruiter guidance this needs
`on` and a question the reader found, because with guidance in the same prompt
she told rounds that stood only there; otherwise she says she does not have them.

It needs `PHONE_M036_BUNDLE=on`, S28 (for `on`) and the gate judge's DeepSeek
endpoint and key; otherwise it stays off. A reading may take 1.2 s of the
reply's time (3 s on the last question). A later one settles the question
before the next turn. With no reading at all (the provider is down) a question
is asked once more, shorter, then the plan goes on and the row has no
disposition ("not measured"), never "answered".

Start-up line: `error_type=phone_turn_reader_switch`, `error_category`
`mode_off` / `mode_shadow` / `mode_on`, `schema` = the prompt version; an error
line with a `rejection_reason` when the value asked for does not act. In a
call: `error_type=phone_turn_reader` with `read_<asks>_<answers>`,
`unavailable` and its reason, `late_...`, `settled_...`, and at the end
`summary_sent` / `summary_reused` / `summary_missed` (`option_count`); times
are in `duration_sec`. Never the candidate's words.

### Supported surgical-OFF states

Per-child OFF is incident containment, never a staged rollout. Only these
states are supported, and each was tested (`tests.test_m036_bundle`,
`scripts/m036-release-profile.test.mjs`): turning a child off turns off every
child that depends on it.

| Turn off | Also turns off |
|---|---|
| S01 `PHONE_INTERRUPTED_CREDIT_GUARD` | S04, S18, S22 |
| S02 `PHONE_WATCHDOG_SPEECH_PAUSE` | S04, S14, S15, S18, S21 |
| S06 `PHONE_REPEAT_PRESENCE_REPAIR` | S07, S13, S24, S26 |
| S20 `PHONE_REPAIR_BUDGET` | S21, S24, S26 |
| S13 `PHONE_GENERAL_FOLLOWUPS` | S24, S26 |
| S24 `PHONE_MISSED_ANSWER_REPAIR` | S26 |
| S09 `PHONE_WARM_FACTUAL_REPLIES` | S23, S25 |
| voice or API `PHONE_DATED_ROLE_FACTS`, or API `PHONE_SCORE_STT_AWARE` | the whole pair: voice `PHONE_DATED_ROLE_FACTS`, API `PHONE_DATED_ROLE_FACTS` and `PHONE_SCORE_STT_AWARE` |
| any other single child | nothing else |

Anything else is not a supported state: use the master rollback (section 5).

### Start-up check (content-free)

Each app logs ONE line at start-up, `error_type=phone_m036_bundle_profile`:

- `error_category`: `bundle_off`, `bundle_on` or `unsupported_profile`;
  `phase`: `master_on` / `master_off`; `schema`: the profile fingerprint
  (`xxxx-xxxx-xxxx-xxxx`); phone worker only: `option_count` = effective children.
- One extra `error` line per broken rule, `error_category=dependency_violation`,
  `rejection_reason=<rule id>` (for example `s04_requires_s02`,
  `s15_requires_s02`, `s05_requires_s09`, `s04_inert`).
- Phone worker, master OFF with children left on:
  `error_category=children_requested_master_off`, `option_count` = how many.

No flag name, value, candidate data or secret is logged. The line changes no
behaviour: each child keeps its own in-code prerequisites. The transaction in
section 4 must see `bundle_on` (release) or `bundle_off` (rollback) with the
expected fingerprint before the halt is lifted.

Expected fingerprints for the complete profiles and the tabled rollback / launch states
(the API fingerprint folds in the scorer policy version, `phone-evidence-v2` since
2026-12-01, so every API value changed when that policy text changed):

| Profile | Phone worker | API |
|---|---|---|
| complete bundle ON (`all-on`) | `971d-0356-87f5-bbb9` | `bea3-d9d0-57a9-c66b` |
| baseline / rollback (`all-off`, and an unset profile) | `ed94-6da6-497c-2e11` | `af19-cd98-e4dd-0069` |
| complete bundle ON with fixed S13 follow-up wording (`rollback:PHONE_FOLLOWUP_WORDING`) | `0da0-8145-b80b-55eb` | `bea3-d9d0-57a9-c66b` |
| complete bundle ON with no new S07 / S13 probe on a resumed leg (`rollback:PHONE_RECONNECT_PROBES`) | `8015-cb0e-cae3-c555` | `bea3-d9d0-57a9-c66b` |
| complete bundle ON with the warm / reactivation openers off: a warm or reactivation agent gets today's call, cold unchanged (`rollback:PHONE_BOT_TYPE_OPENERS`, 0169) | `09af-37e6-4b0a-442d` | `bea3-d9d0-57a9-c66b` |
| owner launch state: bundle ON, API carried-answer scoring OFF (`surgical-off:PHONE_SCORE_CARRIED_ANSWERS`) | `971d-0356-87f5-bbb9` | `453a-1278-1963-4237` |
| complete bundle ON with S24 off (and S26, S27 with it) (`surgical-off:PHONE_MISSED_ANSWER_REPAIR`) | `1fc4-ac80-5070-7774` | `bea3-d9d0-57a9-c66b` |
| complete bundle ON with only S25 off (`surgical-off:PHONE_CASUAL_ACKS`) | `021c-2278-4460-7bcd` | `bea3-d9d0-57a9-c66b` |
| complete bundle ON with only Bulbul v4 off (`surgical-off:PHONE_BULBUL_V4`) | `50df-42c8-c88f-d275` | `bea3-d9d0-57a9-c66b` |
| complete bundle ON with S26 off (and S27 with it) (`surgical-off:PHONE_DOUBT_PART_ASK`) | `0138-4330-4028-d084` | `bea3-d9d0-57a9-c66b` |
| production of 2026-12-03: S24 ON, S25 ON, S26 OFF (Bulbul v4 off, API carried answers off); also the S26 rollback (`state:launch-s24-s25-on`) | `7f2d-d2e2-2f97-38f1` | `453a-1278-1963-4237` |
| launch rollback of S25 only: S24 ON, S25 OFF, S26 OFF (`state:launch-s25-off`) | `17bd-28aa-66d7-438a` | `453a-1278-1963-4237` |
| launch rollback of both: S24 OFF, S25 OFF, S26 OFF, the production of 2026-12-02 (`state:launch-s24-s25-off`) | `7168-2358-71ad-1176` | `453a-1278-1963-4237` |
| complete bundle ON with only S27 off (`surgical-off:PHONE_AUTO_QUESTION_PARTS`) | `471d-971b-9494-2853` | `bea3-d9d0-57a9-c66b` |
| the production of 2026-12-03 with S26 ON, S27 OFF; also the S27 rollback (`state:launch-s26-on`) | `0ec7-71e7-8c46-e8d5` | `453a-1278-1963-4237` |
| the S27 launch target: `state:launch-s26-on` with S27 ON, S28 OFF; also the S28 rollback (`state:launch-s27-on`) | `e282-a78e-b122-d1ff` | `453a-1278-1963-4237` |
| complete bundle ON with only S28 off (`surgical-off:PHONE_CANDIDATE_QNA_HOLD`) | `a707-5199-9913-e93f` | `bea3-d9d0-57a9-c66b` |
| **S28 launch target**: `state:launch-s27-on` with S28 ON (`state:launch-s28-on`) | `50df-42c8-c88f-d275` | `453a-1278-1963-4237` |

For any other profile file: `node scripts/m036-release-profile.mjs fingerprint --app voice|api --profile <file>`.

Named tabled states (`config/m036-bundle-profile.json` `tabledStates`, target
`state:<name>` in `generate`, `validate` and `commands`): the release of S24 and
S25 on top of the production profile of 2026-12-02 (phone worker: every child
on except `PHONE_BULBUL_V4`; API: every child on except
`PHONE_SCORE_CARRIED_ANSWERS`), and its two rollbacks:

- `state:launch-s24-s25-on`: the target (S24 ON, S25 ON).
- `state:launch-s25-off`: roll back S25 alone (S24 stays ON).
- `state:launch-s24-s25-off`: roll back both (the production of 2026-12-02).
- `state:launch-s26-on` (M036 S26): the production of 2026-12-03 (`state:launch-s24-s25-on`)
  with S26 ON; roll S26 back with `state:launch-s24-s25-on`. The three S24 / S25
  states keep S26 OFF.
- `state:launch-s27-on` (M036 S27): `state:launch-s26-on` with S27 ON; roll S27
  back with `state:launch-s26-on`.
- `state:launch-s28-on` (M036 S28, M061 candidate Q&A hold):
  `state:launch-s27-on` with S28 ON; roll S28 back with `state:launch-s27-on`.
  Every earlier state keeps S28 OFF.

Each is a complete profile for both apps with its fingerprint in the table
above; `validate` accepts exactly these and refuses any other multi-child-off
mix as `untested_state`. If production's API state differs from the one above,
change the state in the contract (and its pins) before using it.

### Activation is BOTH apps, always

The voice child `PHONE_DATED_ROLE_FACTS` (S09) rewrites the dated joining
question; its scorer half lives in the API (`PHONE_M036_BUNDLE`,
`PHONE_SCORE_STT_AWARE` and the mirror `PHONE_DATED_ROLE_FACTS` in
`project-hello-api`). A voice-only "all children on" list (for example the
rig's `bundle-children.env`) is a TEST profile, never a release profile:
production is switched only through section 4, which generates, validates
(`cross-app: s09_s05_pair`) and applies the complete profile of both apps.
One process cannot see the other app, so this pairing is enforced by the
release tool and this runbook, not at runtime.

## 2. Profile files for the test rigs

Generated outside the repository (non-secret `PHONE_X=on` lines only):

```powershell
node scripts/m036-release-profile.mjs generate --app voice --target all-on --out C:\tmp\m036\rig-baseline\bundle-children.env
node scripts/m036-release-profile.mjs generate --app api   --target all-on --out C:\tmp\m036\rig-baseline\bundle-children.api.env
```

- S17 audio rig, new arm: `--profile-env C:\tmp\m036\rig-baseline\bundle-children.env`
  (the rig owns the master, model and voice keys per arm and ignores them in the
  file; the `today` arm forces the master OFF, so the same file also proves
  master-OFF/children-ON equals baseline).
- S12 simulator: its ON and `master-off-children-on` arms are derived from the
  schema automatically (`declared_children()`). Its own `--surgical-off` turns
  ONE child off alone, which for S01, S02 and S06 is not a supported state; for
  the supported states pass the tool's arms instead:
  `node scripts/m036-release-profile.mjs sim-profiles --out C:\tmp\m036\rig-baseline\bundle-sim-profiles.json`
  then `--profiles C:\tmp\m036\rig-baseline\bundle-sim-profiles.json`
  (baseline, complete bundle, master OFF with every child ON, and one arm per
  supported surgical-OFF state).
- S05 scorer replay (API): the `stt-aware` policy needs the pair on; the
  replay passes it explicitly (`app/api/scripts/m036-score-replay.ts`).

## 3. Pre-checks: the live-call gate (before EVERY change, merge or deploy)

All four must hold; anything missing fails closed. Every input must be saved
within the last 10 minutes (file time): re-read it, never reuse an old file.

```powershell
$gate = "C:\tmp\m036\gate"   # outside the repository
New-Item -ItemType Directory -Force $gate | Out-Null
# 1. Fresh AUTHENTICATED health from an admin session, saved as JSON
#    (GET /api/phone/health). A 401, an error page or a missing file fails.
#    Required: ok=true, admission.control_present=true, admission.halted=true
#    with admission.halt_reason=operator_pause, window.ist_date = today (IST),
#    concurrency.live == 0 and concurrency.live_with_unexpired_lease == 0.
#    Save it without a BOM, e.g. [IO.File]::WriteAllText("$gate\health.json", $healthJson)
#    (the tool also strips the BOM that Windows PowerShell 5.1
#    `Out-File -Encoding utf8` writes).
# 2. Both voice apps, EVERY machine stopped. The phone worker has no
#    [[services]], so its machines run continuously and never auto-stop:
#    stop each one explicitly first (both apps), then save the lists.
fly machines list -a project-hello-phone-voice
fly machine stop <id> -a project-hello-phone-voice   # repeat for every machine
fly machines list -a project-hello-voice
fly machine stop <id> -a project-hello-voice         # repeat for every machine
fly machines list -a project-hello-phone-voice --json | Out-File -Encoding utf8 "$gate\phone-machines.json"
fly machines list -a project-hello-voice --json       | Out-File -Encoding utf8 "$gate\voice-machines.json"
# 3. Assessments: every queued and in-flight assessment job finished (check the
#    owner-test candidates' assessments through the existing authorized pages;
#    no database query from this runbook). Only then attest with --assessments-idle yes.
node scripts/m036-release-profile.mjs gate --health "$gate\health.json" `
  --phone-machines "$gate\phone-machines.json" --voice-machines "$gate\voice-machines.json" --assessments-idle yes
```

Exit 0 is required. The quiet window outside 09:00-21:00 IST is preferred, but
the clock never replaces these checks. Main can auto-deploy and restart: wait
for each deployment to finish and re-run the gate before the next step.

## 4. Release transaction (complete bundle, both apps)

Precondition: every PRE-ENABLE row of the section 7 gate (evidence SIM, RIG,
SCORE, STT, TTS, CI) is `MEASURED` on the release tree, none regressed, zero
critical failures; the bundle code is merged and deployed dark, and the dark
posture was verified (`bundle_off` with the `all-off` fingerprints in both
apps). OWNER rows cannot be measured before the profile is on: they are
`PENDING-OWNER` here and are measured at step 5, under `operator_pause`, before
the halt is ever lifted.

1. Keep `operator_pause` raised (`POST /api/phone/halt` if it is not). Run the
   section 3 gate. Exit 0 or stop.
2. Generate and validate BOTH profiles together. The owner's launch state is
   `surgical-off:PHONE_SCORE_CARRIED_ANSWERS`: the complete bundle in the phone
   worker, and in the API the bundle with carried-answer scoring OFF (owner
   decision; the API child stays off at launch). Validate it with the default
   `--expect supported`, which accepts only all-on, all-off or one tabled
   state. Do NOT pass `--expect all-on` for the launch state: it refuses it
   ("expected the complete bundle ON in both apps") because one API child is
   off. Use `--target all-on` with `--expect all-on` only if the owner later
   releases carried-answer scoring too.

   ```powershell
   $p = "C:\tmp\m036\release"
   $t = "surgical-off:PHONE_SCORE_CARRIED_ANSWERS"
   node scripts/m036-release-profile.mjs generate --app voice --target $t --out "$p\voice.env"
   node scripts/m036-release-profile.mjs generate --app api   --target $t --out "$p\api.env"
   node scripts/m036-release-profile.mjs validate --voice "$p\voice.env" --api "$p\api.env"
   ```

3. Apply, API last (so no future assessment runs the new policy before the
   voice profile is live), staging each app's complete profile and deploying it
   once:

   ```powershell
   node scripts/m036-release-profile.mjs commands --target $t
   # prints, for each app:
   #   fly secrets set --stage PHONE_M036_BUNDLE=on <every child>=on|off -a <app>
   #   fly secrets deploy -a <app>
   # (launch state: every child on, except PHONE_SCORE_CARRIED_ANSWERS=off in the API)
   ```

   Run the two phone-worker commands, wait for the deployment to finish, then
   the two API commands. If your flyctl has no `secrets deploy`, use the same
   `fly secrets set` line without `--stage` (it restarts the app's machines).
4. Verify, without reading any secret value:
   - `fly secrets list -a project-hello-phone-voice` and `-a project-hello-api`
     show every bundle name (digests only) and no stray M036 name.
   - `fly machines list -a project-hello-phone-voice --json` again: every
     machine must be on the NEW release (the same image / version for all);
     any machine on an older release is a partial deploy (step 6).
   - Start EVERY phone machine (`fly machine start <id> -a project-hello-phone-voice`,
     one per machine) and read EACH machine's own start-up line, the first one
     after that machine's latest boot (an older line from an earlier boot does
     not count):
     `fly logs -a project-hello-phone-voice --machine <id> --no-tail | Select-String phone_m036_bundle_profile`
     Every machine must show `bundle_on`, `schema=971d-0356-87f5-bbb9`,
     `option_count=27` (one per voice child in the "Child flags" table above;
     `tests.test_m036_bundle` pins this number to the code), and no
     `dependency_violation` / `unsupported_profile`.
     For a named state (`state:<name>`) compare with that state's phone-worker
     fingerprint in the table above instead; its option count is the number of
     children it leaves on (26 for `state:launch-s28-on`, 25 for `state:launch-s27-on`,
     24 for `state:launch-s26-on`, 23 for `state:launch-s24-s25-on`,
     22 for `state:launch-s25-off`, 21 for `state:launch-s24-s25-off`), and the TTS line
     shows the v3 voice because Bulbul v4 is off in all of them.
     One machine short of that is a partial failure (step 6). The API line must
     show `bundle_on` with `schema=453a-1278-1963-4237` for the launch state
     (carried-answer scoring off), or `schema=bea3-d9d0-57a9-c66b` if the
     complete bundle (`all-on`) was released.
   - The first owner call's `phone_stt_profile` line is `selected_v4` and its
     `phone_tts_profile` line `selected_v4` with `simran_en_conversation`; any
     `release_blocked_*` row is a release failure.
5. Only now run the owner's fifteen-scenario production battery, still under
   `operator_pause` and through the owner test gate
   (`docs/runbooks/phone-owner-test-gate.md`). Wait for each call AND its
   assessment to finish before the next configuration change. Each OWNER row
   of section 7 moves from `PENDING-OWNER` to `MEASURED` (or `INSUFFICIENT`)
   here. Ordinary admissions stay halted until every OWNER row is `MEASURED`
   and the owner accepts the battery; only then lift `operator_pause`.
6. Partial failure at any step (a command failed, a machine on an older
   release, a fingerprint differs, a `dependency_violation`, an
   `unsupported_profile`, a `release_blocked` row): the halt STAYS raised;
   restore BOTH apps to the baseline (section 5, steps 3-4 only, never step 5
   here) and re-verify `bundle_off` on every machine. Never leave one app on
   the new profile.

## 5. Rollback

Emergency (any first-day halt trigger in section 6):

1. Halt new admissions first: `POST /api/phone/halt`. A halt does not end a
   connected call: only if an active call itself must end, use the existing
   room / worker abort card.
2. Drain: wait for live calls to end and for queued and in-flight assessment
   jobs to finish (a dialing halt does not stop assessments). Run the section 3
   gate.
3. Master OFF in both apps, phone worker first, with the complete baseline
   profile (every switch named, so a stale secret cannot keep a child on):

   ```powershell
   node scripts/m036-release-profile.mjs commands --target all-off
   ```

4. Verify `bundle_off` with `schema=ed94-6da6-497c-2e11` (phone worker) and
   `schema=af19-cd98-e4dd-0069` (API); the next call's `phone_stt_profile` /
   `phone_tts_profile` lines must not be `selected_v4` (the baseline is Saaras
   v3 and Bulbul v3 Simran) and assessments use the old scorer policy.
5. Resume admissions only when healthy. Later, to return to the manifests'
   own pins, `fly secrets unset <names> -a <app>` at zero live calls; verify the
   same `all-off` fingerprints.

Assessments produced before the rollback are never rerun or edited.

Surgical containment (only a state from section 1's table, after the same
halt / drain / gate):

```powershell
node scripts/m036-release-profile.mjs generate --app voice --target surgical-off:PHONE_WATCHDOG_SPEECH_PAUSE --out "$p\voice.env"
node scripts/m036-release-profile.mjs generate --app api   --target surgical-off:PHONE_WATCHDOG_SPEECH_PAUSE --out "$p\api.env"
node scripts/m036-release-profile.mjs validate --voice "$p\voice.env" --api "$p\api.env"
node scripts/m036-release-profile.mjs commands --target surgical-off:PHONE_WATCHDOG_SPEECH_PAUSE
node scripts/m036-release-profile.mjs fingerprint --app voice --profile "$p\voice.env"
```

The start-up line must then be `bundle_on` with the printed fingerprint; an
`unsupported_profile` means the state is not supported: roll the master back.

S13 follow-up wording rollback (the bundle stays ON; S13's follow-ups go back
to the previous fixed sentences, byte for byte). `PHONE_FOLLOWUP_WORDING` is
S13's one configuration value: `model` (default, the model words the one
missing-part follow-up) or `fixed`. It is the only supported changed value:
`all-on` plus `fixed` (generated or by hand) is exactly the
`rollback:PHONE_FOLLOWUP_WORDING` state and is accepted; any surgical state
plus `fixed` is refused as `untested_state`. Same halt / drain / gate first:

```powershell
node scripts/m036-release-profile.mjs generate --app voice --target rollback:PHONE_FOLLOWUP_WORDING --out "$p\voice.env"
node scripts/m036-release-profile.mjs generate --app api   --target rollback:PHONE_FOLLOWUP_WORDING --out "$p\api.env"
node scripts/m036-release-profile.mjs validate --voice "$p\voice.env" --api "$p\api.env"
node scripts/m036-release-profile.mjs commands --target rollback:PHONE_FOLLOWUP_WORDING
```

Expect `bundle_on` with `schema=0da0-8145-b80b-55eb` on the phone worker.

Reconnect-probe rollback (the bundle stays ON; on a leg resumed after a dropped
line S07 and S13 ask no NEW repair or follow-up, the earlier fail-closed rule;
a call that never drops is unchanged). `PHONE_RECONNECT_PROBES` is `fresh`
(default) or `none`; `all-on` plus `none` is exactly the
`rollback:PHONE_RECONNECT_PROBES` state. Both rollback values together, or
`none` with any surgical state, is refused as `untested_state`. Same halt /
drain / gate first:

```powershell
node scripts/m036-release-profile.mjs generate --app voice --target rollback:PHONE_RECONNECT_PROBES --out "$p\voice.env"
node scripts/m036-release-profile.mjs generate --app api   --target rollback:PHONE_RECONNECT_PROBES --out "$p\api.env"
node scripts/m036-release-profile.mjs validate --voice "$p\voice.env" --api "$p\api.env"
node scripts/m036-release-profile.mjs commands --target rollback:PHONE_RECONNECT_PROBES
```

Expect `bundle_on` with `schema=8015-cb0e-cae3-c555` on the phone worker.

Bot-type openers rollback (0169; the bundle stays ON). `PHONE_BOT_TYPE_OPENERS`
is `on` (default) or `off`. Off: an agent whose bot type is Warm calling or
Reactivation gets today's call (no opener, the standard role line, then
question 1); a Cold calling agent and an agent with no bot type are not
affected (the cold opener's own kill switch is `PHONE_INTEREST_CHECK`).
`all-on` plus `off` is exactly the `rollback:PHONE_BOT_TYPE_OPENERS` state.
Same halt / drain / gate first:

```powershell
node scripts/m036-release-profile.mjs generate --app voice --target rollback:PHONE_BOT_TYPE_OPENERS --out "$p\voice.env"
node scripts/m036-release-profile.mjs generate --app api   --target rollback:PHONE_BOT_TYPE_OPENERS --out "$p\api.env"
node scripts/m036-release-profile.mjs validate --voice "$p\voice.env" --api "$p\api.env"
node scripts/m036-release-profile.mjs commands --target rollback:PHONE_BOT_TYPE_OPENERS
```

Expect `bundle_on` with `schema=09af-37e6-4b0a-442d` on the phone worker. Per
call, the `phone_call_opener` line names the opener: `schema=pitch` (cold, as
before), `pitch_warm`, `pitch_reactivation`, or `return_check_<type>` on a
callback leg the candidate asked for. Warm candidates who said they never
applied show as `phone_interest` lines with `error_category=denied_applying`
or `warm_downgraded`.

From the owner's launch state (`surgical-off:PHONE_SCORE_CARRIED_ANSWERS`),
note that both configuration-value rollbacks above are tabled against
`all-on`: their generated API profile and their API commands turn
`PHONE_SCORE_CARRIED_ANSWERS` ON. The tool refuses the mix of a rollback voice
profile with the launch API profile (`untested_state`). So from the launch
state, either accept carried-answer scoring ON with the rollback, or use the
emergency rollback above (`all-off`, the previous production bot), which is
the same from every state.

## 6. First-day watch

Watch until at least 30 scored calls AND 100 eligible non-gate response turns
(not one calendar day). Low volume is insufficient evidence, never a pass.
Comparisons are observational (no concurrent randomised control) and
stratified by time of day, retry and reconnect.

| Signal | Threshold | Response |
|---|---|---|
| False consent grant, new false human termination, lost correction or wrong-key credit, duplicate audio, confirmed recovery over the candidate's speech | 1 confirmed event | Halt immediately, investigate, normally master rollback after drain |
| Invalid model/voice (`release_blocked_*`), empty or failed fixed disclosure, unrecovered provider socket, unsafe cancellation drain | 1 event | Halt and roll back unless an externally verified transient cause and safe recovery are established; do not keep admitting to build a denominator |
| Recovery quiet gap > 7 s, or no safe output by 10 s, on a healthy provider | 1 unexplained event | Gate failure: incident review (provider fault vs speech-state uncertainty) |
| Normal speech-end-to-output latency p50/p90 vs the qualified baseline | > +0.3 s sustained in two consecutive 50-turn windows | Halt; before 100 turns, manually review every excessive gap; never compare a pooled p90 with historical medians of p95s |
| Bot-initiated essential repair (S07) | any per-question / per-call cap breach (caps count per call leg: on a call with a dropped line, check them per leg; up to one more repair per resumed leg on the question it re-enters on is the owner-accepted lane L bound, not a breach) | Halt |
| Essential repair rate | > 0.10 per call over the first 30 relevant calls (count per conversation, all legs together; report the number of legs and the `*_reconnect_entry_key` count beside it; that count is an UPPER BOUND on owner-accepted "heard twice" events, not a count of them, because it also fires when the earlier leg never probed that key), or any repeated false repair on a clear answer | Pause and audit every trigger |
| General follow-ups (S13) | mean > 1.0 per call, precision < 95%, a repeated slot or an added-time breach | Pause and audit |
| Watchdog / fallback | three consecutive screening fallbacks, or any repeated recovery in one episode | Halt; report counts and reasons per 100 eligible responses |
| Salary, selection, guaranteed next step or expired-date promise | 1 occurrence | Immediate review; pause if reproduced |
| Consent re-asks, missing short answers, early endings, provider errors, carrier vetoes | 1 new lost clear consent/yes/no answer or 1 false carrier hit | Blocks continued rollout; review every changed case grouped by gate / reconnect phase |

Listen to the first 10 complete calls, every early repair / fallback / cap
breach, and a stratified sample through call 30 (numbers-only logs cannot
judge warmth). General telemetry stays content-free; listening uses the
existing authorized access paths.

## 7. Release gate checklist (every RCA item -> the measurement that proves it)

Every row carries an explicit state: `MEASURED` (numerator, denominator and
pass rule shown), `PENDING-OWNER` (needs the owner battery, section 4 step 5)
or `INSUFFICIENT` (missing or zero denominator). Rows whose evidence is SIM,
RIG, SCORE, STT, TTS or CI are PRE-ENABLE rows: all `MEASURED` before section 4
step 1. OWNER evidence is POST-ENABLE: measured under `operator_pause` before
the halt is lifted. A row is never treated as passed while `PENDING-OWNER`.

The release is authorized only when EVERY row below is measured on the exact
integrated release tree, OFF vs ON, with a numerator and denominator, and no
row regresses; zero critical failures; at least one demonstrated benefit in
answer ownership, missing-slot evidence or unsupported claims, plus S04's
effect on real streamed patterns. A missing or zero denominator is
INSUFFICIENT, never PASS. RCA source: `C:\tmp\rca-spa\stage\report_final.md`
(executive summary items 1-7 and the themes).

Evidence sources:

- **SIM** = S12 simulator `report.json` (`requirements` rows by name,
  `release_gate`), provider mode on the release tree (deterministic mode is
  plumbing evidence only) - `docs/runbooks/phone-m036-s12.md`.
- **RIG** = S17 audio rig `compare` rows (`latency` p50/p90, `dead_air_4`,
  `dead_air_7`, `talk_over_seconds`, `bot_lines_cut`, `lost_answers`,
  `wrong_question`, `repeated_questions`, `followups`, `unjustified_followups`,
  `unsupported_claims`, `legal_exact`, `goodbye`, `provider_errors`), today arm
  vs new arm with `bundle-children.env` - `docs/runbooks/phone-m036-s17.md`.
- **SCORE** = S05 non-writing scorer replay (`app/api/scripts/m036-score-replay.ts`:
  `paired`, `changedVerdicts`, `changedAssessments`, `policyPromptPairsChanged`)
  plus manual review of every changed verdict - `docs/runbooks/phone-m036-s05.md`.
  For simulated OFF/ON transcripts the fresh-inference adapter
  (`app/api/scripts/m036-score-fresh.ts`, test switch `PHONE_M036_SIMULATION`)
  scores each transcript with `PHONE_SCORE_STT_AWARE` effectively off and on
  on the production scoring model.
- **STT** / **TTS** = S03 three-arm streamed STT rehearsal and S10 v3/v4 TTS
  rehearsal - `phone-m036-s03.md`, `phone-m036-s10.md`.
- **OWNER** = the fifteen-scenario production battery (section 4 step 5).
- **CI** = Linux CI: quality, required real-SDK suites with zero skips,
  env / worker / container contracts, API typecheck and tests.

| RCA item | What must be shown | Measurement (pass rule) |
|---|---|---|
| Exec 1: protect the answer and the question; 244 cut-marked lines in 94/115 calls | No unheard question credited; split answers and corrections kept; fewer stale collisions; useful cancellation | SIM `Protect unheard questions, Executive1` (A=0), `Preserve split answers and corrections` (A=0), `Fewer stale collisions` (A<=B), `Effective cancellation` (>=2 streamed patterns, <=2 cancels/exchange); RIG `lost_answers`, `wrong_question`, `bot_lines_cut`, `talk_over_seconds` (new<=today); OWNER calls 3, 4, 11, 12 |
| Exec 2: missing or corrupted evidence treated as failure; 14 insufficient-evidence verdicts | No unsupported low score, fabricated number or cleared real contradiction | SCORE all 115 copied calls + controls (unsupported low scores / fabricated numbers A=0; every changed verdict reviewed by a person); SIM `Scoring evidence, Executive2`, `Incomplete cases / metric weights` |
| Exec 3: clarify essential answers; weak probes in 94 calls | Narrow essential repair, bounded follow-ups, shared budgets | SIM `Essential repairs, Executive3` (>=95% precision; mean<=0.10/call), `General follow-ups` (>=95% precision), `All clarification bounds` (1/key, 3/call, essential<=2; duplicate debits A=0), `Mandatory current-question evidence`; RIG `followups`, `unjustified_followups`; OWNER calls 5, 6, 7 |
| Exec 4: gate, carrier phrases, stop / call later | Carrier text never books a callback; human negatives still route; callbacks and withdrawals honoured | SIM `Carrier callbacks, Executive4` (A=0 targeted carriers and human false positives), `Callback and withdrawal agency` (100% routed), `Gate/early-drop/remaining Later surfaces`; OWNER calls 8, 9, 10, 14, 15 |
| Exec 5: degraded replies; 123 fallback events, unfinished streamed lines | Bounded speech-aware recovery, no dead air, tails recovered once | SIM `Dead air / bounded recovery, Executive5` (A=0 >7 s gaps), `Fallback bursts / reason attribution`, `Unfinished streamed lines` (A=0); RIG `dead_air_4`, `dead_air_7` (new<=today), `provider_errors`; OWNER call 12 |
| Exec 6: unsupported reassurance; fixed November 10 date in 88 plans | No unsupported claim; dates and pay UNKNOWN deferred honestly; scorer aligned | SIM `Unsupported factual claims, Executive6` (>=50% reduction, zero critical), `Dates/pay/next steps` (A=0); RIG `unsupported_claims`; SCORE date-policy controls; OWNER call 13 |
| Exec 7: Saaras v4 behind a flag | Streamed accuracy, short answers, segmentation, wire parity | STT three-arm rehearsal (material errors A<=B; no new lost short consent/yes/no; empty finals / fragments not higher; required URL fields present ON); SIM `STT material accuracy, Executive7`, `Short consent/yes/no preservation`, `STT segmentation`, `STT wire parity`; CI Saaras v4 real-SDK contract |
| Theme: turn-taking and interruptions | Same as Exec 1, plus latency not worse | SIM `Reply latency / no added normal pause`; RIG `latency` p50/p90 (no point regression; provider ceiling +0.3 s) |
| Theme: latency, silence and cut-off lines | Same as Exec 5 | SIM / RIG rows above; first-day watch latency row |
| Theme: conversation flow and question quality | No ignored input, no repeated answered question, bounded brevity | SIM `Repetition and ignored input` (A=0), `Repetition and brevity`, `Total call length and probe overhead` (total A<=B; probe p50<=20 s, p90<=60 s); RIG `repeated_questions` |
| Theme: candidate questions and factual claims | Q&A answered from facts or deferred once; invite delivered | SIM `Candidate Q&A` (loops A=0), `Delivered questions invite` (100% healthy eligible); OWNER call 13 |
| Theme: opening, consent and closing | Legal bytes unchanged; no invalid grant; clean opening seam; delivered goodbye | SIM `Consent/opening protection` (A=0), `Opening seam` (duplicates A=0), `Goodbye and Q&A degradation` (100% delivery); RIG `legal_exact`, `goodbye`; CI `test_phone_disclosure_pinned` |
| Theme: scoring and verdict alignment | Same as Exec 2 | SCORE rows above |
| Theme: frustration and experience (reader mean 2.58, not satisfaction) | Not worse on blind paired judgement | SIM `Warmth/naturalness` (means>=baseline, lower 95% bound > -0.25), `Experience`; human listening of the worst new outputs; OWNER battery |
| Theme: early drop-offs | No new early failures; unknown causes labelled | SIM `Gate/early-drop/remaining Later surfaces`; `Reconnect continuity` (A=0 on supported resumes); OWNER call 11 |
| Voice (S10, owner choice `simran_en_conversation`) | Valid, intelligible audio; first output not slower | TTS rehearsal (errors / empty / clipped A=0; first output p50/p90 <= v3 + 0.3 s; consent intelligibility >= v3); SIM `TTS validity/intelligibility` |
| Isolation and rollback (this slice) | All OFF and master OFF with every child ON equal the baseline; rollback restores v3 / v3 Simran / old scorer | SIM `Isolation / rollback`, `Master-OFF isolation (byte-identical)` (A=0); RIG today arm with `bundle-children.env`; `tests.test_m036_bundle`, every slice's dark-arm tests, `scripts/m036-release-profile.test.mjs`, API `phone-bundle` / `phone-stt-scoring` tests; section 5 fingerprints |
| Persistence and observability honesty | No log leaks; fixed copy captured; no historical writes | SIM `Persistence/observability honesty` (A=0); CI log-allowlist tests |

Not fixed by this bundle (report them, never relabel them as passes): broad
post-playout recovery, generic numeric confirmation, phone acknowledgement
hold, general missing-question sweeps, same-day callback scheduling, consent
rewording, SDK upgrades, a distinct incomplete/callback outcome in scoring and
integrations.

## 8. Tests that own this runbook

- `app/voice-livekit/tests/test_m036_bundle.py`: contract mirror, one master
  reader, master-OFF overrides for every child (readers, worker map,
  coordinator), dependency rules, every supported surgical state, start-up
  line, whole-bundle coordinator invariants.
- `scripts/m036-release-profile.test.mjs` (+ `check-repo`, in the quality
  workflow's node job): profiles, fingerprints, surgical closures, cross-app
  pair, malformed / partial profiles, the live-call gate, Fly commands.
- `app/api/src/__tests__/phone-bundle.test.ts`, `phone-stt-scoring.test.ts`,
  `phone-score-flags.test.ts`: the API master, the scorer / date-policy pair
  and its OFF equivalence.
