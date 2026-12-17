// Calibration slice 2: POST /v1/turn's run manager with a fake CLI that speaks MCP to the real forwarder.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createRunner } from '../src/runner.mjs';
import { buildTurnArgv, checkTurnBody, createTurnManager, turnIsolationProblem } from '../src/turn.mjs';
import { PINNED, TEST_DIR, scratch, testConfig } from './helpers.mjs';

const FAKE_TURN = path.join(TEST_DIR, 'fake-claude-turn.mjs');
const TOOLS = [{ name: 'agents__list', description: 'Lists agents.', input_schema: { type: 'object' } }, { name: 'ask_user', description: 'Choices.', input_schema: { type: 'object' } }];
const body = (over = {}) => ({ request_id: 'req-turn-0001', system_prompt: 'You are Hiku.', prompt: 'how many agents?', tools: TOOLS, session: null, max_usd: 2, timeout_ms: 60000, ...over });

function setup(scenario, env = {}) {
  const s = scratch();
  const config = testConfig(s.paths, { HIKU_BRAIN_TURN_ENABLED: 'true', ...env });
  const record = s.file('argv.jsonl');
  const runner = createRunner({ config, command: process.execPath, prefixArgs: [FAKE_TURN, scenario, record], ladder: { interruptToTermMs: 200, termToKillMs: 200, killToHardStopMs: 200 } });
  const logs = [];
  const manager = createTurnManager({ config, runner, cliVersion: PINNED, log: (event, fields) => logs.push({ event, ...fields }) });
  return { s, config, manager, record, logs, argv: () => readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

async function play(t, input, { answer = 'one agent', endRun = false } = {}) {
  const events = [];
  let started = null;
  const emit = (e) => {
    events.push(e);
    if (e.type === 'started') started = e;
    if (e.type === 'tool_call') setTimeout(() => t.manager.deliver(started.run_id, started.run_token, { call_id: e.call_id, text: answer, end_run: endRun }), 10);
  };
  await t.manager.runTurn(checkTurnBody(input).value, emit, new AbortController().signal);
  return events;
}

test('the body check refuses what the route does not take', () => {
  assert.ok(checkTurnBody(body()).value);
  for (const bad of [{ extra: 1 }, { tools: [] }, { tools: [{ name: 'agents.list', description: '', input_schema: {} }] }, { max_usd: 0 }, { max_usd: 9 }, { session: { id: 'x', data: '' } }, { prompt: '' }]) {
    assert.ok(checkTurnBody(body(bad)).error, JSON.stringify(bad));
  }
});

test('the argv: MCP only, high max-turns, the run budget, autocompact, a new session or a resume', () => {
  const config = testConfig(scratch().paths, { HIKU_BRAIN_TURN_ENABLED: 'true' });
  const argv = buildTurnArgv(config, { systemPromptPath: 'S', mcpConfigPath: 'M', maxUsd: 2, sessionId: 'id1', resume: false });
  const at = (f) => argv[argv.indexOf(f) + 1];
  assert.equal(at('--allowedTools'), 'mcp__hiku');
  assert.equal(at('--tools'), '');
  assert.equal(at('--max-turns'), '100');
  assert.equal(at('--max-budget-usd'), '2.00', 'decision: the flag counts only this run, so max_usd itself');
  assert.equal(at('--autocompact'), '200000');
  assert.equal(at('--setting-sources'), '');
  assert.equal(at('--session-id'), 'id1');
  assert.ok(!argv.includes('--disallowedTools') && !argv.includes('--no-session-persistence'));
  assert.equal(buildTurnArgv(config, { systemPromptPath: 'S', mcpConfigPath: 'M', maxUsd: 1, sessionId: 'id1', resume: true }).includes('--resume'), true);
});

test('isolation v2: exactly the catalogue, one MCP server, built-in plugins only', () => {
  const init = { tools: ['mcp__hiku__agents__list', 'mcp__hiku__ask_user'], mcp_servers: [{ name: 'hiku', status: 'connected' }], plugins: [] };
  assert.equal(turnIsolationProblem(init, ['agents__list', 'ask_user']), null);
  assert.equal(turnIsolationProblem({ ...init, tools: [...init.tools, 'Bash'] }, ['agents__list', 'ask_user']), 'init_tools_differ');
  assert.equal(turnIsolationProblem({ ...init, mcp_servers: [{ name: 'hiku' }, { name: 'other' }] }, ['agents__list', 'ask_user']), 'init_mcp_servers_differ');
  assert.equal(turnIsolationProblem({ ...init, plugins: [{ source: 'evil@market' }] }, ['agents__list', 'ask_user']), 'init_plugins_foreign');
});

test('a run: started, status, one tool call answered by the API, done with the cumulative cost and the session', async () => {
  const t = setup('answer');
  try {
    const events = await play(t, body());
    const types = events.map((e) => e.type).filter((x) => x !== 'heartbeat');
    assert.deepEqual(types.slice(0, 1), ['started']);
    assert.ok(types.includes('tool_call') && types.includes('status') && types.includes('rate_limit'));
    const call = events.find((e) => e.type === 'tool_call');
    assert.deepEqual({ name: call.name, args: call.args, n: call.n }, { name: 'agents__list', args: { a: 1 }, n: 0 });
    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.text, 'Answer after one agent.');
    assert.equal(done.cost_cumulative, 0.25);
    assert.equal(done.rate_limit.utilization, 0.37, 'the windows reading reaches the API');
    const stored = gunzipSync(Buffer.from(done.session.data, 'base64')).toString('utf8');
    assert.match(stored, /one agent/);
    assert.equal(done.session.cli_version, PINNED);
    // The next question resumes that session.
    const again = await play(t, body({ session: { id: done.session.id, data: done.session.data } }));
    assert.equal(again.at(-1).type, 'done');
    assert.ok(t.argv().at(-1).includes('--resume'));
  } finally {
    t.s.cleanup();
  }
});

test('a breach in init stops the run as isolation_breach; a tool that is not Hiku\'s too', async () => {
  for (const scenario of ['breach', 'other-tool']) {
    const t = setup(scenario);
    try {
      const events = await play(t, body());
      const end = events.at(-1);
      assert.equal(end.type, 'error', scenario);
      assert.equal(end.code, 'isolation_breach', scenario);
    } finally {
      t.s.cleanup();
    }
  }
});

test('decision 9: a run silent before any output is stopped and started once more, and the retry is logged', async () => {
  const t = setup('stall-once', { HIKU_TURN_STALL_MS: '5000' });
  try {
    const events = await play(t, body());
    assert.ok(events.some((e) => e.type === 'retry' && e.reason === 'stall_before_output'));
    assert.equal(events.at(-1).type, 'done');
    assert.equal(t.argv().length, 2);
    assert.ok(t.logs.some((l) => l.event === 'turn_retry'));
  } finally {
    t.s.cleanup();
  }
});

test('tool results reach only the run that asked, with its token; cancel stops it', async () => {
  const t = setup('answer');
  try {
    assert.equal(t.manager.deliver('nosuchrun0', 'x', { call_id: 'c', text: 't' }), 409, 'another machine: not_here');
    const events = [];
    let started;
    const done = t.manager.runTurn(checkTurnBody(body()).value, (e) => {
      events.push(e);
      if (e.type === 'started') started = e;
      if (e.type === 'tool_call') {
        assert.equal(t.manager.deliver(started.run_id, 'wrong-token', { call_id: e.call_id, text: 'x' }), 401);
        assert.equal(t.manager.cancel(started.run_id, started.run_token), 200);
      }
    }, new AbortController().signal);
    await done;
    assert.equal(events.at(-1).type, 'error');
  } finally {
    t.s.cleanup();
  }
});
