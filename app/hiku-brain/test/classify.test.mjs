// Step outcomes through the real runner and the fake CLI (R12 to R15, R18, R21; design 3.2, 3.3).
// Fixtures are sanitized copies of the S0 real runs (test/fixtures/README.md); variants mutate them.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fakeRunner, fixture, initOf, resultOf, scratch, testConfig, variant } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());
const config = testConfig(area.paths);
const STEP = { systemPrompt: 'You are Hiku.', transcript: '<transcript><user seq=1>hi</user></transcript>' };
const run = (scenario) => fakeRunner(config, scenario).step(STEP);
const vary = (name, fn) => variant(area.root, name, fn);

test('success: text, reported model, usage, cost, rate limit, safety stops, credential expiry, effort', async () => {
  const result = await run(fixture('success.jsonl'));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.text, /^Here is the draft/);
  assert.match(result.text, /```hiku-actions\n/);
  assert.equal(result.model_reported, 'claude-opus-5-6');
  assert.deepEqual(result.usage, {
    input_tokens: 2, output_tokens: 1294, cache_read_input_tokens: 2274, cache_creation_input_tokens: 994, thinking_tokens: 450,
  });
  assert.equal(result.cost_usd, 0.0342948);
  assert.equal(typeof result.duration_ms, 'number');
  assert.deepEqual(result.rate_limit, {
    utilization: 0.42, type: 'seven_day', resets_at: new Date(1900000000 * 1000).toISOString(), status: 'allowed',
    is_using_overage: false, overage_status: 'rejected', // F3: passed through as the CLI reports them
  });
  assert.equal(result.safety_stops, 0);
  assert.equal(result.credential_expires_at, '2027-01-01T00:00:00.000Z');
  assert.equal(result.effort_requested, 'medium', 'R16: effort is the requested one');
  assert.deepEqual(Object.keys(result).sort(), ['cost_usd', 'credential_expires_at', 'duration_ms', 'effort_requested',
    'model_reported', 'ok', 'rate_limit', 'safety_stops', 'text', 'usage']);
});

test('success without a rate limit event or credential expiry reports null for both', async () => {
  const result = await run(vary('success.jsonl', (ev) => ev
    .filter((e) => e.type !== 'rate_limit_event')
    .map((e) => { if (e.type === 'result') delete e.credential_expires_at; return e; })));
  assert.equal(result.ok, true);
  assert.equal(result.rate_limit, null);
  assert.equal(result.credential_expires_at, null);
});

test('wrong model (R14): assistant model_not_found / 404 is model_unavailable even though init echoes the model', async () => {
  const result = await run(fixture('wrong-model.jsonl'));
  assert.deepEqual(result, { ok: false, code: 'model_unavailable', detail: 'assistant_error:model_not_found' });
});

test('wrong model by status only: a 404 on the result is model_unavailable', async () => {
  const result = await run(vary('wrong-model.jsonl', (ev) => ev.filter((e) => e.type !== 'assistant')));
  assert.deepEqual(result, { ok: false, code: 'model_unavailable', detail: 'status:404' });
});

test('invalid login (R15): authentication_failed / 401 is login_expired', async () => {
  const result = await run(fixture('bad-login.jsonl'));
  assert.deepEqual(result, { ok: false, code: 'login_expired', detail: 'assistant_error:authentication_failed' });
});

test('R13: an error result with subtype "success" is an error, a clean one is classified by is_error alone', async () => {
  // Both S0 error runs had subtype "success"; the fixtures keep that.
  assert.equal(resultOf((await import('./helpers.mjs')).readEvents('bad-login.jsonl')).subtype, 'success');
  const odd = await run(vary('success.jsonl', (ev) => { resultOf(ev).subtype = 'error_during_execution'; }));
  assert.equal(odd.ok, true, 'is_error false wins over an alarming subtype');
  const silent = await run(vary('success.jsonl', (ev) => { delete resultOf(ev).is_error; }));
  assert.equal(silent.ok, false, 'a result without is_error is not a success');
});

test('usage limit, billing, account hold and overload map to their codes', async () => {
  const withAssistantError = (error, status) => vary('bad-login.jsonl', (ev) => ev
    .filter((e) => e.subtype !== 'api_retry')
    .map((e) => {
      if (e.type === 'assistant') { e.error = error; e.api_error_status = status; }
      if (e.type === 'result') e.api_error_status = status;
      return e;
    }));
  const cases = [['rate_limit', 429, 'usage_limit'], ['billing_error', 402, 'usage_limit'],
    ['account_on_hold', 403, 'usage_limit'], ['overloaded', 529, 'overloaded']];
  for (const [error, status, code] of cases) {
    const result = await run(withAssistantError(error, status));
    assert.equal(result.code, code, error);
    assert.equal(result.detail, `assistant_error:${error}`);
  }
});

test('a transient api_retry error before a successful answer does not fail the step', async () => {
  const result = await run(vary('success.jsonl', (ev) => {
    ev.splice(1, 0, { type: 'system', subtype: 'api_retry', attempt: 1, error_status: 529, error: 'overloaded' });
  }));
  assert.equal(result.ok, true);
});

test('an api_retry error is used when the final error names nothing else', async () => {
  const result = await run(vary('bad-login.jsonl', (ev) => ev
    .filter((e) => e.type !== 'assistant')
    .map((e) => { if (e.type === 'result') e.api_error_status = null; return e; })));
  assert.deepEqual(result, { ok: false, code: 'login_expired', detail: 'api_retry:authentication_failed' });
});

test('budget stop: error_max_budget_usd is step_budget', async () => {
  const result = await run(vary('success.jsonl', (ev) => {
    Object.assign(resultOf(ev), { is_error: true, subtype: 'error_max_budget_usd' });
  }));
  assert.deepEqual(result, { ok: false, code: 'step_budget', detail: 'error_max_budget_usd' });
});

test('an unknown CLI error is bad_output naming the subtype', async () => {
  const result = await run(vary('success.jsonl', (ev) => {
    Object.assign(resultOf(ev), { is_error: true, subtype: 'error_max_turns' });
  }));
  assert.deepEqual(result, { ok: false, code: 'bad_output', detail: 'cli_error:error_max_turns' });
});

test('model mismatch: usage on another model, no usage at all, or an init for another model', async () => {
  const other = await run(vary('success.jsonl', (ev) => {
    const r = resultOf(ev);
    r.modelUsage = { 'claude-sonnet-5': r.modelUsage['claude-opus-5-6'] };
  }));
  assert.deepEqual(other, { ok: false, code: 'model_mismatch', detail: 'usage_models:claude-sonnet-5' });
  const two = await run(vary('success.jsonl', (ev) => {
    const r = resultOf(ev);
    r.modelUsage['claude-haiku-5'] = r.modelUsage['claude-opus-5-6'];
  }));
  assert.deepEqual(two, { ok: false, code: 'model_mismatch', detail: 'usage_models:claude-opus-5-6,claude-haiku-5' });
  const none = await run(vary('success.jsonl', (ev) => { resultOf(ev).modelUsage = {}; }));
  assert.deepEqual(none, { ok: false, code: 'model_mismatch', detail: 'usage_models:none' });
  const init = await run(vary('success.jsonl', (ev) => { initOf(ev).model = 'claude-sonnet-5'; }));
  assert.deepEqual(init, { ok: false, code: 'model_mismatch', detail: 'init_model:claude-sonnet-5' });
});

test('isolation breach (R12): a tool in init (the real --json-schema run listed StructuredOutput)', async () => {
  const result = await run(fixture('structured-output-tool.jsonl'));
  assert.deepEqual(result, { ok: false, code: 'isolation_breach', detail: 'init_tools:StructuredOutput' });
  const bash = await run(vary('success.jsonl', (ev) => { initOf(ev).tools = ['Bash', 'Read']; }));
  assert.deepEqual(bash, { ok: false, code: 'isolation_breach', detail: 'init_tools:Bash,Read' });
});

test('isolation breach (R12): an MCP server in init', async () => {
  const result = await run(vary('success.jsonl', (ev) => {
    initOf(ev).mcp_servers = [{ name: 'files', status: 'connected' }];
  }));
  assert.deepEqual(result, { ok: false, code: 'isolation_breach', detail: 'init_mcp_servers:files' });
});

test('isolation breach (R12): a plugin outside the four built-in names; the four pass', async () => {
  const builtins = (await import('./helpers.mjs')).readEvents('success.jsonl')[0].plugins.map((p) => p.source);
  assert.deepEqual(builtins, ['cc-plugin-agents-md@builtin', 'cc-plugin-privacy@builtin',
    'cc-plugin-plugin-authoring@builtin', 'cc-plugin-verbs@builtin']);
  const result = await run(vary('success.jsonl', (ev) => {
    initOf(ev).plugins.push({ name: 'helper', path: '/home/x/.claude/plugins/helper', source: 'helper@some-marketplace' });
  }));
  assert.deepEqual(result, { ok: false, code: 'isolation_breach', detail: 'init_plugins:helper@some-marketplace' });
  const unsourced = await run(vary('success.jsonl', (ev) => { initOf(ev).plugins.push({ name: 'nosource' }); }));
  assert.deepEqual(unsourced, { ok: false, code: 'isolation_breach', detail: 'init_plugins:?' });
  // F8a: exactly the four R12 names, not any @builtin source.
  const otherBuiltin = await run(vary('success.jsonl', (ev) => {
    initOf(ev).plugins.push({ name: 'cc-plugin-new', path: 'builtin', source: 'cc-plugin-new@builtin' });
  }));
  assert.deepEqual(otherBuiltin, { ok: false, code: 'isolation_breach', detail: 'init_plugins:cc-plugin-new@builtin' });
  const fewer = await run(vary('success.jsonl', (ev) => { initOf(ev).plugins = initOf(ev).plugins.slice(0, 2); }));
  assert.equal(fewer.ok, true, 'a subset of the four is within the allowlist');
});

test('isolation breach (R12): hook events (the real `--setting-sources project` run with a project hook)', async () => {
  const result = await run(fixture('hook-events.jsonl'));
  assert.deepEqual(result, { ok: false, code: 'isolation_breach', detail: 'hook_event' });
});

test('isolation breach is reported even when the step also failed with another error', async () => {
  const result = await run(vary('bad-login.jsonl', (ev) => { initOf(ev).tools = ['WebFetch']; }));
  assert.deepEqual(result, { ok: false, code: 'isolation_breach', detail: 'init_tools:WebFetch' });
});

test('an init whose tools or MCP list cannot be read is a breach, not a pass', async () => {
  const noTools = await run(vary('success.jsonl', (ev) => { delete initOf(ev).tools; }));
  assert.deepEqual(noTools, { ok: false, code: 'isolation_breach', detail: 'init_tools_unreadable' });
  const noMcp = await run(vary('success.jsonl', (ev) => { delete initOf(ev).mcp_servers; }));
  assert.deepEqual(noMcp, { ok: false, code: 'isolation_breach', detail: 'init_mcp_servers_unreadable' });
});

test('a non-zero exit with no result is bad_output; the CLI stderr text is never returned', async () => {
  const result = await run(fixture('exit-no-result.jsonl'));
  assert.deepEqual(result, { ok: false, code: 'bad_output', detail: 'no_result_exit:1' });
  assert.ok(!JSON.stringify(result).includes('fatal'));
});

test('malformed output (a line that is not JSON) is bad_output', async () => {
  const result = await run(fixture('malformed.jsonl'));
  assert.deepEqual(result, { ok: false, code: 'bad_output', detail: 'unparseable_line' });
});

test('stream integrity: no init, two results, no result, or no text are bad_output', async () => {
  const noInit = await run(vary('success.jsonl', (ev) => ev.filter((e) => e.subtype !== 'init')));
  assert.deepEqual(noInit, { ok: false, code: 'bad_output', detail: 'no_init' });
  const twoResults = await run(vary('success.jsonl', (ev) => [...ev, resultOf(ev)]));
  assert.deepEqual(twoResults, { ok: false, code: 'bad_output', detail: 'more_than_one_result' });
  const noResult = await run(vary('success.jsonl', (ev) => ev.filter((e) => e.type !== 'result')));
  assert.deepEqual(noResult, { ok: false, code: 'bad_output', detail: 'no_result' });
  const noText = await run(vary('success.jsonl', (ev) => { delete resultOf(ev).result; }));
  assert.deepEqual(noText, { ok: false, code: 'bad_output', detail: 'no_text' });
});

test('a CLI that cannot be started is spawn_failed', async () => {
  const { createRunner } = await import('../src/runner.mjs');
  const runner = createRunner({ config, command: 'hiku-no-such-claude-binary' });
  const result = await runner.step(STEP);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'spawn_failed');
  assert.equal(result.detail, 'ENOENT');
});

test('details never carry characters outside the safe set, even from hostile tool names', async () => {
  const result = await run(vary('success.jsonl', (ev) => { initOf(ev).tools = ['<script>alert(1)</script>']; }));
  assert.equal(result.code, 'isolation_breach');
  assert.match(result.detail, /^[A-Za-z0-9_.:,@=+\-/ ?]*$/);
});

// F2: any sign that a tool path existed is an isolation breach, even when init listed no tools.
test('tool path (F2): the real --json-schema stream with init cleaned still breaches on its tool_use', async () => {
  const cleaned = (fn) => vary('structured-output-tool.jsonl', (ev) => { initOf(ev).tools = []; return fn ? fn(ev) : ev; });
  assert.deepEqual(await run(cleaned()), { ok: false, code: 'isolation_breach', detail: 'tool_use:StructuredOutput' });
  const noToolUse = cleaned((ev) => ev.filter((e) => !(e.type === 'assistant' && e.message.content.some((c) => c.type === 'tool_use'))));
  assert.deepEqual(await run(noToolUse), { ok: false, code: 'isolation_breach', detail: 'permission_denied:StructuredOutput' });
  const onlyUser = cleaned((ev) => ev.filter((e) => e.subtype !== 'permission_denied'
    && !(e.type === 'assistant' && e.message.content.some((c) => c.type === 'tool_use'))));
  assert.deepEqual(await run(onlyUser), { ok: false, code: 'isolation_breach', detail: 'tool_result' });
});

test('tool path (F2): a tool_use or server_tool_use block in an otherwise successful step', async () => {
  for (const type of ['tool_use', 'server_tool_use']) {
    const result = await run(vary('success.jsonl', (ev) => {
      ev.find((e) => e.type === 'assistant').message.content.push({ type, id: 'x', name: 'web_search', input: {} });
    }));
    assert.deepEqual(result, { ok: false, code: 'isolation_breach', detail: `${type}:web_search` });
  }
});

// Calibration slice 2: the shape of 2.1.347 / 2.1.351 has no top-level utilization; the windows carry it.
test('the allowance reading is read from unifiedWindows when the top level has none; the fullest window wins', async () => {
  const { toRateLimit } = await import('../src/runner.mjs');
  assert.deepEqual(toRateLimit({ status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.61, resetsAt: 1900000000 } } }), {
    utilization: 0.61, type: 'seven_day', resets_at: new Date(1900000000 * 1000).toISOString(), status: 'allowed', is_using_overage: null, overage_status: null,
  });
  const both = toRateLimit({ unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: 1800000000 }, seven_day: { utilization: 0.4 } } });
  assert.equal(both.utilization, 0.9);
  assert.equal(both.type, 'five_hour');
  assert.equal(toRateLimit({ utilization: 0.3, unifiedWindows: { seven_day: { utilization: 0.9 } } }).utilization, 0.3, 'the old shape still wins when present');
  assert.equal(toRateLimit({ status: 'allowed' }).utilization, null, 'nothing to read: null, said as missing by the API');
});
