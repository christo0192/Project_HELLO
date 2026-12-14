// R49: a step the model platform itself refuses (stop_reason "refusal") is its own outcome,
// `model_refused`, with the reported usage and cost, and nothing from stop_details (its category,
// explanation or any link) ever reaches the step result, the HTTP body or the logs.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { CODES, loginStateFor } from '../src/errors.mjs';
import { createBrainServer, jsonLogger } from '../src/server.mjs';
import { fakeRunner, fixture, PINNED, scratch, testConfig, TEST_SECRET, variant } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());
const config = testConfig(area.paths);
const STEP = { systemPrompt: 'You are Hiku.', transcript: '<transcript><user seq=1>hi</user></transcript>' };
const run = (scenario) => fakeRunner(config, scenario).step(STEP);
const vary = (name, fn) => variant(area.root, name, fn);
const LEAKS = ['PLACEHOLDER-EXPLANATION-TEXT', 'placeholder_category', 'example.invalid', 'explanation', 'category', 'stop_details'];

const EXPECTED = {
  ok: false,
  code: 'model_refused',
  detail: 'stop_reason:refusal',
  usage: { input_tokens: 2, output_tokens: 120, cache_read_input_tokens: 2274, cache_creation_input_tokens: 994, thinking_tokens: 0 },
  cost_usd: 0.0361,
};

test('the real stream shape: model_refused with the result event\'s usage and cost, nothing from stop_details', async () => {
  const result = await run(fixture('refusal.jsonl'));
  assert.deepEqual(result, EXPECTED);
  const text = JSON.stringify(result);
  for (const leak of LEAKS) assert.equal(text.includes(leak), false, leak);
  assert.equal(CODES.MODEL_REFUSED, 'model_refused');
  assert.equal(loginStateFor(result), 'ok', 'the model answered: the sign-in works');
});

test('a refusal on the result alone, or on the last assistant message alone, is model_refused', async () => {
  const onlyResult = await run(vary('refusal.jsonl', (ev) => ev.filter((e) => e.type !== 'assistant')));
  assert.equal(onlyResult.code, 'model_refused');
  assert.equal(onlyResult.cost_usd, 0.0361);
  const onlyAssistant = await run(vary('refusal.jsonl', (ev) => ev.map((e) => (e.type === 'result' ? { ...e, stop_reason: 'end_turn' } : e))));
  assert.equal(onlyAssistant.code, 'model_refused');
});

test('no cost reported: cost_usd is null (the API charges the step cap); a negative cost is null too', async () => {
  const none = await run(vary('refusal.jsonl', (ev) => ev.map((e) => { if (e.type === 'result') delete e.total_cost_usd; return e; })));
  assert.equal(none.cost_usd, null);
  const negative = await run(vary('refusal.jsonl', (ev) => ev.map((e) => (e.type === 'result' ? { ...e, total_cost_usd: -1 } : e))));
  assert.equal(negative.cost_usd, null);
});

test('an isolation breach still wins over a refusal (a tool in init)', async () => {
  const result = await run(vary('refusal.jsonl', (ev) => ev.map((e) => (e.type === 'system' && e.subtype === 'init' ? { ...e, tools: ['Bash'] } : e))));
  assert.equal(result.code, 'isolation_breach');
});

test('through HTTP: 200 with the refusal body; the log line carries the code and cost only', async () => {
  const runner = fakeRunner(config, fixture('refusal.jsonl'));
  const logs = [];
  const server = createBrainServer({ config, runner, cli: { pinned: PINNED, found: PINNED }, log: jsonLogger((line) => logs.push(line)) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const res = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ system_prompt: 'You are Hiku.', transcript: '<user seq=1>hi</user>', request_id: 'req_refusal-1' });
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/step', headers: { 'content-type': 'application/json', authorization: `Bearer ${TEST_SECRET}` } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), EXPECTED);
    const all = logs.join('\n');
    for (const leak of LEAKS) assert.equal(all.includes(leak), false, leak);
    const end = logs.map((l) => JSON.parse(l)).find((l) => l.msg === 'step_end' || l.event === 'step_end');
    assert.ok(end, all);
    assert.equal(end.code, 'model_refused');
    assert.equal(end.cost_usd, 0.0361);
  } finally {
    await server.shutdown();
  }
});
