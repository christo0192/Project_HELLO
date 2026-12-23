# Ask Hiku brain (`project-hello-hiku-brain`)

A tiny private service for the "Ask Hiku" chat (M047, slice S1). For every request from the API it
runs **one** stateless, tool-less `claude -p` step with the Claude Code CLI and returns the reply
text plus usage. It holds the Claude sign-in token and nothing else: no database credential, no
candidate data at rest. HIKU's own code (in the API) runs the conversation loop and every tool.

Ships dark: `HIKU_BRAIN_ENABLED` is off by default, and nothing in the API calls the brain yet.

## API (private, Flycast only)

Both routes need `Authorization: Bearer <HIKU_BRAIN_SECRET>` (compared in constant time).

| Route | Answer |
|---|---|
| `POST /v1/step` | Body `{"system_prompt": "...", "transcript": "...", "request_id": "..."}` (JSON, at most 1 MiB, unknown fields refused). `200` with `{ok:true, text, model_reported, usage, cost_usd, duration_ms, rate_limit, safety_stops, credential_expires_at, effort_requested}` or `{ok:false, code, detail}`. `503` `disabled` while the switch is off, `503` `busy` (with `Retry-After`) when both slots stayed taken for 30 s. `400`/`413`/`415` for a bad request. |
| `GET /v1/health` | Build, pinned CLI version and whether the installed one matches, model, `effort_requested`, login state (`unknown`, `ok`, `expired`, `model_unavailable`, `limited`, from the latest step), `credential_expires_at` when the CLI reported one, token age and "renew within N days" from day 330 (from `HIKU_CLAUDE_TOKEN_MINTED_ON`), latest allowance reading, slots in use. Answers while the switch is off. |

Failure codes (stable; the API words them for the user): `login_expired`, `model_unavailable`,
`model_mismatch`, `usage_limit`, `overloaded`, `step_budget`, `isolation_breach`, `timeout`,
`spawn_failed`, `bad_output`, `unsafe_input`, plus brain-side `busy` and `cancelled` (the caller
went away). The allowance reading passes `utilization`, `type`, `resets_at`, `status`,
`is_using_overage` and `overage_status` through as the CLI reports them; the API decides policy.

## How a step runs

`claude -p --model claude-opus-5-5 --effort medium --system-prompt-file <tmp>/system.txt --tools ""
--disallowedTools "*" --strict-mcp-config --disable-slash-commands --permission-mode dontAsk
--permission-prompts none --max-turns 1 --max-budget-usd 0.50 --no-session-persistence
--settings '{"switchModelsOnFlag":false}' --setting-sources "" --output-format stream-json --verbose`
(ruling R11), spawned with an argument array (no shell), the transcript on stdin, working
directory `/run/hiku/empty` (empty, read-only), and an environment built from an allowlist only:
`PATH`, `HOME=/home/hiku`, `CLAUDE_CONFIG_DIR=/run/hiku/claude`, `CLAUDE_CODE_OAUTH_TOKEN`,
`DISABLE_UPDATES=1`, `DISABLE_AUTOUPDATER=1`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`,
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

Before any text leaves the brain it checks the stream: the init event lists no tools, no MCP
servers and no plugin outside the four built-ins named in ruling R12 (`BUILTIN_PLUGINS` in
`src/runner.mjs`; CI confirms the image's real list), no hook event appears, and no tool call,
permission decision or tool result appears (else `isolation_breach`); exactly
one result; `is_error` false (errors are classified by `is_error`, never by subtype); every
per-model usage key is the requested model (else `model_mismatch`). A step that runs past
`HIKU_STEP_TIMEOUT_MS` (or whose caller hangs up) is stopped with SIGINT, then SIGTERM after 2 s,
then SIGKILL after 2 s more; 2 s after that its pipes are destroyed and the step ends anyway, so a
process that keeps stdout open cannot hold a slot. Logs are JSON lines with fixed fields; they never contain the prompt,
the transcript, model text, CLI stderr, the token or the secret.

## Security notes

- **`@` mentions.** The headless CLI reads any file named by an `@path` mention in its input, even
  with no tools, and nothing in the stream shows it; so every `@` in the transcript and the system
  prompt is replaced by the fullwidth sign `＠` (U+FF20) before the CLI sees them, and a step that
  still holds a plain `@` fails with `unsafe_input` without starting the CLI. E-mail addresses
  therefore reach the model written with the fullwidth sign.

## Settings

| Variable | Kind | Default | Meaning |
|---|---|---|---|
| `HIKU_BRAIN_ENABLED` | secret | `false` | Kill switch. Exactly `true` or `false`. |
| `HIKU_BRAIN_SECRET` | secret | (required) | Bearer secret shared with the API, 32+ characters. The brain does not start without it. |
| `CLAUDE_CODE_OAUTH_TOKEN` | secret | (required when enabled) | From `claude setup-token` on the chosen account. |
| `HIKU_CLAUDE_TOKEN_MINTED_ON` | secret | empty | `YYYY-MM-DD` the token was made; health counts its age. |
| `HIKU_CHAT_MODEL` | env | `claude-opus-5-5` | |
| `HIKU_CHAT_EFFORT` | env | `medium` | `low`, `medium`, `high`, `xhigh`, `max`. |
| `HIKU_STEP_MAX_USD` | env | `0.50` | `--max-budget-usd` per step (R17). |
| `HIKU_BRAIN_CONCURRENCY` | env | `2` | Steps at once (1 to 8). |
| `HIKU_STEP_TIMEOUT_MS` | env | `90000` | Per step (5000 to 115000). |
| `HIKU_BRAIN_QUEUE_WAIT_MS` | env | `30000` | How long an extra step waits for a slot before `busy`. |
| `HIKU_CHAT_FALLBACK_MODEL` | | empty | Must stay empty: the brain never passes `--fallback-model`. |

The brain **refuses to start** (exit 78, naming the variable, never its value) when any of
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
`CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_EFFORT_LEVEL` or `ANTHROPIC_MODEL` is set, when a setting
is malformed, when the image directories are wrong, or when the installed `claude --version` is not
`CLAUDE_CODE_VERSION`.

## One-time setup (owner)

1. Decide which Claude account the brain uses (open question Q1) and whether its terms allow it.
2. Create the app and its private address (no public IP, ever):
   ```
   fly apps create project-hello-hiku-brain
   fly ips allocate-v6 --private -a project-hello-hiku-brain
   ```
3. Make a random bearer secret (for example `openssl rand -hex 32`) and keep it for step 5.
4. On the chosen account, run `claude setup-token` (one-year token). Then set the brain's secrets
   from standard input, so neither value is typed on a visible command line or lands in shell
   history (never put them in chat or in a commit). In a bash shell:
   ```
   read -rs -p "bearer secret: " BRAIN_SECRET; echo
   read -rs -p "claude token: " CLAUDE_TOKEN; echo
   printf 'HIKU_BRAIN_SECRET=%s\nCLAUDE_CODE_OAUTH_TOKEN=%s\nHIKU_CLAUDE_TOKEN_MINTED_ON=%s\n' \
     "$BRAIN_SECRET" "$CLAUDE_TOKEN" "$(date -u +%F)" | fly secrets import --stage -a project-hello-hiku-brain
   unset BRAIN_SECRET CLAUDE_TOKEN
   ```
5. Repository secrets (GitHub, Settings, Secrets): `FLY_API_TOKEN_HIKU_BRAIN` (from
   `fly tokens create deploy -a project-hello-hiku-brain`) and `HIKU_BRAIN_SECRET` (the same value
   as in step 4; the API will use it too).
6. Run the **Deploy Hiku brain (Fly)** workflow on `main`, typing `project-hello-hiku-brain`. It
   refuses unless the secrets exist, the commit's Quality check is green, the app exists, it has a
   private Flycast address and no public one. It ends by reading `/v1/health` on the machine.
7. Leave `HIKU_BRAIN_ENABLED` false until the API side (later M047 slices) exists and the owner's
   switch-on checklist reaches it; until then the deploy only proves the image runs. Then:
   `fly secrets set HIKU_BRAIN_ENABLED=true -a project-hello-hiku-brain`, and check it with
   `fly ssh console -a project-hello-hiku-brain -C "node /app/src/selfcheck.mjs health"`.
   Note the cold-start time and decide on keep-warm (design 3.10).
8. The API side (later slices): `HIKU_BRAIN_URL=http://project-hello-hiku-brain.flycast:80` and the
   same `HIKU_BRAIN_SECRET` on `project-hello-api`.

## Kill switch

```
fly secrets set HIKU_BRAIN_ENABLED=false -a project-hello-hiku-brain
```
Every step then answers `503 disabled` without starting the CLI; health still answers. To stop the
whole chat, use the API switch: `fly secrets set HIKU_ENABLED=false -a project-hello-api`.

Renewing the token: run `claude setup-token` again, then feed `CLAUDE_CODE_OAUTH_TOKEN=...` and
`HIKU_CLAUDE_TOKEN_MINTED_ON=YYYY-MM-DD` to `fly secrets import -a project-hello-hiku-brain` on
standard input, as in step 4.

## Pictures (pasted pictures, M047)

`POST /v1/turn` takes an optional `images` list: up to 4 of `{"media_type": "image/png" | "image/jpeg" | "image/webp",
"data": "<base64>"}`, each at most 3.5 MiB decoded and 12 MiB together; the type must match the picture's first bytes
(the API has already checked the whole file; this is the second lock). A request with pictures may be larger than the
usual 8 MiB cap (the body is read up to 25 MiB only when the request carries the header `x-hiku-images: 1`, which the API sets when pictures are present; every other request is held to 8 MiB before parsing).

A run with pictures adds `--input-format stream-json` to the argv (nothing else changes) and its stdin is ONE line: a
`user` message whose content is the image blocks in the order given, then the text. A run without pictures is exactly
what it was: the same argv and the prompt text on stdin. A resume after a stall that followed a tool call carries no
picture (the session already holds it). Nothing writes a picture to disk or to a log; the `@` stand-in still applies to
the text. `GET /v1/health` answers `capabilities: { turn_images: true }`: the API reads it before it sends a picture,
so a new API in front of an older brain sends none. Old requests and old API builds work unchanged on a new brain.

`node src/selfcheck.mjs argv` also runs the continuous run's own argv against the real CLI, three ways (text, pictures
for a new session, pictures with `--resume`), plus a control that a garbage stdin line is refused.

## Tests

```
cd app/hiku-brain && node --test test
```
No dependencies and no model call: a fake `claude` (`test/fake-claude.mjs`, started with `node`)
replays stream-json fixtures derived from real CLI runs (`test/fixtures/`, every account or
personal value replaced by a placeholder). CI (`quality-hiku-brain`) also builds the image, checks
the pinned CLI, proves the real CLI parses the brain's argv with no network, and smoke-runs the
image with the fake `claude` on `PATH`.
