# Project HIKU

HIKU is an AI hiring-screening product. It is live, with real candidates.

- **Christy** screens candidates on the phone. She calls, asks the questions set
  for the job, and the answers are scored against the role's scorecard.
- **Lexy** runs the longer first-round interview, over Google Meet or in the
  browser, including a sales role-play.
- **Ask Hiku** is a chat for the hiring team: it reads the data and helps to set
  up jobs and bots.
- The **dashboard** is where the hiring team sees candidates, recordings,
  scorecards and verdicts. Candidates and jobs come from Ashby, and results go
  back to it.

The repository is public. Never commit secrets, candidate data, recordings,
names, phone numbers, email addresses or private links. Use made-up data in
tests, docs and screenshots.

## What is in `app/`

| Folder | What it is | Runs on |
|---|---|---|
| `api/` | Express and TypeScript API, and all background jobs | Fly |
| `web/` | React and Vite dashboard, booking and candidate pages | Vercel |
| `voice-livekit/` | Python voice worker on LiveKit Agents; one image, two apps: phone (Christy) and interview (Lexy) | Fly |
| `supabase/` | Postgres migrations for the `screening_v2` schema, and SQL tests | Supabase |
| `r1-watch/` | Watches the candidate's video during a Meet interview and reports episodes to the API | Fly |
| `hiku-brain/` | Runs one model step at a time for Ask Hiku | Fly |
| `accent-scorer/` | Scores phone recordings with a fixed voice model | Fly |
| `voice/` | The older Pipecat worker, kept for reference only | not run |

## How a change reaches production

1. A pull request runs `Quality`, and the web end-to-end and Supabase checks
   when their files change. A newer push cancels the older run.
2. After the merge, Vercel publishes `web/` at once.
3. When `Quality` passes on `main`, `deploy-fly.yml` applies new migrations,
   checks the function bodies production runs, and then deploys the API and the
   voice workers that changed.
4. `r1-watch`, `hiku-brain` and `accent-scorer` deploy only by hand, each from
   its own workflow.

So a web page can be live before the API and the tables it needs.

## Where to read next

- `CLAUDE.md`: where the main rules live, what to run before pushing, and the
  known traps. Written for coding agents, useful for people.
- `docs/runbooks/`: how each part is run, switched on and rolled back.
- `docs/adr/`: architecture decisions.
- `docs/configuration.md` and `config/environment.schema.json`: settings.
- `CONTRIBUTING.md`: repository and dependency rules. Its request for a
  `PLAN.md` task number is no longer followed.

`PLAN.md`, `docs/HANDOVER.md`, `docs/current-state.md`, `app/README.md` and
`config/current-state.json` are records from August 2026 or earlier. They
describe a browser-only prototype and are **not** how the product works today.
They stay because CI checks still read them.
