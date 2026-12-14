// Timeout and cancellation: SIGINT, then SIGTERM after 2 s, then SIGKILL (design 3.8).
//
// Windows cannot deliver SIGINT or SIGTERM to a child (Node ends it outright for any signal), so
// the ladder itself is checked with a recording kill function that only really kills on SIGKILL;
// that runs everywhere. The test with real POSIX signals runs where they exist (Linux CI).

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fakeRunner, scratch, testConfig } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());
const STEP = { systemPrompt: 'You are Hiku.', transcript: 'hello' };
const FAST_LADDER = { interruptToTermMs: 150, termToKillMs: 150 };

/** A kill function that records every signal and only ends the child on SIGKILL. */
function stubbornKiller() {
  const sent = [];
  return { sent, kill: (child, signal) => { sent.push(signal); if (signal === 'SIGKILL') child.kill('SIGKILL'); } };
}

test('timeout: the whole ladder runs against a CLI that ignores SIGINT and SIGTERM, and the step is timeout', async () => {
  const config = testConfig(area.paths, {}, { stepTimeoutMs: 300 });
  const killer = stubbornKiller();
  const runner = fakeRunner(config, 'hang', { killImpl: killer.kill, ladder: FAST_LADDER });
  const started = Date.now();
  const result = await runner.step(STEP);
  assert.deepEqual(result, { ok: false, code: 'timeout', detail: 'after_ms:300' });
  assert.deepEqual(killer.sent, ['SIGINT', 'SIGTERM', 'SIGKILL']);
  assert.ok(Date.now() - started >= 300 + 150 + 150 - 50, 'each rung waits its turn');
  assert.equal(runner.semaphore.inUse, 0, 'the slot is released');
});

test('timeout: a CLI that stops on SIGINT gets no further signal', async () => {
  const config = testConfig(area.paths, {}, { stepTimeoutMs: 300 });
  const sent = [];
  const runner = fakeRunner(config, 'hang-clean', {
    killImpl: (child, signal) => { sent.push(signal); child.kill(signal); },
    ladder: FAST_LADDER,
  });
  const result = await runner.step(STEP);
  assert.equal(result.code, 'timeout');
  assert.deepEqual(sent, ['SIGINT'], 'the child was gone before SIGTERM was due');
});

test('cancellation: an aborted request runs the same ladder and reports cancelled', async () => {
  const config = testConfig(area.paths, {}, { stepTimeoutMs: 60000 });
  const killer = stubbornKiller();
  const runner = fakeRunner(config, 'hang', { killImpl: killer.kill, ladder: FAST_LADDER });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const result = await runner.step({ ...STEP, signal: controller.signal });
  assert.deepEqual(result, { ok: false, code: 'cancelled', detail: 'caller_went_away' });
  assert.deepEqual(killer.sent, ['SIGINT', 'SIGTERM', 'SIGKILL']);
});

test('real POSIX signals: a CLI that ignores SIGINT and SIGTERM is ended by SIGKILL', { skip: process.platform === 'win32' ? 'POSIX signals only (Linux CI runs this)' : false }, async () => {
  // 1.5 s so the fake has installed its signal handlers before the first rung arrives.
  const config = testConfig(area.paths, {}, { stepTimeoutMs: 1500 });
  const runner = fakeRunner(config, 'hang', { ladder: FAST_LADDER });
  const result = await runner.step(STEP);
  assert.equal(result.code, 'timeout');
  assert.deepEqual(result.signalsSent, ['SIGINT', 'SIGTERM', 'SIGKILL']);
});

test('real POSIX signals: the CLI\'s clean SIGINT exit ends the ladder at the first rung', { skip: process.platform === 'win32' ? 'POSIX signals only (Linux CI runs this)' : false }, async () => {
  const config = testConfig(area.paths, {}, { stepTimeoutMs: 300 });
  const runner = fakeRunner(config, 'hang-clean', { ladder: FAST_LADDER });
  const result = await runner.step(STEP);
  assert.equal(result.code, 'timeout');
  assert.deepEqual(result.signalsSent, ['SIGINT']);
});
