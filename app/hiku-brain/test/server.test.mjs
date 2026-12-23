// The HTTP surface: bearer check, kill switch, body cap and schema, health, busy, cancellation,
// and that nothing sensitive ever reaches the logs.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { bearerMatches, checkStepBody, createBrainServer, jsonLogger } from '../src/server.mjs';
import { fakeRunner, fixture, PINNED, scratch, testConfig, TEST_SECRET, TEST_TOKEN, variant } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());

const AUTH = { authorization: `Bearer ${TEST_SECRET}` };
const PROMPT_MARKER = 'system-prompt-marker-qwertyuiop';
const TRANSCRIPT_MARKER = 'transcript-marker-asdfghjkl';
const STEP_BODY = { system_prompt: `You are Hiku. ${PROMPT_MARKER}`, transcript: `<user seq=1>${TRANSCRIPT_MARKER}</user>`, request_id: 'req_abc-1' };

/** Start a brain on an ephemeral port. Returns helpers and the captured log lines. */
async function startBrain({ scenario = fixture('success.jsonl'), envOverrides = {}, overrides = {}, cli, now, runnerOptions } = {}) {
  const config = testConfig(area.paths, envOverrides, overrides);
  const runner = fakeRunner(config, scenario, runnerOptions);
  const logs = [];
  const server = createBrainServer({
    config,
    runner,
    cli: cli ?? { pinned: PINNED, found: PINNED },
    log: jsonLogger((line) => logs.push(line)),
    ...(now ? { now } : {}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const request = (method, path, { headers = {}, body, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: {
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
  return { config, runner, server, logs, port, request, stop: () => server.shutdown() };
}

test('bearer check: only "Bearer <secret>" matches, compared on digests', () => {
  assert.equal(bearerMatches(`Bearer ${TEST_SECRET}`, TEST_SECRET), true);
  for (const bad of [undefined, '', TEST_SECRET, `bearer ${TEST_SECRET}`, `Bearer  ${TEST_SECRET}`,
    `Bearer ${TEST_SECRET}x`, `Bearer ${TEST_SECRET.slice(1)}`, 'Bearer ', `Basic ${TEST_SECRET}`]) {
    assert.equal(bearerMatches(bad, TEST_SECRET), false, JSON.stringify(bad));
  }
  assert.equal(bearerMatches('Bearer anything', ''), false, 'no configured secret never matches');
});

test('both routes refuse a missing or wrong bearer with 401 and run nothing', async () => {
  const brain = await startBrain();
  try {
    for (const [method, path, body] of [['GET', '/v1/health'], ['POST', '/v1/step', STEP_BODY]]) {
      const none = await brain.request(method, path, { body });
      assert.equal(none.status, 401);
      assert.deepEqual(none.json, { ok: false, code: 'unauthorized' });
      const wrong = await brain.request(method, path, { body, headers: { authorization: 'Bearer wrong-secret-value-zzzzzzzzzzzzzzzzzzzz' } });
      assert.equal(wrong.status, 401);
    }
    assert.equal(brain.server.brainState.steps, 0);
  } finally { await brain.stop(); }
});

test('unknown routes are 404', async () => {
  const brain = await startBrain();
  try {
    assert.equal((await brain.request('GET', '/', { headers: AUTH })).status, 404);
    assert.equal((await brain.request('GET', '/v1/step', { headers: AUTH })).status, 404);
    assert.equal((await brain.request('POST', '/v1/health', { headers: AUTH })).status, 404);
  } finally { await brain.stop(); }
});

test('kill switch: while HIKU_BRAIN_ENABLED is not true a step is 503 and health still answers', async () => {
  const brain = await startBrain({ envOverrides: { HIKU_BRAIN_ENABLED: 'false', CLAUDE_CODE_OAUTH_TOKEN: undefined } });
  try {
    const step = await brain.request('POST', '/v1/step', { headers: AUTH, body: STEP_BODY });
    assert.equal(step.status, 503);
    assert.equal(step.json.code, 'disabled');
    const health = await brain.request('GET', '/v1/health', { headers: AUTH });
    assert.equal(health.status, 200);
    assert.equal(health.json.enabled, false);
    assert.equal(health.json.token_present, false);
  } finally { await brain.stop(); }
});

test('a step: 200 with the runner result; health then shows login ok, the allowance and the credential expiry', async () => {
  const brain = await startBrain();
  try {
    const step = await brain.request('POST', '/v1/step', { headers: AUTH, body: STEP_BODY });
    assert.equal(step.status, 200);
    assert.equal(step.json.ok, true);
    assert.match(step.json.text, /hiku-actions/);
    assert.equal(step.headers['cache-control'], 'no-store');
    const health = (await brain.request('GET', '/v1/health', { headers: AUTH })).json;
    assert.equal(health.login_state, 'ok');
    assert.equal(health.credential_expires_at, '2027-01-01T00:00:00.000Z', 'R21');
    assert.equal(health.rate_limit.utilization, 0.42, 'R18: the latest allowance reading');
    assert.equal(health.rate_limit.is_using_overage, false, 'F3: overage use passed through');
    assert.equal(health.rate_limit.overage_status, 'rejected', 'F3: overage status passed through');
    assert.equal(health.steps_since_start, 1);
  } finally { await brain.stop(); }
});

test('health: version, pinned CLI match, model, effort, token age and renew warning, concurrency', async () => {
  const minted = '2026-01-01';
  const day340 = Date.parse('2026-01-01T00:00:00Z') + 340 * 86400000;
  const brain = await startBrain({ envOverrides: { HIKU_CLAUDE_TOKEN_MINTED_ON: minted, HIKU_BRAIN_BUILD: 'abc123' }, now: () => day340 });
  try {
    const { status, json } = await brain.request('GET', '/v1/health', { headers: AUTH });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.service, 'hiku-brain');
    assert.equal(json.build, 'abc123');
    assert.match(json.version, /^1\.0\.0\+abc123$/);
    assert.deepEqual(json.cli, { pinned: PINNED, found: PINNED, match: true });
    assert.equal(json.enabled, true);
    assert.equal(json.model, 'claude-opus-5-5');
    assert.equal(json.effort_requested, 'medium');
    assert.equal(json.login_state, 'unknown', 'nothing ran yet');
    assert.equal(json.token_present, true);
    assert.equal(json.token_minted_on, minted);
    assert.equal(json.token_age_days, 340);
    assert.equal(json.renew_within_days, 25);
    assert.equal(json.credential_expires_at, null);
    assert.deepEqual(json.concurrency, { limit: 3, in_use: 0, waiting: 0 }); // decision 3 (slice 2)
    assert.equal(json.turn_enabled, false, 'slice 2: the turn route is off by default');
    const text = JSON.stringify(json);
    assert.ok(!text.includes(TEST_SECRET) && !text.includes(TEST_TOKEN), 'health never shows the secret or token');
  } finally { await brain.stop(); }
});

test('health reports a CLI version mismatch as not ok', async () => {
  const brain = await startBrain({ cli: { pinned: PINNED, found: '0.0.1' } });
  try {
    const { json } = await brain.request('GET', '/v1/health', { headers: AUTH });
    assert.equal(json.ok, false);
    assert.equal(json.cli.match, false);
  } finally { await brain.stop(); }
});

test('login state follows the failures: an invalid login shows expired in health', async () => {
  const brain = await startBrain({ scenario: fixture('bad-login.jsonl') });
  try {
    const step = await brain.request('POST', '/v1/step', { headers: AUTH, body: STEP_BODY });
    assert.equal(step.status, 200);
    assert.deepEqual(step.json, { ok: false, code: 'login_expired', detail: 'assistant_error:authentication_failed' });
    const health = (await brain.request('GET', '/v1/health', { headers: AUTH })).json;
    assert.equal(health.login_state, 'expired');
    assert.ok(health.login_state_at);
  } finally { await brain.stop(); }
});

test('body cap: an oversized body is 413, by declared length and by streamed size', async () => {
  const brain = await startBrain({ overrides: { maxBodyBytes: 4096 } });
  try {
    const big = JSON.stringify({ ...STEP_BODY, transcript: 'x'.repeat(5000) });
    const declared = await brain.request('POST', '/v1/step', { headers: AUTH, raw: big });
    assert.equal(declared.status, 413);
    assert.equal(declared.json.detail, 'body_too_large');
    const streamed = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: brain.port, method: 'POST', path: '/v1/step',
        headers: { ...AUTH, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', (err) => (err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve('reset') : reject(err)));
      for (let i = 0; i < 10; i += 1) req.write('x'.repeat(1000));
      req.end();
    });
    assert.ok(streamed === 413 || streamed === 'reset', `streamed: ${streamed}`);
    assert.equal(brain.server.brainState.steps, 0);
  } finally { await brain.stop(); }
});

test('schema: content type, JSON, required strings, unknown fields and request ids are checked by hand', async () => {
  const brain = await startBrain();
  try {
    const wrongType = await brain.request('POST', '/v1/step', { headers: { ...AUTH, 'content-type': 'text/plain' }, raw: JSON.stringify(STEP_BODY) });
    assert.equal(wrongType.status, 415);
    const notJson = await brain.request('POST', '/v1/step', { headers: AUTH, raw: '{"system_prompt": ' });
    assert.equal(notJson.status, 400);
    assert.equal(notJson.json.detail, 'body_not_json');
    const cases = [
      [[], 'body_not_object'],
      [{ ...STEP_BODY, model: 'claude-sonnet-5' }, 'unknown_field'],
      [{ transcript: 'x' }, 'system_prompt_required'],
      [{ system_prompt: '   ', transcript: 'x' }, 'system_prompt_required'],
      [{ system_prompt: 'x' }, 'transcript_required'],
      [{ system_prompt: 'x', transcript: 42 }, 'transcript_required'],
      [{ system_prompt: 'x', transcript: 'a\u0000b' }, 'nul_character'],
      [{ ...STEP_BODY, request_id: 'has space' }, 'request_id_invalid'],
      [{ ...STEP_BODY, request_id: 'x'.repeat(65) }, 'request_id_invalid'],
    ];
    for (const [body, detail] of cases) {
      const res = await brain.request('POST', '/v1/step', { headers: AUTH, body });
      assert.equal(res.status, 400, detail);
      assert.equal(res.json.detail, detail);
    }
    assert.equal(brain.server.brainState.steps, 0);
  } finally { await brain.stop(); }
  assert.deepEqual(checkStepBody({ system_prompt: 'p', transcript: 't' }).value, { systemPrompt: 'p', transcript: 't', requestId: null });
});

test('busy: every slot taken past the wait answers 503 with Retry-After', async () => {
  const slow = variant(area.root, 'success.jsonl', (ev) => [{ __fake: { sleep_ms: 800 } }, ...ev]);
  const brain = await startBrain({ scenario: slow, overrides: { concurrency: 1, queueWaitMs: 100 } });
  try {
    const first = brain.request('POST', '/v1/step', { headers: AUTH, body: STEP_BODY });
    await new Promise((r) => setTimeout(r, 100));
    const second = await brain.request('POST', '/v1/step', { headers: AUTH, body: STEP_BODY });
    assert.equal(second.status, 503);
    assert.equal(second.json.code, 'busy');
    assert.equal(second.headers['retry-after'], '3');
    assert.equal((await first).json.ok, true);
  } finally { await brain.stop(); }
});

test('a caller that goes away cancels its step: the CLI is stopped and the slot freed', async () => {
  const sent = [];
  const brain = await startBrain({
    scenario: 'hang',
    overrides: { stepTimeoutMs: 60000 },
    runnerOptions: {
      killImpl: (child, signal) => { sent.push(signal); if (signal === 'SIGKILL') child.kill('SIGKILL'); },
      ladder: { interruptToTermMs: 100, termToKillMs: 100 },
    },
  });
  try {
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: brain.port, method: 'POST', path: '/v1/step',
        headers: { ...AUTH, 'content-type': 'application/json' } });
      req.on('error', () => resolve());
      req.end(JSON.stringify(STEP_BODY));
      setTimeout(() => { req.destroy(); resolve(); }, 300);
    });
    for (let i = 0; i < 50 && !brain.logs.some((l) => l.includes('"step_end"')); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const end = brain.logs.map((l) => JSON.parse(l)).find((l) => l.event === 'step_end');
    assert.equal(end.code, 'cancelled');
    assert.deepEqual(sent, ['SIGINT', 'SIGTERM', 'SIGKILL']);
    assert.equal(brain.runner.semaphore.inUse, 0);
  } finally { await brain.stop(); }
});

test('logs never contain the prompt, the transcript, model text, CLI stderr, the token or the secret', async () => {
  const runs = [
    [fixture('success.jsonl')],
    [fixture('bad-login.jsonl')],
    [fixture('exit-no-result.jsonl')],
    [fixture('structured-output-tool.jsonl')],
  ];
  const allLogs = [];
  for (const [scenario] of runs) {
    const brain = await startBrain({ scenario });
    try {
      await brain.request('POST', '/v1/step', { headers: AUTH, body: STEP_BODY });
      await brain.request('GET', '/v1/health', { headers: AUTH });
      // A failed bearer whose value is a marker must not be logged either.
      await brain.request('POST', '/v1/step', { headers: { authorization: `Bearer ${PROMPT_MARKER}-as-secret` }, body: STEP_BODY });
      await brain.request('POST', '/v1/step', { headers: AUTH, body: { ...STEP_BODY, extra: TRANSCRIPT_MARKER } });
    } finally { await brain.stop(); }
    allLogs.push(...brain.logs);
  }
  const text = allLogs.join('\n');
  assert.ok(allLogs.length >= 12, `logs were written (${allLogs.length})`);
  for (const forbidden of [PROMPT_MARKER, TRANSCRIPT_MARKER, TEST_SECRET, TEST_TOKEN, 'Here is the draft',
    'hiku-actions', 'fatal: the CLI stopped', 'Invalid bearer token']) {
    assert.ok(!text.includes(forbidden), `logs contain ${forbidden}`);
  }
  for (const line of allLogs) {
    const entry = JSON.parse(line);
    assert.ok(typeof entry.event === 'string' && typeof entry.t === 'string');
  }
  assert.ok(text.includes('"request_id":"req_abc-1"'), 'the request id is logged for correlation');
});

test('the logger writes only its fixed field names', () => {
  const lines = [];
  jsonLogger((l) => lines.push(l))('step_end', { request_id: 'r', text: 'model words', transcript: 'x', secret: 'y', code: 'bad_output' });
  assert.deepEqual(Object.keys(JSON.parse(lines[0])).sort(), ['code', 'event', 'request_id', 't']);
});

test('pictures: health advertises turn_images; the large body is read only for a request that says it carries pictures', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60_000, 1)]).toString('base64');
  const base = { request_id: 'req-turn-0001', system_prompt: 'S', prompt: 'p', tools: [], session: null, max_usd: 1, timeout_ms: 60000 };
  const PICS = { 'x-hiku-images': '1' };
  const brain = await startBrain({ envOverrides: { HIKU_BRAIN_TURN_ENABLED: 'true' }, overrides: { turn: { enabled: true, maxMs: 600000, stallMs: 45000, configDir: 'per_run', maxBodyBytes: 4096, machineId: 'local' } } });
  try {
    const health = (await brain.request('GET', '/v1/health', { headers: AUTH })).json;
    assert.deepEqual(health.capabilities, { turn_images: true });
    // No header: the text-only cap holds, whatever the body carries; refused by its declared length before parsing.
    const text = await brain.request('POST', '/v1/turn', { headers: AUTH, body: { ...base, prompt: 'x'.repeat(5000) } });
    assert.equal(text.status, 413);
    assert.equal(text.json.detail, 'body_too_large');
    const sneaky = await brain.request('POST', '/v1/turn', { headers: AUTH, body: { ...base, prompt: 'x'.repeat(5000), images: [{ media_type: 'image/png', data: png }] } });
    assert.equal(sneaky.status, 413, 'pictures without the header are held to the small cap too');
    // With the header: a larger body is read and reaches the body check (here refused for its empty tool list).
    const pictured = await brain.request('POST', '/v1/turn', { headers: { ...AUTH, ...PICS }, body: { ...base, prompt: 'x'.repeat(5000), images: [{ media_type: 'image/png', data: png }] } });
    assert.equal(pictured.status, 400);
    assert.equal(pictured.json.detail, 'tools_invalid');
    // The header with no picture in the body: still held to the small cap after parsing.
    const liar = await brain.request('POST', '/v1/turn', { headers: { ...AUTH, ...PICS }, body: { ...base, prompt: 'x'.repeat(5000) } });
    assert.equal(liar.status, 413);
    // A bad picture is refused by name.
    const tools = [{ name: 'agents__list', description: 'Lists agents.', input_schema: { type: 'object' } }];
    const bad = await brain.request('POST', '/v1/turn', { headers: { ...AUTH, ...PICS }, body: { ...base, tools, images: [{ media_type: 'image/gif', data: png }] } });
    assert.equal(bad.json.detail, 'images_invalid');
    assert.ok(!brain.logs.join('').includes(png.slice(0, 40)), 'the picture never reaches a log line');
  } finally { await brain.stop(); }
});
