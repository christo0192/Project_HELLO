/**
 * M042 part B, S6: the `ashby-partner-update` worker, the partner runtime's queue and loop rules, and the
 * fake Ashby timeline. Invented data only (a world seeded with invented names, addresses and phone
 * numbers, so the captured bodies and logs can be searched for them).
 *
 * Worker: switch off defers; paused defers; key none defers and alerts ONCE and never sends; key invalid
 * defers; `home_env` stops while the home integration's write switches are off, and its copied rule
 * agrees with the custom integration's own; 200 success records the view (and completes on a result);
 * the digest unchanged sends nothing; 200 success:false records the failure and alerts once; 401/403 mark
 * the key invalid (only the key that was used); 429 defers by Retry-After (bounded); 5xx retries and is
 * recorded on the last attempt; the re-read loop sends at most three times; a revoked connection sends
 * nothing; two connections never cross (each its own key, every write scoped by its connection id); no
 * body carries an address, a name, a phone number, a token or a link other than the report link; every
 * log line is codes only and the key never appears in a log or an error.
 * Runtime: null unless the partner switch and one work switch are on; building it does no I/O; each
 * queue is claimed only while its own switch is on; the reconcile loop calls the two SQL functions and
 * queues nothing itself. Fake caller: start -> mail sent -> booked -> started -> scored.
 */
import { createHash } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { QueueJob } from '../lib/queue/types.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import {
  homeAshbyApiKey,
  homeAshbyWritesActive,
  loadAshbyPartnerConfig,
  loadAshbyPartnerUpdatesConfig,
} from '../integrations/ashby-partner/config.js';
import { isAshbyWebhookActive, loadAshbyConfig, loadAshbyRuntimeConfig } from '../integrations/ashby/config.js';
import { createAshbyUpdateClient } from '../integrations/ashby-partner/ashby-update.js';
import { ashbyKeyFingerprint, sealAshbyKey } from '../integrations/ashby-partner/secrets.js';
import {
  HIKU_UPDATE_QUEUE,
  createHikuUpdateHandler,
  hikuUpdateLogSink,
  type HikuUpdateLogLine,
} from '../integrations/ashby-partner/update-worker.js';
import { HIKU_MAIL_QUEUE } from '../integrations/ashby-partner/mail/worker.js';
import { createAshbyPartnerRuntime } from '../integrations/ashby-partner/runtime.js';
import { createFakeAshby, runFakeAshbyTimeline, type FakeAshby } from '../../scripts/ashby-partner-fake.js';
import { FakePartnerStore } from './support/ashby-partner-fake-store.js';
import { CONN_B, MOUNT, TYPE_B, basicUser, partnerWorld, startBody } from './support/ashby-partner-world.js';

const SEAL = Buffer.alloc(32, 11);
const CONN_S = '70000000-0000-4000-8000-000000000001';
const CONN_T = '70000000-0000-4000-8000-000000000002';
const CONN_N = '70000000-0000-4000-8000-000000000003';
const CONN_H = '70000000-0000-4000-8000-000000000004';
const ORIGIN = 'https://hiku.example.com';
const T0 = Date.parse('2026-12-09T06:00:00.000Z');
const H = 3600_000;
/** Invented personal data the world holds; none of it may reach Ashby or a log. */
const PERSON = { name: 'Zoya Inventedname', email: 'zoya.invented@example.org', phone: '+91 98765 43210' };
/** Invented Ashby keys, built from parts (never a long literal). */
const KEY_S = ['inv', 'ented', '-s-', 'a'.repeat(24)].join('');
const KEY_T = ['inv', 'ented', '-t-', 'b'.repeat(24)].join('');
const KEY_HOME = ['inv', 'ented', '-h-', 'c'.repeat(24)].join('');
const HOOK = ['inv', 'ented', '-hook-', 'd'.repeat(16)].join('');
const fp = (k: string) => createHash('sha256').update(k, 'utf8').digest('hex').slice(0, 8);

function baseEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    ASHBY_PARTNER_ENABLED: 'true',
    ASHBY_PARTNER_UPDATES_ENABLED: 'true',
    ASHBY_PARTNER_SECRET_KEY: SEAL.toString('base64'),
    WEB_ORIGIN: ORIGIN,
    ASHBY_INTEGRATION_ENABLED: 'true',
    ASHBY_WEBHOOK_SECRET: HOOK,
    ASHBY_RUNTIME_ENABLED: 'true',
    ASHBY_API_KEY: KEY_HOME,
  };
}

interface World {
  store: FakePartnerStore;
  ashby: FakeAshby;
  env: NodeJS.ProcessEnv;
  clock: { ms: number };
  lines: HikuUpdateLogLine[];
  handler: ReturnType<typeof createHikuUpdateHandler>;
  add(conn: string, o?: { mail?: 'sent' | 'pending'; origin?: 'partner' | 'home_link' }): string;
  run(id: string, attempts?: number, maxAttempts?: number): Promise<unknown>;
}

function stored(conn: string, key: string) {
  const s = sealAshbyKey(key, conn, SEAL);
  if (!s.ok) throw new Error('seal');
  return { keySource: 'stored' as const, sealed: s.sealed, fingerprint: s.fingerprint, keyStatus: 'unset' as const };
}

function world(): World {
  const store = new FakePartnerStore();
  store.connections.set(CONN_S, { id: CONN_S, status: 'sandbox', products: ['r1'], dailyStartCap: 20, ...stored(CONN_S, KEY_S) });
  store.connections.set(CONN_T, { id: CONN_T, status: 'active', products: ['r1'], dailyStartCap: 20, ...stored(CONN_T, KEY_T) });
  store.connections.set(CONN_N, { id: CONN_N, status: 'sandbox', products: ['r1'], dailyStartCap: 20 });
  store.connections.set(CONN_H, { id: CONN_H, status: 'active', products: ['r1'], dailyStartCap: 20, isHome: true, keySource: 'home_env', keyStatus: 'unset', fingerprint: null });
  const ashby = createFakeAshby();
  const env = baseEnv();
  const clock = { ms: T0 };
  const lines: HikuUpdateLogLine[] = [];
  const handler = createHikuUpdateHandler({
    store,
    partnerEnabled: () => loadAshbyPartnerConfig(env).enabled,
    updatesConfig: () => loadAshbyPartnerUpdatesConfig(env),
    homeWritesActive: () => homeAshbyWritesActive(env),
    homeApiKey: () => homeAshbyApiKey(env),
    alwaysActs: () => true,
    webOrigin: () => env.WEB_ORIGIN ?? '',
    client: createAshbyUpdateClient({ transport: ashby.transport, nodeEnv: 'test' }),
    now: () => new Date(clock.ms),
    log: (l) => lines.push(l),
  });
  let n = 0;
  const w: World = {
    store, ashby, env, clock, lines, handler,
    add(conn, o = {}) {
      n += 1;
      const cand = `70000000-0000-4000-8000-0000000c${String(n).padStart(4, '0')}`;
      const id = `70000000-0000-4000-8000-0000000a${String(n).padStart(4, '0')}`;
      store.candidates.set(cand, { id: cand, name: PERSON.name, email: PERSON.email, atsSource: 'ashby_partner', atsExternalId: `cand-${n}`, status: 'new' });
      store.assessments.set(id, {
        id, connectionId: conn, typeId: TYPE_B, applicationId: `70000000-0000-4000-8000-0000000b${String(n).padStart(4, '0')}`,
        externalCandidateId: `cand-${n}`, digest: 'a'.repeat(64), state: 'active', cancelCode: null, candidateId: cand, roundId: null,
        channel: 'book', origin: o.origin ?? (conn === CONN_H ? 'home_link' : 'partner'), inviteId: null, inviteGeneration: 1,
        inviteExpiresAtMs: T0 + 168 * H, inviteEmail: PERSON.email, createdAtMs: T0 - H,
      });
      if (o.mail) {
        store.outbox.push({ id: `70000000-0000-4000-8000-0000000e${String(n).padStart(4, '0')}`, connectionId: conn, assessmentId: id, purpose: 'invite', seq: 1, status: o.mail, sentAtMs: o.mail === 'sent' ? T0 - H / 2 : null });
      }
      return id;
    },
    run(id, attempts = 1, maxAttempts = 8) {
      const job: QueueJob<unknown> = {
        id: 'job-1', name: HIKU_UPDATE_QUEUE, payload: { kind: 'update', assessment_id: id }, status: 'active',
        attempts, maxAttempts, priority: 0, scheduledAt: new Date(clock.ms).toISOString(), createdAt: new Date(clock.ms).toISOString(),
      };
      return handler(job);
    },
  };
  return w;
}

/** Book, run and score the assessment's candidate in the world. */
function score(w: World, id: string, rec = 'advance', overall = 71): string {
  const a = w.store.assessments.get(id)!;
  const { roundId } = w.store.addBooking(a.candidateId, a.applicationId, { createdAtMs: T0, bookingStatus: 'completed', roundStatus: 'completed', attemptsCounted: 1 });
  const scored = `70000000-0000-4000-8000-0000000f${id.slice(-4)}`;
  w.store.rounds.get(roundId)!.assessmentId = scored;
  w.store.verdicts.set(scored, { id: scored, recommendation: rec, overall_score: overall, r1_outcome: 'scored', r1_valid: true, r1_runs_agree: true, r1_gate_failures: [] });
  return roundId;
}

describe('the switches and the operator lever', () => {
  it('switch off: defers, reads nothing, sends nothing', async () => {
    for (const off of [{ ASHBY_PARTNER_UPDATES_ENABLED: 'false' }, { ASHBY_PARTNER_ENABLED: 'false' }]) {
      const w = world();
      Object.assign(w.env, off);
      const id = w.add(CONN_S, { mail: 'sent' });
      expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_switch_off', delaySeconds: 600 });
      expect(w.store.calls).toEqual([]);
      expect(w.ashby.requests).toHaveLength(0);
    }
  });

  it('paused: defers an hour and sends nothing', async () => {
    const w = world();
    w.store.connections.get(CONN_S)!.updatesPaused = true;
    const id = w.add(CONN_S, { mail: 'sent' });
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_paused', delaySeconds: 3600 });
    expect(w.ashby.requests).toHaveLength(0);
  });

  it('a revoked connection sends nothing; an unknown or malformed job ends quietly', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    w.store.connections.get(CONN_S)!.status = 'revoked';
    expect(await w.run(id)).toBeUndefined();
    expect(await w.run('70000000-0000-4000-8000-00000000ffff')).toBeUndefined();
    const bad = { ...({} as QueueJob<unknown>), payload: { kind: 'mail', assessment_id: id }, attempts: 1, maxAttempts: 8 };
    expect(await w.handler(bad as QueueJob<unknown>)).toBeUndefined();
    expect(w.ashby.requests).toHaveLength(0);
  });
});

describe('the key', () => {
  it('a sandbox connection with no key defers and alerts ONCE, and never sends', async () => {
    const w = world();
    const id = w.add(CONN_N, { mail: 'sent' });
    for (let i = 0; i < 3; i += 1) {
      expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_key_none', delaySeconds: 3600 });
      w.clock.ms += H;
    }
    expect(w.ashby.requests).toHaveLength(0);
    const alerts = w.lines.filter((l) => l.outcome === 'key_missing' && l.level === 'error');
    expect(alerts).toHaveLength(1);
    expect(w.lines.filter((l) => l.outcome === 'key_missing')).toHaveLength(3);
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).not.toBeNull();
  });

  it('an invalid key defers without sending', async () => {
    const w = world();
    w.store.connections.get(CONN_S)!.keyStatus = 'invalid';
    const id = w.add(CONN_S, { mail: 'sent' });
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_key_invalid', delaySeconds: 3600 });
    expect(w.ashby.requests).toHaveLength(0);
  });

  it('a stored key needs the sealing key; a key sealed for another connection does not open', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    delete w.env.ASHBY_PARTNER_SECRET_KEY;
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_sealing_key_missing', delaySeconds: 3600 });
    w.env.ASHBY_PARTNER_SECRET_KEY = SEAL.toString('base64');
    // The other connection's ciphertext copied onto this row.
    w.store.connections.get(CONN_S)!.sealed = w.store.connections.get(CONN_T)!.sealed;
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_auth_failed', delaySeconds: 3600 });
    expect(w.ashby.requests).toHaveLength(0);
    expect(w.lines.filter((l) => l.level === 'error')).toHaveLength(1);
  });

  it('the previous sealing key still opens a key during a rotation', async () => {
    const w = world();
    w.env.ASHBY_PARTNER_SECRET_KEY_PREVIOUS = SEAL.toString('base64');
    w.env.ASHBY_PARTNER_SECRET_KEY = Buffer.alloc(32, 12).toString('base64');
    const id = w.add(CONN_S, { mail: 'sent' });
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.updates).toHaveLength(1);
    expect(w.ashby.updates[0]!.keyFingerprint).toBe(fp(KEY_S));
  });

  it('home_env: sends with ASHBY_API_KEY, and stops while the home integration\'s write switches are off', async () => {
    const w = world();
    const id = w.add(CONN_H, { mail: 'sent' });
    for (const off of [{ ASHBY_RUNTIME_ENABLED: 'false' }, { ASHBY_INTEGRATION_ENABLED: 'false' }, { ASHBY_WEBHOOK_SECRET: 'replace_me' }, { ASHBY_WEBHOOK_SECRET: 'short' }]) {
      const saved = { ...w.env };
      Object.assign(w.env, off);
      expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_home_writes_off', delaySeconds: 3600 });
      Object.assign(w.env, saved);
    }
    expect(w.ashby.requests).toHaveLength(0);
    delete w.env.ASHBY_API_KEY;
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_home_key_missing', delaySeconds: 3600 });
    w.env.ASHBY_API_KEY = KEY_HOME;
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.updates.map((u) => [u.status, u.keyFingerprint])).toEqual([['Invitation emailed', fp(KEY_HOME)]]);
    // The first success marks the key ok (only the key that was used).
    expect(w.store.connections.get(CONN_H)!.keyStatus).toBe('ok');
  });

  it('the copied "stop all Ashby writes" rule agrees with the custom integration\'s own', () => {
    const values = {
      ASHBY_INTEGRATION_ENABLED: [undefined, 'true', 'false', 'TRUE'],
      ASHBY_WEBHOOK_SECRET: [undefined, '', 'replace_me', 'short', HOOK, 'x'.repeat(15), 'x'.repeat(16)],
      ASHBY_RUNTIME_ENABLED: [undefined, 'true', 'yes'],
      ASHBY_API_KEY: [undefined, '', 'replace_me', 'k'.repeat(15), KEY_HOME],
    };
    let checked = 0;
    for (const a of values.ASHBY_INTEGRATION_ENABLED) for (const b of values.ASHBY_WEBHOOK_SECRET)
      for (const c of values.ASHBY_RUNTIME_ENABLED) for (const d of values.ASHBY_API_KEY) {
        const e: NodeJS.ProcessEnv = {};
        if (a !== undefined) e.ASHBY_INTEGRATION_ENABLED = a;
        if (b !== undefined) e.ASHBY_WEBHOOK_SECRET = b;
        if (c !== undefined) e.ASHBY_RUNTIME_ENABLED = c;
        if (d !== undefined) e.ASHBY_API_KEY = d;
        expect(homeAshbyWritesActive(e)).toBe(isAshbyWebhookActive(loadAshbyConfig(e)) && loadAshbyRuntimeConfig(e).runtimeEnabled);
        expect(homeAshbyApiKey(e) !== null).toBe(loadAshbyRuntimeConfig(e).apiKeyConfigured);
        checked += 1;
      }
    expect(checked).toBe(4 * 7 * 3 * 5);
  });
});

describe('sending', () => {
  it('200 success records the view code, digest and time; the unchanged digest sends nothing', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.updates).toHaveLength(1);
    const a = w.store.assessments.get(id)!;
    expect(a.ashbyViewCode).toBe('invite_emailed');
    expect(a.ashbyViewDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(a.ashbySentAtMs).toBe(T0);
    expect(a.state).toBe('active');
    expect(w.store.connections.get(CONN_S)!.keyStatus).toBe('ok');
    w.clock.ms += H;
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.updates).toHaveLength(1);
    expect(w.lines.at(-1)).toEqual({ level: 'info', outcome: 'update_unchanged', view: 'invite_emailed', assessment: id.slice(0, 8) });
  });

  it('a result completes the assessment (frees the live cap)', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    score(w, id);
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.latest(id)!.status).toBe('Completed');
    expect(w.ashby.latest(id)!.resultType).toBe('numeric_score');
    expect(w.store.assessments.get(id)!.state).toBe('completed');
    expect(w.store.assessments.get(id)!.ashbyViewCode).toBe('result');
  });

  it('a result while the decision use is blocked is withheld; the release sends the result', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    score(w, id);
    const cand = w.store.candidates.get(w.store.assessments.get(id)!.candidateId)!;
    cand.decisionUseBlockedAtMs = T0;
    await w.run(id);
    expect(w.ashby.latest(id)!.status).toBe('Result under review');
    expect(w.ashby.latest(id)!.resultType).toBeNull();
    expect(w.store.assessments.get(id)!.state).toBe('active');
    cand.decisionUseBlockedAtMs = null;
    await w.run(id);
    expect(w.ashby.latest(id)!.status).toBe('Completed');
    expect(w.store.assessments.get(id)!.state).toBe('completed');
  });

  it('cancelled by Ashby sends nothing', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    Object.assign(w.store.assessments.get(id)!, { state: 'cancelled', cancelCode: 'cancelled_in_ashby' });
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.requests).toHaveLength(0);
  });

  it('re-reads after a send and sends again when the view changed meanwhile, at most three times', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    let sends = 0;
    const original = w.ashby.transport;
    w.ashby.transport = async (url, init) => {
      const r = await original(url, init);
      sends += 1;
      // Each send moves the world on: the mail's sent time changes, so the view changes.
      w.store.outbox[0]!.sentAtMs = T0 + sends * 1000;
      return r;
    };
    const handler = createHikuUpdateHandler({
      store: w.store, partnerEnabled: () => true, updatesConfig: () => loadAshbyPartnerUpdatesConfig(w.env),
      homeWritesActive: () => true, homeApiKey: () => null, alwaysActs: () => true, webOrigin: () => ORIGIN,
      client: createAshbyUpdateClient({ transport: w.ashby.transport, nodeEnv: 'test' }), now: () => new Date(w.clock.ms), log: (l) => w.lines.push(l),
    });
    const job = { id: 'j', name: HIKU_UPDATE_QUEUE, payload: { kind: 'update', assessment_id: id }, status: 'active', attempts: 1, maxAttempts: 8, priority: 0, scheduledAt: '', createdAt: '' } as QueueJob<unknown>;
    expect(await handler(job)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_still_changing', delaySeconds: 60 });
    expect(sends).toBe(3);
  });

  it('200 success:false records the failure and alerts once; the requeue backstop waits an hour', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    w.ashby.scripted.push({ status: 200, body: { success: false, errors: [{ message: `nope for ${PERSON.email}` }] } });
    w.ashby.scripted.push({ status: 200, body: { success: false, errors: [{ message: 'nope again' }] } });
    expect(await w.run(id)).toBeUndefined();
    expect(await w.run(id)).toBeUndefined();
    const rejected = w.lines.filter((l) => l.outcome === 'update_rejected');
    expect(rejected.map((l) => [l.level, l.code])).toEqual([['error', 'other'], ['warn', 'other']]);
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toBe(T0);
    expect((await w.store.requeueFailedUpdates(new Date(T0 + 30 * 60_000).toISOString(), 100)).status === 'ok'
      && w.store.jobs.length).toBe(0);
    await w.store.requeueFailedUpdates(new Date(T0 + H).toISOString(), 100);
    expect(w.store.jobs.map((j) => j.dedup)).toEqual([`ashby-partner:update:${id}`]);
    // The next success clears the mark.
    expect(await w.run(id)).toBeUndefined();
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toBeNull();
  });

  it.each([401, 403])('%i marks the key invalid (the key that was used), records the failure and ends', async (status) => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    w.ashby.scripted.push({ status, body: { success: false } });
    expect(await w.run(id)).toBeUndefined();
    expect(w.store.connections.get(CONN_S)!.keyStatus).toBe('invalid');
    expect(w.store.connections.get(CONN_T)!.keyStatus).toBe('unset');
    expect(w.lines.at(-1)).toMatchObject({ level: 'error', outcome: 'key_invalid', code: 'marked_invalid', httpStatus: status });
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toBe(T0);
    // A key the operator replaced meanwhile is not marked by an old answer.
    w.store.connections.get(CONN_S)!.keyStatus = 'unset';
    Object.assign(w.store.connections.get(CONN_S)!, stored(CONN_S, KEY_T));
    expect(await w.store.setKeyStatus(CONN_S, { source: 'stored', fingerprint: fp(KEY_S) }, 'invalid', new Date().toISOString())).toBe(false);
  });

  it('429 defers by Retry-After, bounded to 10 minutes', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    w.ashby.scripted.push({ status: 429, headers: { 'Retry-After': '30' } });
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_rate_limited', delaySeconds: 30 });
    w.ashby.scripted.push({ status: 429, headers: { 'Retry-After': '86400' } });
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_rate_limited', delaySeconds: 600 });
    w.ashby.scripted.push({ status: 429 });
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_rate_limited', delaySeconds: 60 });
    expect(w.store.assessments.get(id)!.ashbyViewCode ?? null).toBeNull();
  });

  it('5xx retries through the queue; the last attempt records the failure', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    w.ashby.scripted.push({ status: 503 });
    await expect(w.run(id, 1, 8)).rejects.toThrow('hiku_ashby_update_unavailable');
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs ?? null).toBeNull();
    w.ashby.scripted.push({ status: 500 });
    expect(await w.run(id, 8, 8)).toBeUndefined();
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toBe(T0);
    expect(w.lines.at(-1)).toMatchObject({ level: 'error', outcome: 'update_failed', code: 'retry_exhausted', httpStatus: 500 });
  });
});

describe('isolation and what leaves the process', () => {
  it('two connections never cross: each update uses its own key, every write is scoped by its connection', async () => {
    const w = world();
    const s = w.add(CONN_S, { mail: 'sent' });
    const t = w.add(CONN_T, { mail: 'sent' });
    await w.run(s);
    await w.run(t);
    expect(w.ashby.updates.map((u) => [u.assessmentId, u.keyFingerprint])).toEqual([[s, ashbyKeyFingerprint(KEY_S)], [t, ashbyKeyFingerprint(KEY_T)]]);
    for (const r of w.store.recorded) expect(r.connectionId).toBe(w.store.assessments.get(r.assessmentId)!.connectionId);
    // The view read is scoped: another connection's id never finds the row.
    expect((await w.store.readAssessmentView(CONN_T, s)).status).toBe('not_found');
    expect((await w.store.recordSent({ connectionId: CONN_T, assessmentId: s, viewCode: 'invited', viewDigest: 'a'.repeat(64), complete: true, now: new Date(T0).toISOString() })).status).toBe('not_found');
    expect(w.store.assessments.get(s)!.state).toBe('active');
  });

  it('no body carries an address, a name, a phone number, a token or a link other than the report link', async () => {
    const w = world();
    const ids = [w.add(CONN_S, { mail: 'sent' }), w.add(CONN_S, { mail: 'pending' }), w.add(CONN_H, { mail: 'sent' })];
    w.store.addBooking(w.store.assessments.get(ids[1]!)!.candidateId, w.store.assessments.get(ids[1]!)!.applicationId, { createdAtMs: T0 });
    const round = score(w, ids[2]!);
    for (const id of ids) await w.run(id);
    expect(w.ashby.updates).toHaveLength(3);
    for (const u of w.ashby.updates) {
      const text = JSON.stringify(u.body);
      for (const secret of [PERSON.name, PERSON.email, PERSON.phone, 'Zoya', 'example.org', KEY_S, KEY_HOME, '#i=', '/book']) {
        expect(text).not.toContain(secret);
      }
      for (const url of text.match(/https?:\/\/[^"]+/g) ?? []) expect(url).toBe(`${ORIGIN}/interviews/${round}`);
    }
  });

  it('every log line carries closed codes only; the key never appears in a log, an error or a line', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    w.ashby.scripted.push({ status: 503 });
    let thrown = '';
    try { await w.run(id); } catch (e) { thrown = String(e); }
    w.ashby.scripted.push({ status: 401 });
    await w.run(id);
    const n = w.add(CONN_N, { mail: 'sent' });
    await w.run(n);
    const text = JSON.stringify(w.lines) + thrown;
    for (const secret of [KEY_S, KEY_T, KEY_HOME, PERSON.name, PERSON.email, PERSON.phone, ORIGIN]) expect(text).not.toContain(secret);
    for (const l of w.lines) {
      expect(Object.keys(l).every((k) => ['level', 'outcome', 'code', 'view', 'assessment', 'httpStatus'].includes(k))).toBe(true);
      for (const v of [l.outcome, l.code, l.view]) if (v !== undefined) expect(v).toMatch(/^[a-z0-9_]{1,64}$/);
      if (l.assessment !== undefined) expect(l.assessment).toMatch(/^[0-9a-f]{8}$/);
    }
    // Through the real logger sink: one allow-listed line each.
    const written: string[] = [];
    const sink = hikuUpdateLogSink({ writer: (line) => written.push(line), clock: () => new Date(T0).toISOString() });
    for (const l of w.lines) sink(l);
    expect(written).toHaveLength(w.lines.length);
    expect(written.join('\n')).not.toContain(KEY_S);
    expect(written.every((x) => JSON.parse(x).error_category.startsWith('hiku_ashby_'))).toBe(true);
  });
});

describe('the partner runtime (S6)', () => {
  const recordingClient = () => {
    const calls: string[] = [];
    const handler: ProxyHandler<object> = {
      get: (_t, prop) => { calls.push(String(prop)); return new Proxy(() => undefined, handler); },
      apply: () => { calls.push('call'); return new Proxy(() => undefined, handler); },
    };
    return { client: new Proxy(() => undefined, handler) as never, calls };
  };

  it('is null unless the partner switch and a work switch are on; building it does no I/O', () => {
    for (const e of [{}, { ASHBY_PARTNER_ENABLED: 'true' }, { ASHBY_PARTNER_UPDATES_ENABLED: 'true' }, { ASHBY_PARTNER_ENABLED: 'false', ASHBY_PARTNER_UPDATES_ENABLED: 'true' }]) {
      const { client, calls } = recordingClient();
      expect(createAshbyPartnerRuntime({ env: () => e, client })).toBeNull();
      expect(calls).toEqual([]);
    }
    const { client, calls } = recordingClient();
    const timers: number[] = [];
    const rt = createAshbyPartnerRuntime({
      env: () => ({ ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_UPDATES_ENABLED: 'true' }), client,
      scheduler: { setTimer: (_fn, ms) => { timers.push(ms); return {}; }, clearTimer: () => undefined },
    });
    expect(rt).not.toBeNull();
    expect(calls).toEqual([]);
    expect(timers).toEqual([]);
    expect(rt!.queues).toEqual([HIKU_MAIL_QUEUE, HIKU_UPDATE_QUEUE]);
    expect(rt!.loopIntervalsMs).toEqual({ 'ashby-partner-queue': 15_000, 'ashby-partner-expire': 300_000, 'ashby-partner-reconcile': 60_000 });
  });

  it('each queue is claimed only while its own switch is on (read per poll)', () => {
    const env: NodeJS.ProcessEnv = { ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_MAIL_ENABLED: 'true' };
    const { client } = recordingClient();
    const rt = createAshbyPartnerRuntime({ env: () => env, client })!;
    const rule = () => [rt.shouldClaim(HIKU_MAIL_QUEUE), rt.shouldClaim(HIKU_UPDATE_QUEUE), rt.shouldClaim('other')];
    expect(rule()).toEqual([true, false, false]);
    env.ASHBY_PARTNER_UPDATES_ENABLED = 'true';
    expect(rule()).toEqual([true, true, false]);
    env.ASHBY_PARTNER_MAIL_ENABLED = 'false';
    expect(rule()).toEqual([false, true, false]);
    env.ASHBY_PARTNER_ENABLED = 'false';
    expect(rule()).toEqual([false, false, false]);
  });

  it('claims an update job only with updates on; the reconcile loop calls the SQL and queues nothing itself; expiry runs while either is on', async () => {
    const w = world();
    const id = w.add(CONN_S, { mail: 'sent' });
    let env: NodeJS.ProcessEnv = { ...baseEnv(), ASHBY_PARTNER_UPDATES_ENABLED: 'false', ASHBY_PARTNER_MAIL_ENABLED: 'true' };
    const clock = () => new Date(w.clock.ms).toISOString();
    const queue = new Queue(new MemoryAdapter({ clock }), { clock });
    const enqueue = vi.spyOn(queue, 'enqueue');
    const reconcile = vi.spyOn(w.store, 'reconcileBookAssessments');
    const requeue = vi.spyOn(w.store, 'requeueFailedUpdates');
    const expired: string[] = [];
    const rt = createAshbyPartnerRuntime({
      env: () => env,
      queue,
      invitationStore: {
        claimMail: async () => ({ status: 'not_found' }), settleMail: async () => ({ status: 'not_found' }),
        releaseMail: async () => ({ status: 'not_found' }),
        expireInvitations: async (now) => { expired.push(now); return { status: 'ok', closed: 0 }; },
      },
      mailStore: { readOutbox: async () => null, readRenderFacts: async () => null, countSentSince: async () => 0, isSuppressed: async () => false },
      updateStore: w.store,
      ashbyClient: createAshbyUpdateClient({ transport: w.ashby.transport, nodeEnv: 'test' }),
      now: () => new Date(w.clock.ms),
      logger: { writer: () => undefined },
      updateLog: () => undefined,
      mailLog: () => undefined,
    })!;
    await queue.enqueue(HIKU_UPDATE_QUEUE, { kind: 'update', assessment_id: id }, { maxAttempts: 8 });
    enqueue.mockClear();
    await rt.tickAll();
    expect(w.ashby.requests).toHaveLength(0);
    expect(reconcile).not.toHaveBeenCalled();
    expect(expired).toHaveLength(1);
    env = baseEnv();
    await rt.tickAll();
    await vi.waitFor(() => expect(w.ashby.updates).toHaveLength(1));
    expect(reconcile).toHaveBeenCalledWith(new Date(w.clock.ms).toISOString(), 200);
    expect(requeue).toHaveBeenCalledWith(new Date(w.clock.ms).toISOString(), 100);
    expect(expired).toHaveLength(2);
    // The loop asked SQL; it never put a job on the queue itself.
    expect(enqueue).not.toHaveBeenCalled();
    await rt.stop();
  });
});

describe('the fake caller: a full timeline against the in-memory world (scripts/ashby-partner-fake.ts)', () => {
  it('start -> mail sent -> booked -> started -> scored, then nothing new', async () => {
    const pw = partnerWorld();
    const ashby = createFakeAshby();
    const store = pw.store;
    Object.assign(store.connections.get(CONN_B)!, stored(CONN_B, KEY_S));
    const env = baseEnv();
    const handler = createHikuUpdateHandler({
      store, partnerEnabled: () => true, updatesConfig: () => loadAshbyPartnerUpdatesConfig(env), homeWritesActive: () => true,
      homeApiKey: () => null, alwaysActs: () => true, webOrigin: () => ORIGIN,
      client: createAshbyUpdateClient({ transport: ashby.transport, nodeEnv: 'test' }), now: () => new Date(pw.clock.now), log: () => undefined,
    });
    const job = (payload: Record<string, unknown>) => ({ id: 'j', name: HIKU_UPDATE_QUEUE, payload, status: 'active', attempts: 1, maxAttempts: 8, priority: 0, scheduledAt: '', createdAt: '' }) as QueueJob<unknown>;
    let bookingRound = '';
    const a = (id: string) => store.assessments.get(id)!;
    const out: string[] = [];
    const steps = await runFakeAshbyTimeline({
      ashby,
      out: (l) => out.push(l),
      world: {
        async start() {
          const res = await request(pw.app).post(`${MOUNT}/assessment.start`).set('Authorization', basicUser(pw.keyB))
            .send(startBody({ type: TYPE_B, application: '70000000-0000-4000-8000-00000000abcd' }));
          return { assessmentId: res.body.results.assessment_id, inlineStatus: res.body.results.update_request?.assessment_status?.value ?? null };
        },
        async mailSent(id) {
          const o = store.outboxOf(id)[0]!;
          Object.assign(o, { status: 'sent', sentAtMs: pw.clock.now });
          store.queueUpdate(id); // partner_mail_settle queues the update job (0166)
        },
        async booked(id) {
          pw.clock.now += 60_000;
          bookingRound = store.addBooking(a(id).candidateId, a(id).applicationId, { createdAtMs: pw.clock.now }).roundId;
        },
        async started() {
          store.rounds.get(bookingRound)!.status = 'in_progress';
        },
        async scored() {
          const r = store.rounds.get(bookingRound)!;
          Object.assign(r, { status: 'completed', attemptsCounted: 1, assessmentId: '70000000-0000-4000-8000-00000000eeee' });
          store.bookings.find((b) => b.roundId === bookingRound)!.status = 'completed';
          store.verdicts.set('70000000-0000-4000-8000-00000000eeee', { id: 'x', recommendation: 'hold', overall_score: 55, r1_outcome: 'scored', r1_valid: true, r1_runs_agree: true });
        },
        async deliver() {
          await store.reconcileBookAssessments(new Date(pw.clock.now).toISOString(), 200);
          for (const j of store.takeUpdateJobs()) await handler(job(j.payload));
        },
      },
    });
    expect(steps.map((s) => [s.step, s.ok])).toEqual([
      ['start', true], ['mail sent', true], ['booked', true], ['started', true], ['scored', true], ['nothing new', true],
    ]);
    expect(ashby.updates.map((u) => u.status)).toEqual(['Invitation emailed', 'Interview booked', 'Started', 'Completed']);
    expect(ashby.updates.every((u) => u.keyFingerprint === fp(KEY_S))).toBe(true);
    const id = steps.length > 0 ? ashby.updates[0]!.assessmentId : '';
    expect(a(id).state).toBe('completed');
    const printed = out.join('\n');
    expect(printed).not.toContain('example.com');
    expect(printed).not.toContain(KEY_S);
  });
});
