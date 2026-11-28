/**
 * M035 S06 fix round (S06-DRK-4b): the PRODUCTION port defaults of routes/r1-book.ts, which every
 * other suite replaces. With `ashby`, `recall` and `enqueue` left out of the router deps:
 *  - the Ashby port is built lazily, once, from ASHBY_API_KEY with ONE attempt and a 5 s timeout and
 *    the closed Ashby logger (D-S06-10's request budget), and not at all without a usable key;
 *  - the release-only Recall client is built only while R1_MEET_ENABLED is on, from the Meet config;
 *  - the ensure_bot recovery goes to the existing queue (Queue over PgAdapter on the service-role
 *    client) under R1_MEET_QUEUE with the spec's payload, dedupKey and maxAttempts unchanged.
 * The constructors are spies that hand back the deterministic world's clients; nothing is live.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  ashbyKey: { configured: true, key: '' },
  meetEnabled: true,
  /** Off while the world builds its own clients; on once the router's defaults are under test. */
  capture: false,
  ashbyClient: null as unknown,
  recallClient: null as unknown,
  createAshbyClient: vi.fn(),
  createRecallClient: vi.fn(),
  queueOptions: [] as unknown[],
  adapterClients: [] as unknown[],
  enqueued: [] as unknown[][],
}));

vi.mock('../lib/supabase.js', () => ({
  supabase: new Proxy({}, { get() { throw new Error('supabase touched'); } }),
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../integrations/ashby/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../integrations/ashby/config.js')>()),
  loadAshbyRuntimeConfig: () => ({ apiKeyConfigured: mocks.ashbyKey.configured, apiKey: mocks.ashbyKey.key }),
}));
vi.mock('../integrations/ashby/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../integrations/ashby/client.js')>()),
  createAshbyClient: (options: unknown) => { mocks.createAshbyClient(options); return mocks.ashbyClient; },
}));
vi.mock('../integrations/recall/client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../integrations/recall/client.js')>();
  return {
    ...original,
    createRecallClient: (options: Parameters<typeof original.createRecallClient>[0]) => {
      if (!mocks.capture) return original.createRecallClient(options);
      mocks.createRecallClient(options); return mocks.recallClient;
    },
  };
});
vi.mock('../lib/r1/meet/config.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lib/r1/meet/config.js')>();
  return {
    ...original,
    getR1MeetConfig: () => (mocks.meetEnabled
      ? { enabled: true, recall: { apiKey: 'ports-recall-key', baseUrl: 'https://recall.example.invalid' } }
      : { enabled: false }),
  };
});
vi.mock('../lib/queue/pg-adapter.js', () => ({
  PgAdapter: class { constructor(client: unknown) { mocks.adapterClients.push(client); } },
}));
vi.mock('../lib/queue/index.js', () => ({
  Queue: class {
    constructor(_adapter: unknown, options: unknown) { mocks.queueOptions.push(options); }
    async enqueue(...args: unknown[]) { mocks.enqueued.push(args); return { id: 'job' }; }
  },
}));

import { createR1BookBodyParser, createR1BookRouter, type R1BookRouterDeps } from '../routes/r1-book.js';
import { mintR1MeetGridToken } from '../lib/r1/meet/public/tokens.js';
import { R1_MEET_QUEUE, r1MeetJobs } from '../lib/r1/meet/jobs.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
  mocks.createAshbyClient.mockReset(); mocks.createRecallClient.mockReset();
  mocks.queueOptions.length = 0; mocks.adapterClients.length = 0; mocks.enqueued.length = 0;
  mocks.ashbyKey.configured = true; mocks.meetEnabled = true; mocks.capture = false;
});

function world() {
  const w = createR1MeetPublicBookingWorld();
  const guard = w.installNetworkTripwire();
  cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
  mocks.ashbyClient = w.ashby; mocks.recallClient = w.recall; mocks.capture = true;
  mocks.ashbyKey.key = 'ports-' + 'k'.repeat(32);
  const bookingId = fixtureId();
  // No ashby, recall or enqueue: the router's own defaults.
  const deps: R1BookRouterDeps = {
    db: w.client as never, config: () => w.publicConfig, now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep,
    log: w.log, source: w.source, google: w.google, randomUuid: () => bookingId,
  };
  const app = express();
  app.use(createR1BookBodyParser());
  app.use('/api/r1', createR1BookRouter(deps));
  return { w, app };
}

describe('production port defaults of the public booking router', () => {
  it('Ashby: built lazily, once, from the key, one attempt and 5 s, with the closed logger', async () => {
    const { w, app } = world();
    expect(mocks.createAshbyClient).not.toHaveBeenCalled();
    const response = await request(app).post('/api/r1/book').send(w.bookBody());
    expect(response.status).toBe(201);
    expect(mocks.createAshbyClient).toHaveBeenCalledTimes(1);
    const options = mocks.createAshbyClient.mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({ apiKey: mocks.ashbyKey.key, maxAttempts: 1, timeoutMs: 5000 });
    expect(Object.keys(options).sort()).toEqual(['apiKey', 'logger', 'maxAttempts', 'timeoutMs']);
    expect(typeof (options.logger as { event?: unknown }).event).toBe('function');
    // A refusal before matching builds nothing.
    mocks.createAshbyClient.mockClear();
    await request(app).post('/api/r1/book').send({ ...w.bookBody(), website: 'x' });
    expect(mocks.createAshbyClient).not.toHaveBeenCalled();
  });

  it('Ashby: no usable key builds no client and answers 503 at the match step', async () => {
    mocks.ashbyKey.configured = false;
    const { w, app } = world();
    const response = await request(app).post('/api/r1/book').send(w.bookBody());
    expect(response.status).toBe(503); expect(response.body).toEqual({ error: 'temporarily_unavailable' });
    expect(mocks.createAshbyClient).not.toHaveBeenCalled();
    expect(w.ashbyCalls).toEqual([]);
  });

  it('Recall: the release-only client is built from the Meet config only while Meet is on', async () => {
    const { w, app } = world();
    const b = await w.seedManaged(true);
    const move = { token: b.token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: mintR1MeetGridToken(w.now() - 3500, w.source) };
    expect((await request(app).post('/api/r1/book/manage/move').send(move)).status).toBe(200);
    expect(mocks.createRecallClient).toHaveBeenCalledTimes(1);
    const options = mocks.createRecallClient.mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({ apiKey: 'ports-recall-key', baseUrl: 'https://recall.example.invalid' });
    expect(Object.keys(options).sort()).toEqual(['apiKey', 'baseUrl', 'logger']);
    // The other three manage routes never build it.
    mocks.createRecallClient.mockClear();
    await request(app).post('/api/r1/book/manage').send({ token: b.token });
    expect(mocks.createRecallClient).not.toHaveBeenCalled();
  });

  it('Recall: Meet off builds nothing, and a held bot then answers 503 before any release', async () => {
    mocks.meetEnabled = false;
    const { w, app } = world();
    const b = await w.seedManaged(true);
    const move = { token: b.token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: mintR1MeetGridToken(w.now() - 3500, w.source) };
    const response = await request(app).post('/api/r1/book/manage/move').send(move);
    expect(response.status).toBe(503);
    expect(mocks.createRecallClient).not.toHaveBeenCalled();
    expect(w.recallFake.calls).toEqual([]);
  });

  it('queue: the ensure_bot recovery goes to R1_MEET_QUEUE with the spec payload, dedupKey and maxAttempts', async () => {
    const { w, app } = world();
    const b = await w.seedManaged(true);
    // The bot is released, then the move itself is refused: the recovery queues ensure_bot.
    w.scriptRpc('r1_meet_public_move_booking', { data: { status: 'refused', code: 'slot_full' }, error: null });
    const move = { token: b.token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: mintR1MeetGridToken(w.now() - 3500, w.source) };
    const response = await request(app).post('/api/r1/book/manage/move').send(move);
    expect(response.status).toBe(409); expect(response.body).toEqual({ error: 'slot_unavailable' });
    const spec = r1MeetJobs.ensureBot(b.input.bookingId);
    expect(mocks.enqueued).toEqual([[R1_MEET_QUEUE, spec.payload, { dedupKey: spec.dedupKey, maxAttempts: spec.maxAttempts }]]);
    expect(mocks.adapterClients).toEqual([w.client]);
    expect(mocks.queueOptions).toEqual([{ defaultMaxAttempts: 5 }]);
  });
});
