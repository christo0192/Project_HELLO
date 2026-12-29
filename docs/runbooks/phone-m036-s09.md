# M036 S09: warm factual replies and dated role facts (phone, dark)

> **Bundle release (M036 S11).** This slice ships inside the M036 bundle,
> behind the master `PHONE_M036_BUNDLE`. Release, rollback and any
> surgical OFF follow `docs/runbooks/phone-m036-bundle.md` ONLY: complete
> profiles for BOTH apps (phone worker and API), generated and validated by
> `scripts/m036-release-profile.mjs`, behind the live-call gate. Any
> single-flag `fly secrets set` / restart command below is historical
> slice-review context; never run it against production.

Phone worker only. The browser (WebRTC) and R1 prompts are unchanged. Consent,
recording, opt-out, appeal and jurisdiction copy is unchanged.

## Switches

Each child works only when the master `PHONE_M036_BUNDLE` is also `on`.
Unset, empty, `off`, `false` and anything else mean OFF. `fly.phone.toml`
sets both children to `"off"`. They are never in `fly.toml`.

| Variable | Default | Effect when effective |
|---|---|---|
| `PHONE_WARM_FACTUAL_REPLIES` | `off` | Warm, non-evaluative copy plus a log-only claim audit (below). |
| `PHONE_DATED_ROLE_FACTS` | `off` | Role facts are resolved once per call, and dated start questions become open availability questions. |
| `PHONE_ROLE_FACTS_PROFILE` | `UNKNOWN` | Metadata JSON: `{"roleId","version","ownerVerified":true,"effectiveDateIst","expiresDateIst"}`. |
| `PHONE_ROLE_JOINING_DATE` | `UNKNOWN` | `UNKNOWN` or `YYYY-MM-DD` (IST calendar date). |
| `PHONE_ROLE_PAY_CEILING` | `UNKNOWN` | `UNKNOWN` or a whole INR amount per year between 100000 and 100000000, such as `1200000`. Anything else (for example `12` meaning 12 LPA) resolves UNKNOWN. |

The owner's current values are joining date UNKNOWN and pay ceiling UNKNOWN.
With those values the bot asks about the notice period and when the candidate
could realistically join, never names a date, and gives one warm, honest pay
deferral.

## Behaviour with PHONE_WARM_FACTUAL_REPLIES on

- Call prompt (cached prefix):
  - The TTS emotion examples "That's brilliant!" and "Love that!" are swapped
    for non-evaluative ones.
  - A "Warm and factual" block forbids verdicts on pay, notice, joining date,
    location and commute. It also forbids opening with "Noted", repeating
    uncertain numbers or names, invented rounds and timelines, and promised
    follow-ups. Since 2026-12-29 (owner) she may tell the interview rounds that
    are written in the job details, as they stand there and without a date.
    Rounds that stand only in the recruiter guidance stay private, and with
    none written she says she does not have that detail.
  - The shared `system_prompt` takes the explicit `phone_policy="warm_factual"`
    argument. It picks its sentences before the prompt is assembled (no
    replacement over the finished prompt, so recruiter text is never
    rewritten): no "Say the team will follow up", no "be extra reassuring",
    no "say the team will cover it", gap probing stays inside the current
    question, and the CLOSING rule says "say the team will review the
    conversation" in all three name variants (no "be in touch" promise, so it
    agrees with the Warm and factual block). The default (no policy) returns
    the historical bytes.
- Per-turn text: anchored swaps on the toolless rider (a sibling slice's edit
  elsewhere in the rider survives). It keeps "exactly ONE question, never two,
  never zero", "don't jump ahead to another topic" and "don't wrap up". The
  rider and the per-question instruction are each pinned to at most 3%
  longer. The toolfirst opener and style lines use non-evaluative examples.
- Model-authored closes: "say the team will review and be in touch soon"
  becomes "say the team will review the conversation".
- Deterministic fallback openers rotate through a non-evaluative set: no
  "Perfect", "Got it!" or "Makes sense". Only the exact base rotation is
  replaced; any other rotation passed in is returned unchanged.
- Claim audit, log only (it never gates speech), run after the reply is
  spoken. This line is logged: `error_type=phone_warm_claim_audit`, with
  `error_category` set to one of `salary_acceptance`, `guaranteed_follow_up`,
  `selection_promise`, `invented_rounds`, `date_promise` or
  `availability_approval`. It holds no words and no values. Contractions
  ("we'll", "they'll", "the team'll") are matched. A date or "good fit"
  inside a QUESTION is an ask, not a claim. The fixed closing clause "the team
  will be in touch about next steps" is approved copy and is not counted. A
  round that the job details name is not `invented_rounds`; a number of rounds
  that does not stand there is.
- Fix-C, deterministic output guards on every generated post-consent reply
  (`PhoneScreeningAgent._m036_warm_output`, pure code in `phone_warm_facts.py`),
  applied to the text stream before any other phone guard reads it, so audio
  and transcript agree:
  - Name cap: the record first name and any name the candidate gave for
    themself ("my name is X", "myself X"; or "this is X", "I'm X", "call me
    X" with a capitalised X that ends the phrase; never "company name is",
    never a common word) may be used in at most `PHONE_WARM_NAME_MAX_USES`
    (2) generated replies after the greeting, with at least
    `PHONE_WARM_NAME_MIN_GAP_LINES` (3) replies between uses. Only a vocative
    is removed (the name set off by a comma, a dash or the sentence end, after
    a sentence start, a comma or a greeting/thanks word: "No worries, X." ->
    "No worries."). A name used as a word of the sentence ("should I call you
    X or Y?", "years at Wipro", "what will be") is never cut. The identity
    check (`name_confirm`), the clarification policy and every protected
    phase are never edited; the generated goodbye (`closing`) counts against
    the cap. Logged `error_type=phone_warm_output`,
    `error_category=name_use_capped`.
  - Unsupported acknowledgement: on an ordinary screening reply to an answer
    (not a turn where the candidate asked something), whole sentences only.
    A sentence is flagged when a clause names notice, leave, pay, location,
    commute or a date AND adds at least two content words the candidate (or
    the question) never said, or when it moves a number onto another kind
    of unit: a number from the answer just given spoken back with another
    unit ("8.5 CTC" acknowledged as "eight and a half years"), or a pay
    figure from anywhere in the call read back as a time span. A rounding
    ("nearly three years") or a unit the candidate left out is not flagged,
    and a bare answer may take the unit the question asked for. A flagged sentence with nothing spoken yet is dropped (or, when
    it opened the reply, replaced by a neutral line that rotates through
    `PHONE_WARM_NEUTRAL_ACKS`); one whose true opening was already spoken is
    closed there ("Tin Factory, got it."). The last sentence of a reply is
    never changed, and neither is any sentence with a question cue, an
    imperative ("please", "kindly", "next", "let's talk"), two content words
    shared with the authorized question, or a subject that is the role, the
    company or the résumé. Logged `ack_unsupported_dropped`. Measured on the
    1,356 real-call bot lines that answer an answer: 97 changed, 0 last
    sentences changed, 0 question sentences lost, 0 new broken joins; the
    first speakable fragment is held 0 characters at the median, 3 at p90
    and 33 at p99 (offline, 3-character stream).
  - The wrapper keeps provider chunk objects (id and usage survive) and
    closes the provider stream when a downstream guard abandons the reply.
  - The prompt block adds two rules (no added reading of notice/leave/pay/
    location/dates, and when unsure repeat back the plain fact in the
    candidate's words rather than a stock thanks; the name rarely, never in
    two replies in a row), and the first rider swap keeps the base "react to
    the exact thing" anchor.

## Behaviour with PHONE_DATED_ROLE_FACTS on

- Resolution happens once, in `_run_phone_session`, before the immutable call
  prompt is built. It mirrors S05 `resolvePhoneRoleFacts` version 1:
  - The profile must carry the call's role ID, a safe version token,
    `ownerVerified` set to `true`, and strict full-year dates.
  - The window must cover the IST call date.
  - A joining date before the IST call date resolves to `expired`.
  - Everything else resolves to UNKNOWN, with the S05 reason.
- Until the API scorer reads the same three values, every KNOWN fact is
  reported UNKNOWN with reason `scorer_unpaired`
  (`PHONE_ROLE_FACTS_SCORER_PAIRED = False` in `phone_warm_facts.py`). The
  owner's values are UNKNOWN today, so nothing is lost.
- The result is logged once: `error_type=phone_role_facts`, with a category
  such as `joining_not_configured__pay_not_configured`. The category carries
  no values. The facts block is appended to the call prompt after the
  recruiter guidance, and it overrides any stale date or pay figure in that
  guidance.
- A plan question that asks ONLY about notice or availability and names a
  start or joining deadline, for example "What is your notice period, and if
  things move ahead, would you be able to start by November 10th?", is spoken
  as "What is your notice period, and when would you realistically be able to
  join?" A compound question (pay, competency or any other ask beside the
  date), a `report`/`begin` verb, or a numeric date without a year ("1/2 day
  shifts") keeps its stored wording; the Role facts block still governs it.
- The rewrite happens in `PhonePlanQuestion.__init__`, the single
  candidate-facing conversion boundary. `spoken_text` feeds generation,
  authorization and fallback; the new `objective_text` (the stored `text`
  unless it was rewritten) feeds the coverage precheck, the background
  coverage judge and every answer/coverage predicate in `agent.py`. A dated
  recruiter hint on a rewritten question is dropped. The stored `text` and
  key are unchanged, and the rewrite never depends on the clock.

S13 interaction: S13 follow-ups still evaluate a rewritten dated q8 with
the stored dated spec, so a bare "yes" to the open question gets one
notice-period follow-up (never the date); see the S13 runbook, Known limits.
The scorer half of this switch lives in the API: production turns it on only
through `docs/runbooks/phone-m036-bundle.md` (both apps, cross-app pair).

## Not covered here

- API scoring. S05 owns `phone-policy.ts`, which is not on this branch's base,
  so this slice does not edit `app/api`. The API reads no profile, so its
  facts stay UNKNOWN, and the voice side reports KNOWN facts as UNKNOWN until
  it does (above). Before KNOWN facts can be enabled, the API must read the
  same three values literally and `PHONE_DATED_ROLE_FACTS` must be declared
  for the API (off).
- HARD RELEASE DEPENDENCY: `PHONE_DATED_ROLE_FACTS` must not be on unless the
  S05 scoring context is on in the API. Otherwise the 88 stored plans whose
  metrics mention November 10 would be scored against an answer to a
  different (open availability) question. S11's release-profile validation
  owns this check.
- The fixed closing gate copy (`PHONE_ASSESSMENT_CLOSING_TEXT`, "the team will
  be in touch about next steps") is unchanged. It is in `gate_copy_texts` and
  spoken from a dozen sites, so changing it is an owner/orchestrator decision.
  The claim audit treats that clause as approved copy.
- Known gaps: the toolfirst/toolless llm_node exits are covered by a source
  check, not a behavioural llm_node run; and a dated hint on a question that
  is NOT rewritten (compound questions) still reaches the probe instructions.

## Rollback

`fly secrets set PHONE_WARM_FACTUAL_REPLIES=off -a project-hello-phone-voice`
(and/or `PHONE_DATED_ROLE_FACTS=off`), or set the master off. Only do this
when no call is live, or use `--stage`. Then fix `fly.phone.toml`, deploy, and
unset the secret only after that deploy. A secret shadows `[env]`.

## Tests

```powershell
Set-Location app\voice-livekit
python -m unittest tests.test_m036_warm_facts tests.test_prompting tests.test_phone_disclosure_pinned tests.test_codex_a_tts_first_fragment -v
```

OFF and master-OFF/children-ON are pinned to the sha256 of the parent commit's
(6bf42906) prompt bytes for fixed fixtures: call prompt with and without a
resume, per-turn instructions, browser prompt, fallback rotation and rider.
