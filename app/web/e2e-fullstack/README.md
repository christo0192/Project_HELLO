# Full-stack role suite

Four made-up people (an admin, an interviewer, a viewer, and somebody with a company login and no role) walk the real web app, which asks the real API, which reads a real PostgreSQL with every migration applied. The role gates, the owner filters and the database rules are the product's own.

`e2e/` is the other suite: fast, many screens, a pretend API that does not check roles. Use this one for anything about who may see or do what.

What each person should get is in `expectations.ts`, as tables. The tests in `roles.fullstack.ts` only walk them.

## Run it

You need two programs that this repository does not ship, each unpacked anywhere:

- PostgreSQL 17 binaries, with contrib
- PostgREST, a recent version

In `app/web`, with `npm ci` done here and in `app/api`:

```powershell
$env:ROLE_SUITE_PG_BIN = 'C:/path/to/pgsql/bin'
$env:ROLE_SUITE_POSTGREST = 'C:/path/to/postgrest.exe'
npm run e2e:fullstack                       # everything
npm run e2e:fullstack -- -g "interviewer"   # one role
```

Playwright starts the stack and stops it again. To keep one running while you write tests, start it yourself and tell Playwright to use it:

```powershell
node e2e-fullstack/stack/start.mjs          # prints "ready"
$env:ROLE_SUITE_REUSE = '1'; npm run e2e:fullstack
```

Start it again before a run whose result you want to keep: the tests at the end change records.

| Variable | Meaning | Default |
|---|---|---|
| `ROLE_SUITE_PORT` | first of seven ports in a row | 25510 |
| `ROLE_SUITE_WORK` | the database, the logs and the sessions | `.work` here |
| `ROLE_SUITE_SHOTS` | a screenshot per role and page | `.artifacts/shots` here |
| `ROLE_SUITE_REPO` | another checkout to run the same suite against, to compare | this one |

The first start applies every migration (up to two minutes) and keeps the result as a template database, named after the migrations' content; later starts copy it.

## What is real

- The web app, from source, through the same Vite config as `e2e/`.
- The API process (`src/index.ts`), with its middleware, role gates, owner filters, rate limits and read models.
- PostgreSQL with the whole migration chain, row-level security and grants, reached through PostgREST with the same database roles as in production.
- Access: the access list, the first sign-in link, the membership and the shared-viewer rule all run as in production, on rows an admin's "add" would have made.
- Ask Hiku's engine, its tool list per role, and one tool call that goes through the real routes as the person chatting.

## What stands in for something else

- **Google sign-in and Supabase Auth.** The browser starts with a session signed with a key made up for this run, and `stack/gateway.mjs` answers "whose token is this". So the sign-in page, Google, token refresh and the API's local token check (`AUTH_VERIFY_MODE=local`) are not covered. No product code knows about any of this: the API is pointed at another Supabase address, as in any other environment, and it accepts these tokens only because that address vouches for them.
- **`auth` and `storage` schemas**: small copies of the parts the product reads (`stack/bootstrap.sql`).
- **File storage**: signed links work, but the audio is not playable.
- **Realtime**: joins are answered, nothing is pushed.
- **The model**: `stack/brain.mjs` asks for one candidate search and repeats the names it got.
- **Ashby, telephony, LiveKit, WhatsApp, email**: absent. The API may only open connections to this machine (`stack/net-guard.mjs`), and the workers that would dial or send are off.
