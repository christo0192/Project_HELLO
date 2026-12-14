// Brain concurrency (design 3.6): N slots; an extra step waits at most the queue wait, then busy.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BusyError, AbortedError, createSemaphore } from '../src/runner.mjs';
import { fakeRunner, fixture, scratch, testConfig, variant } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());
const STEP = { systemPrompt: 'You are Hiku.', transcript: 'hello' };

test('semaphore: grants up to the limit, queues FIFO, and wakes the next waiter on release', async () => {
  const sem = createSemaphore(2, { maxWaitMs: 1000 });
  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.equal(sem.inUse, 2);
  const order = [];
  const w1 = sem.acquire().then((r) => { order.push('w1'); return r; });
  const w2 = sem.acquire().then((r) => { order.push('w2'); return r; });
  assert.equal(sem.waiting, 2);
  r1();
  const r3 = await w1;
  r2();
  const r4 = await w2;
  assert.deepEqual(order, ['w1', 'w2']);
  r1(); // a second release of the same slot is ignored
  assert.equal(sem.inUse, 2);
  r3(); r4();
  assert.equal(sem.inUse, 0);
});

test('semaphore: a waiter gives up with BusyError after the wait and leaves the queue', async () => {
  const sem = createSemaphore(1, { maxWaitMs: 50 });
  const release = await sem.acquire();
  await assert.rejects(sem.acquire(), BusyError);
  assert.equal(sem.waiting, 0);
  release();
  assert.equal(sem.inUse, 0);
});

test('semaphore: a full waiting line and a zero wait refuse at once; an aborted waiter leaves', async () => {
  const sem = createSemaphore(1, { maxWaitMs: 1000, maxWaiting: 1 });
  const release = await sem.acquire();
  const controller = new AbortController();
  const waiting = sem.acquire(controller.signal);
  await assert.rejects(sem.acquire(), BusyError, 'the line is full');
  controller.abort();
  await assert.rejects(waiting, AbortedError);
  assert.equal(sem.waiting, 0);
  release();
  const zero = createSemaphore(1, { maxWaitMs: 0 });
  const held = await zero.acquire();
  await assert.rejects(zero.acquire(), BusyError);
  held();
});

test('runner: with every slot taken past the queue wait the step is busy and the CLI never starts', async () => {
  const config = testConfig(area.paths, {}, { concurrency: 1, queueWaitMs: 100 });
  const slow = variant(area.root, 'success.jsonl', (ev) => [{ __fake: { sleep_ms: 800 } }, ...ev]);
  const runner = fakeRunner(config, slow);
  const first = runner.step(STEP);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(runner.semaphore.inUse, 1);
  const second = await runner.step(STEP);
  assert.deepEqual(second, { ok: false, code: 'busy', detail: 'all_slots_taken' });
  assert.equal((await first).ok, true);
  assert.equal(runner.semaphore.inUse, 0);
});

test('runner: a waiting step runs once a slot frees within the wait', async () => {
  const config = testConfig(area.paths, {}, { concurrency: 1, queueWaitMs: 5000 });
  const runner = fakeRunner(config, fixture('success.jsonl'));
  const results = await Promise.all([runner.step(STEP), runner.step(STEP), runner.step(STEP)]);
  assert.deepEqual(results.map((r) => r.ok), [true, true, true]);
  assert.equal(runner.semaphore.inUse, 0);
});
