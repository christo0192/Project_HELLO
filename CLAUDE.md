# Working in this repository

HIKU screens job candidates by phone and by video interview. It is live, with
real candidates: a merge to `main` deploys. `README.md` lists the apps.

**The repository is public.** No secrets, candidate data, people's names, phone
numbers, emails, private links or unfixed security problems in code, tests,
docs, commit messages or pull requests. The secret scan reads the history of
every branch, so removing a secret in a later commit does not help.

## Which documents to trust

Trust the code, the newest migrations and `docs/runbooks/`. Do not trust
`PLAN.md`, `docs/HANDOVER.md`, `docs/current-state.md`, `app/README.md` or
`config/current-state.json` for how things work now: they describe the
browser-only prototype of August 2026. Runbooks can be old too, so check the date.

## The apps

- `app/api`: Express and TypeScript. Routes in `src/routes`, rules in `src/lib`,
  outside services in `src/integrations` (Ashby, LiveKit, Plivo, Google, Recall,
  WhatsApp), scoring in `src/services`.
- `app/web`: React and Vite. Pages in `src/pages`, shared code in `src/lib`.
- `app/voice-livekit`: the Python voice worker. `agent.py` starts both bots and also
  holds the phone conversation, so an edit there can stop either one. `phone*.py`
  are the phone bot (Christy); `r1_*.py` are the interview bot (Lexy). One image,
  two Fly apps: `fly.phone.toml` and `fly.toml`.
- `app/supabase`: migrations and SQL tests. All tables are in `screening_v2`.
- `app/r1-watch`, `app/hiku-brain`, `app/accent-scorer`: small private services,
  each with a README and its own manual deploy workflow.
- `app/voice`: the old Pipecat worker. Reference only, never run.

"R1" in names means Lexy's interview; "phone" means Christy's calls.

## Where the main rules live

| Rule | Place |
|---|---|
| Who may be called, when and how often | SQL: the newest declaration of `admit_phone_attempt` and the `phone_*` functions |
| What happens after a call | SQL: the newest declaration of `apply_phone_event` |
| Which waiting calls are due | SQL: `list_phone_due`; loop in `app/api/src/lib/phone-runtime/due-loop.ts` |
| Calling hours in India time | SQL, mirrored in `app/api/src/lib/phone-screening/ist-window.ts` |
| Calling rules in words | `docs/runbooks/phone-dialing-sop.md` (check against the SQL) |
| The phone conversation | `app/voice-livekit/agent.py`, function `_run_native_phone_screening` |
| Phone scoring | `app/api/src/services/assessment.ts`, `app/api/src/lib/scorecards/` |
| Interview scoring | `app/api/src/services/r1-assessment.ts` |
| Meet interviews and booking | `app/api/src/lib/r1/meet/` |
| Ask Hiku | `app/api/src/lib/hiku/` |
| Verdict words on screen | `app/web/src/lib/recommendation-labels.ts` |
| Settings | `config/environment.schema.json` |

Some rules are written in more than one place: calling rules are repeated in
`app/api/src/lib/hiku/pipeline-store.ts`, and verdict words in several API files.
Search for the others before you change one.

To find what a SQL function does today, search the migrations for its name and
read the highest-numbered file that declares it. Older bodies are history. Also
search for `pg_get_functiondef`: a few migrations edit a live body in place, as
0020 and 0022 did with the provenance checks.

## Before you push

Run the parts you changed. CI runs everything.

| Changed | Run |
|---|---|
| API | in `app/api`: `npm run typecheck`, then `npx vitest run <files>` |
| API imports or start-up | `npm run build`, then start the built server (`npm run start:prod`) |
| Web | in `app/web`: `npm run lint`, `npm run test:typecheck`, `npx vitest run <files>`, `npm run build` |
| Voice | in `app/voice-livekit`: `python -m unittest tests.<module>` |
| A migration | its test in `app/api/src/__tests__`, the migration guard tests there, and its `scripts/test-*.sh` if it has one (needs Docker) |
| A workflow | `node scripts/quality-workflow.test.mjs`, `node scripts/deploy-fly-workflow.test.mjs` |
| A setting | `node scripts/check-env-contract.mjs` |

- Run the full type check, not only the changed files. The API one needs more
  than 2 GB of memory.
- The full test suites are slow. On a small machine run single files with
  `--maxWorkers=1` and leave the rest to CI.
- If a test fails, run it on `main` too before you blame or excuse your change.

## Known traps

**Migrations**
- Never edit, rename or delete a migration that is on `main`: production will not
  run it again, and CI refuses it. Write a new one.
- The number must be free. Check `main` and the open pull requests just before merging.
- To change a function, copy the body from its newest declaration. If two branches
  copy the same one, the second to land silently removes the first one's change:
  compare again just before merging.
- Guard tests in `app/api/src/__tests__` refuse a later migration they have not
  reviewed. Read the message, make sure your file does not break what that test
  protects, and only then add the entry it asks for. Never loosen the test.
- A migration that declares again a function from a file listed in `PHONE_MIGRATIONS`
  (`app/api/src/__tests__/support/phone-migration.ts`) belongs in that list too,
  newest first. Otherwise the tests go on reading the old body.
- When you change a function production depends on, add or update its line in
  `scripts/verify-prod-function-drift.sh`. Keep the format: many tests read it.
- The production migration role is not a superuser, but a local test database
  usually is. Owner changes, extensions and custom settings can pass locally and
  fail in production.
- Migrations run after `Quality` passes on `main`, well after the merge.

**Deploys**
- The web app is live about a minute after a merge, before the API and the
  migrations. A page must cope with a route that is not there yet.
- Green tests do not prove that the API starts: two files that imported each other
  once passed every test and crashed the server. `api-module-load.test.ts` covers
  this now; add new entry modules to it.
- A new push cancels the older run of the same pull request. Runs on `main` are
  never cancelled, because a cancelled run means no deploy. Keep it that way.

**Code**
- `supabase-js` returns errors, it does not throw. Check `error` on every read and
  write: an ignored failed read looks like "no data".
- Switches do not all work the same way. Many are off unless spelled exactly right,
  some with `on` and others with `true`. Many phone safety switches are the
  opposite: on unless the value is exactly `off`, so removing one or writing
  `false` leaves it on. Read the code that parses the switch before you change it.
- A new voice module needs its line in `app/voice-livekit/Dockerfile` and in the
  compile step of `quality.yml`.
- A changed API route also changes `app/api/openapi/openapi.yaml`, which is kept by hand.
- Test fakes can share the code's wrong belief about an outside service. For a new
  outside call, start from a real answer with all personal data replaced.
- Many tests compare source text, so a rename or a changed comment can fail one.

## Do not touch

- `config/current-state.json` and `docs/current-state.md`: other workflows compare
  them with fixed old commits, and a change turns unrelated pull requests red.
- The lines that decide whether calls may go out, consent wording, scoring rules
  and spoken scripts, unless the task is about them. They need the owner's approval.
- Production data, settings and deploys, unless you were asked to.
