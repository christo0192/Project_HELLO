/**
 * "Call me tomorrow at eleven", said before the consent line on a call the person made, end to end (0265, 0266):
 * the real migrations in PGlite, and the real API code on top of them. The call comes in, the worker posts what it
 * posts, asks /callbacks/propose and then /callbacks/confirm (the two requests of phone.py), the line drops, every
 * sweep of the dialler runs, and the dialler takes the call at that time: its due read, its clock, its admission.
 * Nothing is mocked between the request and the database; every person, number and id is invented.
 *
 * Runs only when PHONE_E2E_PGLITE names a folder holding PGlite (CI does; a skip fails there).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createInboundCallStore } from '../integrations/plivo-callback/inbound-store.js';
import { createPlivoCallbackStore } from '../integrations/plivo-callback/stores.js';
import { dueAttemptKind, dueByClock } from '../lib/phone-runtime/due-loop.js';
import { createPhoneDueRpcReader } from '../lib/phone-runtime/due-read.js';
import { createPhoneReadStore } from '../lib/phone-screening/read-stores.js';
import { createPhoneStores } from '../lib/phone-screening/stores.js';
import { createPhoneWorkerRouter } from '../routes/phone-worker.js';
import { PGLITE_BOOTSTRAP } from './support/pglite-bootstrap.js';

const PGLITE_DIR = process.env.PHONE_E2E_PGLITE;
const SUPABASE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../supabase');
const SECRET = 'phone-worker-secret-0123456789abcdefghij';

type Row = Record<string, unknown>;
type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>; exec: (sql: string) => Promise<unknown>; close: () => Promise<void> };
const stripPsql = (sql: string): string => sql.split('\n').filter((l) => !/^\s*\\/.test(l)).join('\n');

/** The service-role client's calls these modules make, over PGlite; rows come back as JSON, as PostgREST sends them. */
function clientOver(db: Db): SupabaseClient {
  const answer = async (sql: string, params: unknown[]) => {
    try {
      return { data: (await db.query(sql, params)).rows[0]?.r ?? null, error: null };
    } catch (e) {
      return { data: null, error: { message: (e as Error).message } };
    }
  };
  const sets = new Map<string, boolean>();
  return {
    async rpc(fn: string, args: Row) {
      if (!sets.has(fn)) {
        const r = await db.query(`select bool_or(proretset) as r from pg_proc where proname = $1 and pronamespace = 'screening_v2'::regnamespace`, [fn]);
        sets.set(fn, r.rows[0]?.r === true);
      }
      const keys = Object.keys(args);
      const isJson = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
      const list = keys.map((k, i) => `${k} => $${i + 1}${isJson(args[k]) ? '::jsonb' : ''}`).join(', ');
      const params = keys.map((k) => (isJson(args[k]) ? JSON.stringify(args[k]) : args[k]));
      return answer(sets.get(fn)
        ? `select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) as r from screening_v2.${fn}(${list}) q`
        : `select to_jsonb(screening_v2.${fn}(${list})) as r`, params);
    },
    from(table: string) {
      let columns = '*'; let order = ''; let limit = ''; let single = false;
      const where: string[] = []; const params: unknown[] = [];
      const add = (sql: (n: string) => string) => (column: string, value: unknown) => {
        params.push(value); where.push(sql(`$${params.length}`).replace('@', column)); return q;
      };
      const q = {
        select: (c: string) => { columns = c; return q; },
        eq: add((n) => `@::text = ${n}::text`),
        in: (column: string, values: readonly string[]) => add((n) => `@::text = any(${n}::text[])`)(column, [...values]),
        gte: add((n) => `@ >= ${n}::timestamptz`),
        lt: add((n) => `@ < ${n}::timestamptz`),
        order: (c: string, o: { ascending: boolean }) => { order = ` order by ${c} ${o.ascending ? 'asc' : 'desc'}`; return q; },
        limit: (n: number) => { limit = ` limit ${n}`; return q; },
        maybeSingle: () => { single = true; return q; },
        then: (done: (v: unknown) => unknown, fail: (e: unknown) => unknown) => answer(
          `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as r from (select ${columns} from screening_v2.${table}`
          + `${where.length ? ` where ${where.join(' and ')}` : ''}${order}${limit}) t`, params,
        ).then((a) => (single && a.error === null ? { data: (a.data as Row[])[0] ?? null, error: null } : a)).then(done, fail),
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

const at = (day: number, secs = 0): Date => new Date(Date.parse('2026-12-07T05:30:00Z') + day * 86_400_000 + secs * 1000); // day 0: Monday, 11:00 IST

describe.skipIf(!PGLITE_DIR)('a caller’s own time, from the call to the booked call', () => {
  let db: Db;
  let app: express.Express;
  let client: SupabaseClient;
  let now = at(0);
  const saved = process.env.WORKER_CONTEXT_SECRET;
  const one = async (sql: string, params: unknown[] = []): Promise<Row> => (await db.query(sql, params)).rows[0] ?? {};

  beforeAll(async () => {
    process.env.WORKER_CONTEXT_SECRET = SECRET;
    const base = path.join(PGLITE_DIR!, 'node_modules', '@electric-sql', 'pglite', 'dist');
    const load = async (file: string) => import(pathToFileURL(path.join(base, file)).href);
    const [{ PGlite }, { pgcrypto }, { pg_trgm }, { unaccent }] = await Promise.all(
      ['index.js', 'contrib/pgcrypto.js', 'contrib/pg_trgm.js', 'contrib/unaccent.js'].map(load));
    db = new PGlite({ extensions: { pgcrypto, pg_trgm, unaccent } }) as Db;
    await db.exec(PGLITE_BOOTSTRAP);
    const dir = path.join(SUPABASE, 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(stripPsql(readFileSync(path.join(dir, f), 'utf8')));
    // The people and prior states of the SQL assertions: everything before their first section.
    const fixtures = readFileSync(path.join(SUPABASE, 'tests', 'm065_pr1b_assert.sql'), 'utf8');
    await db.exec(stripPsql(fixtures.slice(0, fixtures.indexOf('\n-- ═══ H. '))).replace(/^begin;$/m, ''));

    client = clientOver(db);
    const read = createPhoneReadStore(client);
    app = express();
    app.use(express.json());
    app.use('/api/internal/phone', createPhoneWorkerRouter({
      stores: createPhoneStores(client), readStore: read,
      // As phoneWorkerRouter wires it.
      resolveEngagement: async (attemptId: string) => {
        const c = await read.getAttemptContext({ attemptId });
        return c === null ? null
          : { engagementId: c.engagementId, engagementState: c.engagementState, version: c.engagementVersion, sessionId: c.sessionId ?? undefined };
      },
      configSource: { PHONE_SCREENING_ENABLED: 'true' } as NodeJS.ProcessEnv,
      now: () => now,
    }));
  }, 900_000);
  afterAll(async () => {
    if (saved === undefined) delete process.env.WORKER_CONTEXT_SECRET; else process.env.WORKER_CONTEXT_SECRET = saved;
    await db?.close();
  });
  beforeEach(async () => { await db.exec('begin'); });
  afterEach(async () => { await db.exec('rollback'); });

  const post = async (route: string, body: Row): Promise<Row> => {
    const res = await request(app).post(`/api/internal/phone${route}`).set('Authorization', `Bearer ${SECRET}`).send(body);
    expect(res.status, `${route} ${JSON.stringify(res.body)}`).toBe(200);
    return res.body as Row;
  };
  /** A person with our wait until `wait`, in prior state `prior`. */
  const person = async (prior: string, n: number, wait: Date): Promise<string> => {
    const { id } = await one('select _m065.prior($1, $2) as id', [prior, n]);
    await db.query('update screening_v2.phone_engagements set next_eligible_at = $2 where id = $1', [id, wait]);
    return id as string;
  };
  /** The person rings us and the bot answers, up to its first words. */
  const ringsUs = async (n: number): Promise<{ call: string; attempt: string; engagement: string }> => {
    now = at(0);
    const { call, phone, line } = (await one('select _m065.cu($1) as call, _m065.phone($2) as phone, _m065.phone(999999) as line', [`e2e${n}`, n])) as Record<string, string>;
    const calls = createInboundCallStore(client);
    const a = await calls.answer({
      callUuid: call, from: phone, to: line, now, honourHalt: false, audience: 'all', allowDigests: [], unknownClips: false, infoCalls: false,
    });
    if (a.kind !== 'bot') throw new Error(`the call went to ${JSON.stringify(a)}`);
    // The interview's session, as the bridge puts it on the call before the bot speaks: the one a dropped call left, or a new one.
    const session = a.existingSessionId ?? (await one(
      `insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, external_call_id, status, phone_engagement_id, created_at)
       values ($1, $2, 'live', 'livekit', $3, 'created', $4, $5) returning id`,
      [a.candidateId, a.roleId, `phone-m065-e2e-${n}`, a.engagementId, at(0)])).id as string;
    if (a.existingSessionId === null) await db.query(`update screening_v2.call_sessions set status = 'waiting', waiting_at = $2 where id = $1`, [session, at(0)]);
    expect(await calls.setSession(call!, session)).toBe(true);
    expect(await calls.markBarrier(call!, at(0, 3))).toBe(true);
    now = at(0, 5);
    for (const event_type of ['call.answered', 'classify.human']) {
      expect(await post('/events', { attempt_id: a.attemptId, event_type })).toMatchObject({ ok: true, status: 'applied' });
    }
    now = at(0, 40);
    return { call: call!, attempt: a.attemptId, engagement: a.engagementId };
  };
  /** What the worker does with a named time: propose, and confirm only what was found valid. */
  const asksFor = async (attempt: string, when: Date): Promise<{ propose: Row; confirm: Row | null }> => {
    const body = { attempt_id: attempt, starts_at: when.toISOString() };
    const propose = await post('/callbacks/propose', body);
    return { propose, confirm: propose.ok === true ? await post('/callbacks/confirm', body) : null };
  };
  /** The line drops, the bridge ends, and the dialler's sweeps run a minute later and the next morning. */
  const hangsUp = async (c: { call: string; attempt: string }): Promise<void> => {
    const stores = createPhoneStores(client);
    await stores.applyEvent({ source: 'livekit_webhook', eventType: 'sip.participant_left', attemptId: c.attempt, providerEventId: `m065-e2e-${c.attempt}`, now: at(0, 50) });
    await createInboundCallStore(client).markBridged(c.call);
    await createPlivoCallbackStore(client).hangup({ callUuid: c.call, billSeconds: 45, now: at(0, 52) });
    for (const t of [at(0, 110), at(1, -1800)]) {
      await stores.reclaimAttemptLeases({ now: t });
      await stores.sweepOrphanSessions({ now: t });
      await stores.sweepStrandedSessions({ now: t });
      await stores.sweepSameDayRetry({ now: t });
      await stores.sweepDayRolled({ now: t });
      await stores.expireAppointments({ now: t });
    }
  };
  /** The row the dialler's read offers at one moment and its clock lets through. */
  const dueRow = async (engagement: string, t: Date) => (await createPhoneDueRpcReader(client).listDialableDue({
    nowIso: t.toISOString(), limit: 50, reconnectBackoffSeconds: 60, onlyEngagementId: engagement,
  })).find((r) => r.engagementId === engagement && dueByClock(r, t, 60));
  /** The dialler at one moment: whether it has the row, and what admission says. */
  const dialler = async (engagement: string, t: Date): Promise<{ offered: boolean; admission: string }> => {
    const row = await dueRow(engagement, t);
    const kind = row === undefined ? 'scheduled' : dueAttemptKind(row)!;
    const { status } = await createPhoneStores(client).admitAttempt({ engagementId: engagement, kind, leaseOwner: 'm065-e2e', leaseSeconds: 180, now: t });
    return { offered: row !== undefined, admission: status };
  };

  it.each([
    ['a first call', 'E', at(1, 5 * 3600)], ['a retry', 'A', at(1, 5 * 3600)], ['a reconnect', 'R', at(2)],
    ['a first call, held until 2099', 'E', new Date('2099-01-01T05:30:00Z')],
  ] as const)('waiting for %s: "tomorrow at eleven" is booked and the dialler takes it at eleven', async (_name, prior, wait) => {
    const engagement = await person(prior, 801, wait);
    const call = await ringsUs(801);
    expect(call.engagement).toBe(engagement);
    const said = await asksFor(call.attempt, at(1));
    expect(said.propose).toMatchObject({ ok: true, status: 'proposal_valid', ist_time: '11:00' });
    expect(said.confirm).toMatchObject({ ok: true, status: 'ok' });
    await hangsUp(call);
    expect(await dialler(engagement, at(1, -1))).toEqual({ offered: false, admission: 'not_yet_eligible' });
    expect(await dialler(engagement, at(1))).toEqual({ offered: true, admission: 'ok' });
    const slot = await one(`select status from screening_v2.phone_appointments where engagement_id = $1`, [engagement]);
    expect(slot.status).toBe('fulfilled');
  });

  it('named after the consent line: the same', async () => {
    const engagement = await person('E', 804, at(2));
    const call = await ringsUs(804);
    expect(await post('/events', { attempt_id: call.attempt, event_type: 'disclosure.delivered' })).toMatchObject({ ok: true, status: 'applied' });
    expect((await asksFor(call.attempt, at(1))).confirm).toMatchObject({ ok: true, status: 'ok' });
    await hangsUp(call);
    // The consent line has already ended our wait (0257), so it is the read that keeps the call for its time.
    expect(await dueRow(engagement, at(1, -1))).toBeUndefined();
    expect(await dialler(engagement, at(1))).toEqual({ offered: true, admission: 'ok' });
  });

  it('a call we placed keeps our wait: the time is refused where it was before', async () => {
    const engagement = await person('E', 802, at(-1));
    const { id: attempt } = await one(`select _m065.dial($1, 'initial', $2) as id`, [engagement, at(0)]);
    now = at(0, 9);
    expect(await post('/events', { attempt_id: attempt, event_type: 'call.answered' })).toMatchObject({ ok: true });
    await db.query('update screening_v2.phone_engagements set next_eligible_at = $2 where id = $1', [engagement, at(2)]);
    now = at(0, 40);
    const said = await asksFor(attempt as string, at(1));
    expect(said.propose).toMatchObject({ ok: true });
    expect(said.confirm).toEqual({ ok: false, status: 'slot_not_yet_eligible' });
    const e = await one('select next_eligible_at = $2 as kept from screening_v2.phone_engagements where id = $1', [engagement, at(2)]);
    expect(e.kept).toBe(true);
  });

  it('later today stays refused on a call the person made, and tomorrow still works on the same call', async () => {
    const engagement = await person('E', 803, at(2));
    const call = await ringsUs(803);
    const today = await asksFor(call.attempt, at(0, 6 * 3600));
    expect((today.confirm ?? today.propose).status).toBe('slot_not_yet_eligible');
    expect((await asksFor(call.attempt, at(1))).confirm).toMatchObject({ ok: true, status: 'ok' });
    await hangsUp(call);
    expect(await dialler(engagement, at(1))).toEqual({ offered: true, admission: 'ok' });
  });
});
