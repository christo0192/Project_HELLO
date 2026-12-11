/**
 * M044 S03 (dark): the watcher's settings and client (watch-client.ts), and the pre-wake job on the
 * r1-meet lane (prewake.ts; design 1.6 MUST 3, contracts 4.2): ready, not ready, unreachable, partial,
 * no machine ids, not configured, superseded, off; the `live` trigger; nothing ever in the interview's way.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createR1WatchClient,
  parseR1WatchMachineIds,
  parseR1WatchUrl,
  r1WatchConfig,
  r1WatchSocketUrl,
  type R1WatchFetch,
} from '../lib/r1/meet/integrity/watch-client.js';
import {
  R1_INTEGRITY_PREWAKE_BUDGET_MS,
  R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS,
  R1_INTEGRITY_PREWAKE_POLL_SEC,
  queueR1IntegrityPrewakeIfOwed,
  r1IntegrityPrewakeDefinition,
} from '../lib/r1/meet/integrity/prewake.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { parseIntegrityPrewakeJob } from '../lib/r1/meet/jobs.js';
import type { R1MeetFlowDeps } from '../lib/r1/meet/recall-actions.js';
import { createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';
import { createFakeIntegrity, type FakeIntegrity } from './support/r1-integrity-fake-store.js';

const SECRET = 's'.repeat(40);
const M1 = 'e286de4f711e86';
const M2 = '3d8d9014b32d89';

// ── Settings ────────────────────────────────────────────────────────────────

describe('R1_WATCH_URL', () => {
  it.each([
    ['https://watch.example.test', 'https://watch.example.test', 'wss://watch.example.test'],
    ['https://watch.example.test/', 'https://watch.example.test', 'wss://watch.example.test'],
    ['  https://Watch.Example.test  ', 'https://watch.example.test', 'wss://watch.example.test'],
    ['https://watch.example.test:8443', 'https://watch.example.test:8443', 'wss://watch.example.test:8443'],
  ])('%j is valid', (raw, httpsBase, wssBase) => {
    expect(parseR1WatchUrl(raw)).toEqual({ ok: true, httpsBase, wssBase });
  });
  it.each([undefined, null, '', '   '])('%j is unset', (raw) => {
    expect(parseR1WatchUrl(raw)).toEqual({ ok: false, reason: 'unset' });
  });
  it.each([
    'http://watch.example.test', 'wss://watch.example.test', 'https://watch.example.test/v1', 'https://watch.example.test//',
    'https://u:p@watch.example.test', 'https://u@watch.example.test', 'https://watch.example.test/?x=1', 'https://watch.example.test?x',
    'https://watch.example.test/#a', 'https://', 'watch.example.test', 'https://watch .example.test', `https://${'a'.repeat(2050)}.test`,
    'https://watch.example.test/é', 7, {},
  ])('%j is invalid', (raw) => {
    expect(parseR1WatchUrl(raw)).toEqual({ ok: false, reason: 'invalid' });
  });
  it('the socket of a booking keeps the trailing slash and refuses a non-uuid', () => {
    expect(r1WatchSocketUrl('wss://w.test', '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e')).toBe('wss://w.test/v1/recall/0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e/');
    expect(() => r1WatchSocketUrl('wss://w.test', '../x')).toThrow('r1_watch_invalid_booking_id');
  });
});

describe('R1_WATCH_MACHINE_IDS and the configuration', () => {
  it('a comma list, trimmed, duplicates dropped; unset or blank is none', () => {
    expect(parseR1WatchMachineIds(` ${M1} , ${M2},${M1} `)).toEqual({ ok: true, ids: [M1, M2] });
    expect(parseR1WatchMachineIds(undefined)).toEqual({ ok: true, ids: [] });
    expect(parseR1WatchMachineIds(' ')).toEqual({ ok: true, ids: [] });
  });
  it.each([`${M1},`, `${M1},BAD`, 'abc', 'x'.repeat(33), `${M1};${M2}`, 7])('one bad entry makes the whole list invalid (%j)', (raw) => {
    expect(parseR1WatchMachineIds(raw)).toEqual({ ok: false });
  });
  it('more than sixteen machines is invalid', () => {
    expect(parseR1WatchMachineIds(Array.from({ length: 17 }, (_, i) => `machine${i.toString().padStart(4, '0')}`).join(','))).toEqual({ ok: false });
  });
  it('the configuration names the first thing missing', () => {
    expect(r1WatchConfig({})).toEqual({ ok: false, reason: 'url_unset' });
    expect(r1WatchConfig({ R1_WATCH_URL: 'http://x.test' })).toEqual({ ok: false, reason: 'url_invalid' });
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test' })).toEqual({ ok: false, reason: 'secret' });
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test', R1_WATCH_INBOUND_SECRET: '   ' })).toEqual({ ok: false, reason: 'secret' });
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test', R1_WATCH_INBOUND_SECRET: 'short' })).toEqual({ ok: false, reason: 'secret_invalid' });
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test', R1_WATCH_INBOUND_SECRET: SECRET, R1_WATCH_MACHINE_IDS: 'B!' })).toEqual({ ok: false, reason: 'machines' });
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test', R1_WATCH_INBOUND_SECRET: SECRET, R1_WATCH_MACHINE_IDS: M1 }))
      .toEqual({ ok: true, config: { httpsBase: 'https://x.test', secret: SECRET, machineIds: [M1] } });
    expect(r1WatchConfig(undefined)).toEqual({ ok: false, reason: 'url_unset' });
  });
});

// ── A scripted watcher ──────────────────────────────────────────────────────

interface Machine {
  /** GET /v1/ready answers not ready this many times, then ready. */
  notReadyFor: number;
  unreachable?: boolean;
  /** Answers as another machine (a proxy that ignored the header). */
  answerAs?: string;
  status?: number;
}

interface Watcher {
  readonly fetch: R1WatchFetch;
  readonly calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string; redirect: string }>;
  readonly machines: Map<string, Machine>;
}

/** One watcher; the key `base` is the machine Fly's proxy picks when no id is named. */
function watcher(machines: Record<string, Machine>): Watcher {
  const map = new Map(Object.entries(machines));
  const calls: Watcher['calls'] = [];
  const fetch: R1WatchFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers }, ...(init.body === undefined ? {} : { body: init.body }), redirect: init.redirect });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const id = init.headers['fly-force-instance-id'] ?? 'base';
    const machine = map.get(id);
    if (machine === undefined || machine.unreachable) throw new TypeError('fetch failed');
    if (init.headers.authorization !== `Bearer ${SECRET}`) return { status: 401, text: async () => 'null' };
    if (machine.status !== undefined) return { status: machine.status, text: async () => 'null' };
    if (url.endsWith('/v1/wake')) return { status: 202, text: async () => JSON.stringify({ waking: true }) };
    if (url.endsWith('/v1/ready')) {
      const ready = machine.notReadyFor <= 0;
      machine.notReadyFor -= 1;
      return { status: 200, text: async () => JSON.stringify({ ready, version: 'b1', machine: machine.answerAs ?? id, engines: { pb_face: ready, pb_vad: ready, pb_identity_face: false, pb_identity_voice: false } }) };
    }
    return { status: 404, text: async () => 'null' };
  };
  return { fetch, calls, machines: map };
}

describe('the client', () => {
  const config = { httpsBase: 'https://watch.example.test', secret: SECRET, machineIds: [M1] };
  it('wake: POST /v1/wake {} with the bearer and the machine header, no redirect', async () => {
    const w = watcher({ [M1]: { notReadyFor: 0 } });
    await expect(createR1WatchClient(config, { fetch: w.fetch }).wake(M1)).resolves.toBe('waking');
    expect(w.calls).toEqual([{
      url: 'https://watch.example.test/v1/wake', method: 'POST', body: '{}', redirect: 'manual',
      headers: { authorization: `Bearer ${SECRET}`, accept: 'application/json', 'fly-force-instance-id': M1, 'content-type': 'application/json' },
    }]);
  });
  it('ready: only a 200 ready:true from the machine asked for', async () => {
    const w = watcher({ [M1]: { notReadyFor: 1 }, [M2]: { notReadyFor: 0, answerAs: M1 }, base: { notReadyFor: 0 } });
    const client = createR1WatchClient(config, { fetch: w.fetch });
    await expect(client.ready(M1)).resolves.toBe('not_ready');
    await expect(client.ready(M1)).resolves.toBe('ready');
    await expect(client.ready(M2)).resolves.toBe('not_ready');
    await expect(client.ready(null)).resolves.toBe('ready');
    expect(w.calls.at(-1)!.headers['fly-force-instance-id']).toBeUndefined();
  });
  it('closed answers for refusals, errors, redirects and network failures; never throws', async () => {
    const w = watcher({ [M1]: { notReadyFor: 0, status: 403 }, [M2]: { notReadyFor: 0, status: 503 }, base: { notReadyFor: 0, status: 302 } });
    const client = createR1WatchClient({ ...config }, { fetch: w.fetch });
    await expect(client.wake(M1)).resolves.toBe('refused');
    await expect(client.ready(M1)).resolves.toBe('refused');
    await expect(client.ready(M2)).resolves.toBe('not_ready');
    await expect(client.wake(M2)).resolves.toBe('unreachable');
    await expect(client.ready(null)).resolves.toBe('unreachable');
    await expect(client.wake('nope-machine')).resolves.toBe('unreachable');
    await expect(client.wake('BAD ID')).resolves.toBe('unreachable');
    const wrongSecret = createR1WatchClient({ ...config, secret: 'x'.repeat(40) }, { fetch: w.fetch });
    w.machines.set(M1, { notReadyFor: 0 });
    await expect(wrongSecret.ready(M1)).resolves.toBe('refused');
    const throwing = createR1WatchClient(config, { fetch: async () => { throw new Error('boom'); } });
    await expect(throwing.ready(M1)).resolves.toBe('unreachable');
    const badJson = createR1WatchClient(config, { fetch: async () => ({ status: 200, text: async () => 'not json' }) });
    await expect(badJson.ready(M1)).resolves.toBe('not_ready');
  });
  it('a real timeout aborts a call that hangs', async () => {
    const client = createR1WatchClient(config, {
      timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    });
    await expect(client.ready(M1)).resolves.toBe('unreachable');
  });
});

// ── The job ─────────────────────────────────────────────────────────────────

interface World {
  readonly h: R1MeetHarness;
  readonly fake: FakeIntegrity;
  readonly w: Watcher;
  readonly deps: R1MeetFlowDeps;
  readonly bookingId: string;
  readonly botId: string;
}

const WATCH = { R1_MEET_INTEGRITY: 'on', R1_WATCH_URL: 'https://watch.example.test', R1_WATCH_INBOUND_SECRET: SECRET };

async function world(machines: Record<string, Machine>, env: Record<string, string> = {}): Promise<World> {
  const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off', R1_MEET_VIDEO_ENABLED: 'off', ...WATCH, ...env } });
  const fake = createFakeIntegrity();
  const w = watcher(machines);
  const deps: R1MeetFlowDeps = { ...h.deps, integrity: { store: fake.store, push: async () => 'ok', watchFetch: w.fetch } };
  const created = await h.createBooking({ eventId: fixtureId() });
  await ensureBot(deps, created.bookingId, h.meta());
  const botId = String(h.db.booking(created.bookingId)!.recall_bot_id);
  h.logs.length = 0;
  return { h, fake, w, deps, bookingId: created.bookingId, botId };
}

const job = (x: World, trigger: 'join' | 'live' = 'join') =>
  parseIntegrityPrewakeJob({ kind: 'integrity_prewake', booking_id: x.bookingId, recall_bot_id: x.botId, trigger })!;
const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const run = (x: World, meta = x.h.meta()) => r1IntegrityPrewakeDefinition.run(x.deps, job(x), meta);

describe('the pre-wake job', () => {
  it('every machine ready at once: wake and ready on each (by machine id), recorded ok', async () => {
    const x = await world({ [M1]: { notReadyFor: 0 }, [M2]: { notReadyFor: 0 } }, { R1_WATCH_MACHINE_IDS: `${M1},${M2}` });
    await expect(run(x)).resolves.toEqual({ outcome: 'done', receipt: 'processed', code: 'prewake_ok' });
    // The machines are asked side by side (review 552 S1); each one is woken before it is asked.
    const calls = x.w.calls.map((c) => `${c.method} ${c.url.replace('https://watch.example.test', '')} ${c.headers['fly-force-instance-id']}`);
    expect([...calls].sort()).toEqual([`GET /v1/ready ${M1}`, `GET /v1/ready ${M2}`, `POST /v1/wake ${M1}`, `POST /v1/wake ${M2}`].sort());
    for (const m of [M1, M2]) expect(calls.indexOf(`POST /v1/wake ${m}`)).toBeLessThan(calls.indexOf(`GET /v1/ready ${m}`));
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'ok', prewakeReason: 'ready', prewakeRuns: 1 });
    expect(errors(x.h)).toEqual([]);
  });
  it('no machine ids: the base URL once', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    await expect(run(x)).resolves.toMatchObject({ code: 'prewake_ok' });
    expect(x.w.calls).toHaveLength(2);
    expect(x.w.calls.every((c) => c.headers['fly-force-instance-id'] === undefined)).toBe(true);
  });
  it('not ready yet: deferred every 10 s within the budget, then ok; one run recorded', async () => {
    const x = await world({ base: { notReadyFor: 2 } });
    await expect(run(x)).resolves.toEqual({ outcome: 'defer', code: 'prewake_waiting', delaySeconds: R1_INTEGRITY_PREWAKE_POLL_SEC });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'running', prewakeRuns: 1 });
    const streak = new Date(x.h.now()).toISOString();
    x.h.advance(10_000);
    await expect(run(x, x.h.meta({ deferCount: 1, deferredAt: streak }))).resolves.toMatchObject({ outcome: 'defer' });
    x.h.advance(10_000);
    await expect(run(x, x.h.meta({ deferCount: 2, deferredAt: streak }))).resolves.toMatchObject({ code: 'prewake_ok' });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'ok', prewakeRuns: 1 });
    expect(errors(x.h)).toEqual([]);
  });
  it('still not ready when the budget is spent: failed / not_ready, one alert, the interview untouched', async () => {
    const x = await world({ base: { notReadyFor: 1000 } });
    const before = { ...x.h.db.booking(x.bookingId)! };
    const streak = new Date(x.h.now()).toISOString();
    x.h.advance(R1_INTEGRITY_PREWAKE_BUDGET_MS);
    await expect(run(x, x.h.meta({ deferCount: 12, deferredAt: streak }))).resolves.toEqual({ outcome: 'done', receipt: 'processed', code: 'prewake_failed' });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'failed', prewakeReason: 'not_ready' });
    expect(errors(x.h)).toEqual([{ error_category: 'r1_integrity_watcher_not_ready', error_type: 'not_ready' }]);
    expect(x.h.db.booking(x.bookingId)).toEqual(before);
    expect(x.h.requests.filter((r) => r.op !== 'create')).toEqual([]);
  });
  it('unreachable: failed / unreachable, no secret or URL in any log line', async () => {
    const x = await world({ base: { notReadyFor: 0, unreachable: true } });
    const streak = new Date(x.h.now() - R1_INTEGRITY_PREWAKE_BUDGET_MS).toISOString();
    await expect(run(x, x.h.meta({ deferCount: 3, deferredAt: streak }))).resolves.toMatchObject({ code: 'prewake_failed' });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'failed', prewakeReason: 'unreachable' });
    expect(errors(x.h)).toEqual([{ error_category: 'r1_integrity_watcher_not_ready', error_type: 'unreachable' }]);
    const logs = JSON.stringify(x.h.logs);
    for (const secret of [SECRET, 'watch.example', x.bookingId, x.botId]) expect(logs).not.toContain(secret);
  });
  it('one machine of two ready: failed / partial, with the counts', async () => {
    const x = await world({ [M1]: { notReadyFor: 0 }, [M2]: { notReadyFor: 1000 } }, { R1_WATCH_MACHINE_IDS: `${M1},${M2}` });
    const streak = new Date(x.h.now() - R1_INTEGRITY_PREWAKE_BUDGET_MS).toISOString();
    await expect(run(x, x.h.meta({ deferCount: 1, deferredAt: streak }))).resolves.toMatchObject({ code: 'prewake_failed' });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'failed', prewakeReason: 'partial' });
  });
  it('a deferral bound reached early ends it too (never an endless wait)', async () => {
    const x = await world({ base: { notReadyFor: 1000 } });
    await expect(run(x, x.h.meta({ deferCount: 30, deferredAt: new Date(x.h.now()).toISOString() }))).resolves.toMatchObject({ code: 'prewake_failed' });
  });
  // Review 552 N2: a secret pasted with a trailing newline still works (trimmed); one with a control
  // character inside (CR, LF, tab, NUL, DEL) or any non-printable byte is not configured, with ONE alert.
  it.each([`${SECRET}\n`, `  ${SECRET}\r\n`, `\t${SECRET} `])('the secret %j is trimmed: the trimmed bearer is sent', (raw) => {
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test', R1_WATCH_INBOUND_SECRET: raw }))
      .toEqual({ ok: true, config: { httpsBase: 'https://x.test', secret: SECRET, machineIds: [] } });
  });
  it.each([
    `${SECRET.slice(0, 20)}\n${SECRET.slice(20)}`, `${SECRET.slice(0, 20)}\r${SECRET.slice(20)}`, `${SECRET}\u0000x`,
    `${SECRET.slice(0, 20)}\u007f${SECRET.slice(20)}`, `${SECRET.slice(0, 20)} ${SECRET.slice(20)}`, `${SECRET}é`, 'x'.repeat(31),
  ])('the secret %j is not configured (secret_invalid)', (raw) => {
    expect(r1WatchConfig({ R1_WATCH_URL: 'https://x.test', R1_WATCH_INBOUND_SECRET: raw })).toEqual({ ok: false, reason: 'secret_invalid' });
  });
  it('a bad secret: the pre-wake records not_configured with ONE alert r1_watch_secret_invalid, no call made, nothing of it logged', async () => {
    const bad = `${SECRET.slice(0, 20)}\n${SECRET.slice(20)}`;
    const x = await world({ base: { notReadyFor: 0 } }, { R1_WATCH_INBOUND_SECRET: bad });
    await expect(run(x)).resolves.toMatchObject({ code: 'prewake_failed' });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'failed', prewakeReason: 'not_configured' });
    expect(x.w.calls).toEqual([]);
    expect(errors(x.h)).toEqual([{ error_category: 'r1_watch_secret_invalid' }]);
    expect(JSON.stringify(x.h.logs)).not.toContain(SECRET.slice(0, 20));
  });
  it('not configured (no secret): failed / not_configured with the alert, no call made', async () => {
    const x = await world({ base: { notReadyFor: 0 } }, { R1_WATCH_INBOUND_SECRET: '' });
    await expect(run(x)).resolves.toMatchObject({ code: 'prewake_failed' });
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'failed', prewakeReason: 'not_configured' });
    expect(x.w.calls).toEqual([]);
    expect(errors(x.h)).toEqual([{ error_category: 'r1_integrity_watcher_not_ready', error_type: 'not_configured' }]);
  });
  it('already ok: nothing called', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    await run(x);
    x.w.calls.length = 0;
    await expect(run(x)).resolves.toMatchObject({ receipt: 'ignored', code: 'prewake_done' });
    expect(x.w.calls).toEqual([]);
  });
  it('the switch turned off: done having read nothing', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    x.fake.calls.length = 0;
    const off = { ...x.deps, env: { ...x.deps.env, R1_MEET_INTEGRITY: 'off' } };
    await expect(r1IntegrityPrewakeDefinition.run(off, job(x), x.h.meta())).resolves.toMatchObject({ code: 'integrity_off' });
    expect(x.fake.calls).toEqual([]);
    expect(x.w.calls).toEqual([]);
  });
  it('staff mode and a booking not marked: off for it', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    const staff = { ...x.deps, env: { ...x.deps.env, R1_MEET_INTEGRITY: 'staff' } };
    await expect(r1IntegrityPrewakeDefinition.run(staff, job(x), x.h.meta())).resolves.toMatchObject({ code: 'integrity_off' });
  });
  it('another bot, a booking gone or not live, a bot that does not stream: done, nothing called', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    const other = parseIntegrityPrewakeJob({ kind: 'integrity_prewake', booking_id: x.bookingId, recall_bot_id: fixtureId(), trigger: 'join' })!;
    await expect(r1IntegrityPrewakeDefinition.run(x.deps, other, x.h.meta())).resolves.toMatchObject({ code: 'prewake_superseded' });
    const gone = parseIntegrityPrewakeJob({ kind: 'integrity_prewake', booking_id: fixtureId(), recall_bot_id: x.botId, trigger: 'join' })!;
    await expect(r1IntegrityPrewakeDefinition.run(x.deps, gone, x.h.meta())).resolves.toMatchObject({ code: 'booking_gone' });
    x.fake.bots.get(x.botId)!.watchStream = false;
    await expect(run(x)).resolves.toMatchObject({ code: 'prewake_no_stream' });
    x.fake.bots.get(x.botId)!.watchStream = true;
    x.h.db.booking(x.bookingId)!.status = 'completed';
    await expect(run(x)).resolves.toMatchObject({ code: 'prewake_not_live' });
    expect(x.w.calls).toEqual([]);
  });
  it('the integrity ports missing: a closed job error', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    const { integrity: _integrity, ...bare } = x.deps;
    await expect(r1IntegrityPrewakeDefinition.run(bare as R1MeetFlowDeps, job(x), x.h.meta())).rejects.toThrow('r1_integrity_unwired');
  });
});

describe('many machines that never answer (review 552 S1)', () => {
  afterEach(() => { vi.useRealTimers(); });
  it(`sixteen hung machines: all woken side by side, the run ends within ${R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS / 1000} s, well inside the 60 s lease`, async () => {
    const ids = Array.from({ length: 16 }, (_, i) => (0x100000000000 + i).toString(16).padStart(14, '0'));
    const x = await world({ base: { notReadyFor: 0 } }, { R1_WATCH_MACHINE_IDS: ids.join(',') });
    const started: string[] = [];
    // A machine that takes the call and never answers, ignoring every abort.
    Object.assign(x.deps, { integrity: { ...x.deps.integrity!, watchFetch: (async (_url: string, init: { headers: Record<string, string> }) => {
      started.push(String(init.headers['fly-force-instance-id']));
      return new Promise<never>(() => undefined);
    }) as unknown as R1WatchFetch } });
    vi.useFakeTimers();
    let settled: unknown = null;
    const streak = new Date(x.h.now() - R1_INTEGRITY_PREWAKE_BUDGET_MS).toISOString();
    void run(x, x.h.meta({ deferCount: 3, deferredAt: streak })).then((r) => { settled = r; });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(16);
    await vi.advanceTimersByTimeAsync(R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS);
    expect(settled).toEqual({ outcome: 'done', receipt: 'processed', code: 'prewake_failed' });
    expect(R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS).toBeLessThanOrEqual(20_000);
    expect(x.fake.bots.get(x.botId)).toMatchObject({ prewake: 'failed', prewakeReason: 'unreachable' });
  });
});

describe('the live trigger', () => {
  it('queues a live pre-wake for a streaming bot without a successful wake; never once it is ok', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    const booking = x.h.db.store.getBooking(x.bookingId);
    const b = (await booking)!;
    await queueR1IntegrityPrewakeIfOwed(x.deps, b);
    expect(x.h.db.jobs('integrity_prewake').map((j) => (j.payload as { trigger: string }).trigger)).toEqual(['join', 'live']);
    await run(x);
    x.h.db.tables.job_queue.length = 0;
    await queueR1IntegrityPrewakeIfOwed(x.deps, b);
    expect(x.h.db.jobs('integrity_prewake')).toHaveLength(0);
  });
  it('a run in progress is left alone; a stale one, or a failed one under three runs, queues again', async () => {
    const x = await world({ base: { notReadyFor: 1000 } });
    const b = (await x.h.db.store.getBooking(x.bookingId))!;
    x.h.db.tables.job_queue.length = 0;
    await run(x);
    await queueR1IntegrityPrewakeIfOwed(x.deps, b);
    expect(x.h.db.jobs('integrity_prewake')).toHaveLength(0);
    x.h.advance(11 * 60_000);
    await queueR1IntegrityPrewakeIfOwed(x.deps, b);
    expect(x.h.db.jobs('integrity_prewake')).toHaveLength(1);
    x.h.db.tables.job_queue.length = 0;
    Object.assign(x.fake.bots.get(x.botId)!, { prewake: 'failed', prewakeRuns: 3 });
    await queueR1IntegrityPrewakeIfOwed(x.deps, b);
    expect(x.h.db.jobs('integrity_prewake')).toHaveLength(0);
  });
  it('off for the booking: returns having read nothing', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    const b = (await x.h.db.store.getBooking(x.bookingId))!;
    x.fake.calls.length = 0;
    await queueR1IntegrityPrewakeIfOwed({ ...x.deps, env: { R1_MEET_INTEGRITY: 'off' } }, b);
    expect(x.fake.calls).toEqual([]);
  });
  it('a store failure is one closed alert, never a throw', async () => {
    const x = await world({ base: { notReadyFor: 0 } });
    const b = (await x.h.db.store.getBooking(x.bookingId))!;
    x.fake.failWith = new Error('db');
    await expect(queueR1IntegrityPrewakeIfOwed(x.deps, b)).resolves.toBeUndefined();
    expect(errors(x.h)).toEqual([{ error_category: 'r1_integrity_prewake_enqueue_failed', error_type: 'live' }]);
  });
});
