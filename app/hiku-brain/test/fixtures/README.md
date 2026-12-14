# Brain test fixtures

stream-json as the Claude Code CLI 2.1.346 writes it (`claude -p ... --output-format stream-json
--verbose`), replayed by `../fake-claude.mjs`.

Derived from real runs of the M047 S0 spike, with every session id, uuid, hook id, request id,
message id, signature, path, timestamp, credential expiry and allowance reading replaced by a
placeholder, and the model's words replaced by a short made-up reply:

| File | Real run | Shows |
|---|---|---|
| `success.jsonl` | a realistic step | init, thinking progress, assistant thinking and text, `rate_limit_event`, result |
| `wrong-model.jsonl` | `--model` the account cannot use | init echoes the model; assistant `error: model_not_found`, status 404; result `is_error: true` with `subtype: "success"`, empty `modelUsage` |
| `bad-login.jsonl` | an invalid `CLAUDE_CODE_OAUTH_TOKEN` | two `api_retry` events (`authentication_failed`, 401), assistant error, error result |
| `hook-events.jsonl` | `--setting-sources project` with a project hook | `hook_started` / `hook_response` before init |
| `structured-output-tool.jsonl` | `--json-schema` | the whole stream: init lists the `StructuredOutput` tool, assistant `tool_use`, `system/permission_denied`, a `user` `tool_result`, result `error_max_turns` |

Hand-written (lines with a `__fake` key are directives to the fake, not output):
`exit-no-result.jsonl` (init, stderr, exit 1, no result) and `malformed.jsonl` (a cut-off line).
Tests build further variants from these by changing single fields.
