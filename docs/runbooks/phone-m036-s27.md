# Phone M036 S27: auto question parts

Owner (2026-12-07): "have the bot work out each question's parts automatically
when the question is saved, so edits and new questions keep the precision."

## What it does

- **API (`QUESTION_PARTS_AUTO`, default `off`).** When a role is created or its
  template saved (this includes Save of an Ask Hello draft), when a candidate's
  own question set is written, and once per API start (every active role and the
  default plan), a background job splits every NEW question text into 1 to 4
  parts with one DeepSeek request per batch of up to 20 texts (scoring model,
  reasoning `none`, JSON mode, `max_tokens` 4000, 60 s). Every label passes the
  gates in `app/api/src/lib/question-parts.ts` (shape, kind, characters, length,
  banned meta words, grounded in the question's own words). Rows live in
  `screening_v2.question_parts` (0164), keyed by a hash of the normalised text.
  At call start `/assessment/start`, `/assessment/state` and
  `/assessment/consent-start` add `parts` to each plan question that has a ready
  row (one read, 300 ms cap). A save never waits for, fails on or slows down for
  any of this; a missing row is today's behaviour.
- **Worker (`PHONE_AUTO_QUESTION_PARTS`, S27, default `off`, requires S26).** The
  worker re-checks the parts with the same gates (`phone_part_gates.py`, same
  fixture `config/question-parts-gates.json`). On a question with 2 or more parts
  and NO reviewed spec, S26's doubt turn reads the reply against the parts: a
  bare yes / no in code; anything else by ONE fail-open reading request (flash,
  1.2 s cap, its own breaker), over everything the bot holds as this question's
  answer (earlier turns on the same question included). The bot then asks only
  the parts left open, once, in its own words (S26's ledger, never a fourth ask,
  never the whole question again). Reviewed specs keep exactly S26's path. A pay
  or notice question whose reply asks the bot a real question keeps S26's
  essential path.

## Delay

Only answer turns of unreviewed multi-part questions pay the reading (about 4 to
5 turns per call on the owner's plan). Worst case 1.2 s, then the bot advances.
No speculative start yet: whether one is needed is decided from the latency the
paid check measures.

## Logs (content-free)

- API: `question_parts_derived` (`ready_N_single_N_failed_N`), `question_parts_job`
  (outcome), `question_parts_attach` (`attached_N`, `timeout`, `error`),
  `question_parts_enqueue_failed`, start-up `question_parts_host_not_started`.
- Worker: `phone_auto_parts` with `auto_prefilter`, `auto_shortcut`,
  `auto_reading_ok` / `auto_reading_unavailable` (reason, duration),
  `auto_superseded`, `auto_refused`, `auto_all_given`, `auto_ask`; S26's log
  carries `doubt_ask_auto_parts`; the S21 trace line names `s27_auto_parts`.

## Switch on (dark first)

1. Apply migration 0164 (`supabase db push`); it adds one table and nothing else.
2. API: `fly secrets set QUESTION_PARTS_AUTO=on -a project-hello-api`. The
   backfill runs on the first `questions` tick of the Ashby runtime (it needs
   `ASHBY_RUNTIME_ENABLED` and its siblings; without them the start-up line
   `question_parts_host_not_started` says so). Check the Agents editor: each
   question shows "The bot listens for: ..." once its parts exist.
3. Worker, at zero live calls with admissions halted:
   `node scripts/m036-release-profile.mjs generate --target state:launch-s27-on --app voice`
   and apply it as in `docs/runbooks/phone-m036-bundle.md` section 4. Expected
   phone-worker fingerprint `734a-168c-49b2-4e66` (API `453a-1278-1963-4237`).

## Rollback

- Worker only (immediate): `state:launch-s26-on` (S27 off), phone-worker
  fingerprint `72d9-c189-7859-99a6`. Behaviour and request bytes are S26's.
- API: `fly secrets unset QUESTION_PARTS_AUTO -a project-hello-api` (no enqueue,
  no derivation, no lookup; call-start responses byte-identical). The table can
  stay; it is inert.

Every pairing of old and new web, API, database and worker works: an old worker
ignores `parts`; a new worker without `parts` runs S26; an API without the table
attaches nothing; an old API answers the editor's parts request with 404 and the
editor hides the line.
