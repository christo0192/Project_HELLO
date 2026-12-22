# Brain test fixtures

stream-json as the Claude Code CLI 2.1.346 writes it (`claude -p ... --output-format stream-json
--verbose`), replayed by `../fake-claude.mjs`.

Derived from real runs of the M047 S0 spike, with every session id, uuid, hook id, request id,
message id, signature, path, timestamp, credential expiry and allowance reading replaced by a
placeholder, and the model's words replaced by a short made-up reply:

The model id in every fixture was later renamed by hand to the brain's current default (`claude-opus-5-6`);
the real runs behind them were made with the default of their time.

| File | Real run | Shows |
|---|---|---|
| `success.jsonl` | a realistic step | init, thinking progress, assistant thinking and text, `rate_limit_event`, result |
| `wrong-model.jsonl` | `--model` the account cannot use | init echoes the model; assistant `error: model_not_found`, status 404; result `is_error: true` with `subtype: "success"`, empty `modelUsage` |
| `bad-login.jsonl` | an invalid `CLAUDE_CODE_OAUTH_TOKEN` | two `api_retry` events (`authentication_failed`, 401), assistant error, error result |
| `hook-events.jsonl` | `--setting-sources project` with a project hook | `hook_started` / `hook_response` before init |
| `structured-output-tool.jsonl` | `--json-schema` | the whole stream: init lists the `StructuredOutput` tool, assistant `tool_use`, `system/permission_denied`, a `user` `tool_result`, result `error_max_turns` |

Derived from `success.jsonl` to match what the real CLI wrote three times out of three for a request the model platform refused (R49): `refusal.jsonl`: init, `rate_limit_event`, an assistant message from model `<synthetic>` with `stop_reason: "refusal"`, placeholder `stop_details` (category, explanation with a link) and zero usage, then a result with `stop_reason: "refusal"`, `is_error: true`, `subtype: "success"`, real usage and `total_cost_usd`, and no reply text.

Hand-written (lines with a `__fake` key are directives to the fake, not output):
`exit-no-result.jsonl` (init, stderr, exit 1, no result) and `malformed.jsonl` (a cut-off line).
Tests build further variants from these by changing single fields.
