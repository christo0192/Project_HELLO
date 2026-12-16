/**
 * M042 part A: the operator CLI (scripts/ashby-partner-admin.ts) and the fake Ashby caller
 * (scripts/ashby-partner-fake.ts).
 *
 * CLI: a new key is printed once and only after its audit row exists (an audit failure revokes
 * it unseen); only the key id and digest are stored; the India attestation needs the explicit
 * flag and records who set it; a revoked connection revokes its keys and stays revoked; add-type
 * uses the sales_r1 role; errors never echo a database message; `list` never selects the digest.
 * Fake: the full list -> start -> (an outbox row and a mail job exist) -> replay -> 409 -> cancel ->
 * cancel run against the router on a real local HTTP server, for a non-home connection (a new
 * partner candidate) and for the home connection (the imported candidate is adopted), with neither
 * shape of Basic auth printing the key; a dark API, or the mail switched off, fails it.
 */
import type { AddressInfo } from 'node:net';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CALL_NOW_TYPE_ALREADY_ACTIVE,
  CALL_NOW_TYPE_NAME,
  PHONE_TYPE_ALREADY_ACTIVE,
  createSupabaseAdminStore,
  runAshbyPartnerAdmin,
  type AdminAudit,
  type AdminStore,
} from '../../scripts/ashby-partner-admin.js';
import { runFakeAshby } from '../../scripts/ashby-partner-fake.js';
import { hashPartnerSecret, parsePartnerApiKey } from '../integrations/ashby-partner/keys.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { appId, partnerWorld, type PartnerWorld } from './support/ashby-partner-world.js';

const CONN = '6b000000-0000-4000-8000-000000000001';
const ACTOR = '6b000000-0000-4000-8000-0000000000a1';
const SERVICE = '6b000000-0000-4000-8000-0000000000a2';
const ROLE = '6b000000-0000-4000-8000-0000000000a3';

function fakeAdmin() {
  const calls: Array<[string, unknown[]]> = [];
  const state = {
    status: 'sandbox' as string | null,
    keys: [] as Array<{ keyId: string; secretSha256: string; status: string }>,
    failInsert: false,
    isHome: false,
    /** 0213's one-active-phone-type index already holds a row for this connection. */
    phoneTypeTaken: false,
  };
  const rec = (name: string, ...args: unknown[]) => calls.push([name, args]);
  const store: AdminStore = {
    async createConnection(input) { rec('createConnection', input); return CONN; },
    async connectionStatus(id) { rec('connectionStatus', id); return id === CONN ? (state.status as never) : null; },
    async setProducts(id, products) { rec('setProducts', id, products); return id === CONN; },
    async insertKey(id, key) {
      rec('insertKey', id, key);
      if (state.failInsert) throw new Error('duplicate key value violates unique constraint "uq_partner_api_keys_key_id" DETAIL: secret');
      state.keys.push({ keyId: key.keyId, secretSha256: key.secretSha256, status: 'active' });
    },
    async revokeKey(keyId) {
      rec('revokeKey', keyId);
      const k = state.keys.find((x) => x.keyId === keyId && x.status === 'active');
      if (!k) return null;
      k.status = 'revoked';
      return CONN;
    },
    async revokeAllKeys(id) {
      rec('revokeAllKeys', id);
      const live = state.keys.filter((k) => k.status === 'active');
      live.forEach((k) => { k.status = 'revoked'; });
      return live.length;
    },
    async salesR1RoleId() { rec('salesR1RoleId'); return ROLE; },
    async insertType(input) { rec('insertType', input); return '6b000000-0000-4000-8000-0000000000b1'; },
    async insertPhoneType(input) {
      rec('insertPhoneType', input);
      return state.phoneTypeTaken ? { status: 'already_active' } : { status: 'ok', id: '6b000000-0000-4000-8000-0000000000b2' };
    },
    async connectionIsHome(id) { rec('connectionIsHome', id); return id === CONN ? state.isHome : null; },
    async setAttestation(id, attested, actor, now) { rec('setAttestation', id, attested, actor, now); return id === CONN; },
    async setStatus(id, status) { rec('setStatus', id, status); state.status = status; return id === CONN; },
    async setMaxLive(id, maxLive, now) { rec('setMaxLive', id, maxLive, now); return id === CONN; },
    async list() { rec('list'); return { connections: [] }; },
  };
  const audits: Array<{ actor: string; command: string; event: string; metadata: Record<string, unknown> }> = [];
  const auditState = { fail: false };
  const audit: AdminAudit = async (actor, command, event, metadata) => {
    if (auditState.fail) throw new Error('audit sink down');
    audits.push({ actor, command, event, metadata });
  };
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: string[]) => runAshbyPartnerAdmin(argv, {
    store, audit, out: (l) => out.push(l), err: (l) => err.push(l), now: () => new Date('2026-12-08T06:00:00Z'),
  });
  return { calls, state, audits, auditState, out, err, run };
}

describe('ashby-partner-admin', () => {
  it('create-connection starts in sandbox with no products, cap 20, and is audited', async () => {
    const a = fakeAdmin();
    expect(await a.run(['create-connection', '--label', 'Example customer', '--service-user', SERVICE, '--actor', ACTOR])).toBe(0);
    expect(a.calls[0]).toEqual(['createConnection', [{ label: 'Example customer', serviceUserId: SERVICE, dailyStartCap: 20, isHome: false }]]);
    expect(a.audits).toEqual([{ actor: ACTOR, command: 'create-connection', event: 'resource.create', metadata: { resource: 'partner_connection', connection_id: CONN, status: 'sandbox', daily_start_cap: 20 } }]);
    expect(await a.run(['create-connection', '--label', 'x', '--service-user', SERVICE, '--actor', ACTOR, '--daily-cap', '501'])).toBe(2);
  });

  it('create-key prints the key exactly once, after its audit row; only the id and digest are stored', async () => {
    const a = fakeAdmin();
    expect(await a.run(['create-key', '--connection', CONN, '--actor', ACTOR])).toBe(0);
    const keyLines = a.out.filter((l) => l.startsWith('hlp_'));
    expect(keyLines).toHaveLength(1);
    const parsed = parsePartnerApiKey(keyLines[0]!)!;
    expect(a.state.keys).toEqual([{ keyId: parsed.keyId, secretSha256: hashPartnerSecret(parsed.secret), status: 'active' }]);
    const stored = JSON.stringify(a.calls);
    expect(stored).not.toContain(parsed.secret);
    expect(JSON.stringify(a.audits)).not.toContain(parsed.secret);
    expect(a.audits[0]).toMatchObject({ event: 'resource.create', metadata: { resource: 'partner_api_key', connection_id: CONN, key_id: parsed.keyId } });
    // list output never repeats it
    await a.run(['list']);
    expect(a.out.filter((l) => l.includes(parsed.secret))).toHaveLength(1);
  });

  it('an audit failure revokes the new key and never shows it', async () => {
    const a = fakeAdmin();
    a.auditState.fail = true;
    expect(await a.run(['create-key', '--connection', CONN, '--actor', ACTOR])).toBe(1);
    expect(a.out.join('\n')).not.toMatch(/hlp_/);
    expect(a.state.keys[0]!.status).toBe('revoked');
  });

  it('a database error is a generic message, never the database text', async () => {
    const a = fakeAdmin();
    a.state.failInsert = true;
    expect(await a.run(['rotate-key', '--connection', CONN, '--actor', ACTOR])).toBe(1);
    expect(a.err.join('\n')).not.toMatch(/unique|DETAIL|uq_partner/);
    expect(a.out).toEqual([]);
  });

  it('a revoked connection gets no new key', async () => {
    const a = fakeAdmin();
    a.state.status = 'revoked';
    expect(await a.run(['create-key', '--connection', CONN, '--actor', ACTOR])).toBe(2);
    expect(a.calls.map((c) => c[0])).not.toContain('insertKey');
  });

  it('the India attestation needs the explicit flag and records who set it', async () => {
    const a = fakeAdmin();
    expect(await a.run(['set-india-attestation', '--connection', CONN, '--attested', 'yes', '--actor', ACTOR])).toBe(2);
    expect(a.calls.map((c) => c[0])).not.toContain('setAttestation');
    expect(await a.run(['set-india-attestation', '--connection', CONN, '--attested', 'yes', '--actor', ACTOR, '--confirm-candidates-are-in-india'])).toBe(0);
    expect(a.calls.find((c) => c[0] === 'setAttestation')![1]).toEqual([CONN, true, ACTOR, '2026-12-08T06:00:00.000Z']);
    expect(a.audits.at(-1)).toEqual({
      actor: ACTOR, command: 'set-india-attestation', event: 'resource.update',
      metadata: { resource: 'partner_connection', connection_id: CONN, india_location_attested: true, attested_by: ACTOR },
    });
    expect(await a.run(['set-india-attestation', '--connection', CONN, '--attested', 'no', '--actor', ACTOR])).toBe(0);
    expect(a.audits.at(-1)!.metadata.india_location_attested).toBe(false);
  });

  it('set-status revoked revokes every key and is final', async () => {
    const a = fakeAdmin();
    await a.run(['create-key', '--connection', CONN, '--actor', ACTOR]);
    expect(await a.run(['set-status', '--connection', CONN, '--status', 'revoked', '--actor', ACTOR])).toBe(0);
    expect(a.state.keys.every((k) => k.status === 'revoked')).toBe(true);
    expect(a.audits.at(-1)!.metadata).toMatchObject({ status: 'revoked', previous_status: 'sandbox', keys_revoked: 1 });
    expect(await a.run(['set-status', '--connection', CONN, '--status', 'active', '--actor', ACTOR])).toBe(2);
  });

  it('revoke-key, set-products and add-type', async () => {
    const a = fakeAdmin();
    await a.run(['create-key', '--connection', CONN, '--actor', ACTOR]);
    const keyId = a.state.keys[0]!.keyId;
    expect(await a.run(['revoke-key', '--key-id', keyId, '--actor', ACTOR])).toBe(0);
    expect(a.audits.at(-1)!.metadata).toEqual({ resource: 'partner_api_key', connection_id: CONN, key_id: keyId, status: 'revoked' });
    expect(await a.run(['revoke-key', '--key-id', keyId, '--actor', ACTOR])).toBe(2);
    // Christy's phone screening exists since 0213: r1, phone, both, or none; nothing else.
    expect(await a.run(['set-products', '--connection', CONN, '--products', 'phone', '--actor', ACTOR])).toBe(0);
    expect(a.calls.filter((c) => c[0] === 'setProducts').at(-1)![1]).toEqual([CONN, ['phone']]);
    expect(await a.run(['set-products', '--connection', CONN, '--products', 'r1,phone', '--actor', ACTOR])).toBe(0);
    expect(a.calls.filter((c) => c[0] === 'setProducts').at(-1)![1]).toEqual([CONN, ['r1', 'phone']]);
    expect(a.audits.at(-1)!.metadata).toEqual({ resource: 'partner_connection', connection_id: CONN, products: 'r1,phone' });
    expect(await a.run(['set-products', '--connection', CONN, '--products', 'none', '--actor', ACTOR])).toBe(0);
    expect(a.calls.filter((c) => c[0] === 'setProducts').at(-1)![1]).toEqual([CONN, []]);
    const setCalls = a.calls.filter((c) => c[0] === 'setProducts').length;
    expect(await a.run(['set-products', '--connection', CONN, '--products', 'r1,meet', '--actor', ACTOR])).toBe(2);
    expect(await a.run(['set-products', '--connection', CONN, '--products', 'PHONE', '--actor', ACTOR])).toBe(2);
    expect(a.calls.filter((c) => c[0] === 'setProducts')).toHaveLength(setCalls);
    expect(await a.run(['set-products', '--connection', CONN, '--products', 'r1', '--actor', ACTOR])).toBe(0);
    expect(await a.run(['add-type', '--connection', CONN, '--name', 'AI Sales Mock Call Interview (20 min)', '--actor', ACTOR])).toBe(0);
    expect(a.calls.find((c) => c[0] === 'insertType')![1]).toEqual([{ connectionId: CONN, roleId: ROLE, name: 'AI Sales Mock Call Interview (20 min)', description: null }]);
    expect(await a.run(['nonsense'])).toBe(2);
    expect(await a.run(['add-type', '--connection', 'not-a-uuid', '--name', 'x', '--actor', ACTOR])).toBe(2);
  });

  it('add-type --product phone: home connection only, no role, a default name and a plain description', async () => {
    const a = fakeAdmin();
    // Not the home connection: refused before any insert.
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--actor', ACTOR])).toBe(2);
    expect(a.err.at(-1)).toContain('home connection only');
    expect(a.calls.map((c) => c[0])).not.toContain('insertPhoneType');
    // No such connection.
    expect(await a.run(['add-type', '--connection', '6b000000-0000-4000-8000-0000000000ff', '--product', 'phone', '--actor', ACTOR])).toBe(2);
    // A product this build does not know.
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'meet', '--actor', ACTOR])).toBe(2);
    a.state.isHome = true;
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--actor', ACTOR])).toBe(0);
    const input = a.calls.find((c) => c[0] === 'insertPhoneType')![1][0] as { connectionId: string; name: string; description: string };
    expect(input.connectionId).toBe(CONN);
    expect(input.name).toBe('AI phone screening (Christy)');
    expect(input.description).toContain('does not place a call');
    expect(input.description).not.toMatch(/role-?play|\u2014/i);
    expect(input.description).not.toContain('\u2014');
    // The phone type never reads or uses the sales_r1 role.
    expect(a.calls.map((c) => c[0])).not.toContain('salesR1RoleId');
    expect(a.calls.map((c) => c[0])).not.toContain('insertType');
    expect(a.audits.at(-1)!.metadata).toEqual({
      resource: 'partner_assessment_type', connection_id: CONN, type_id: '6b000000-0000-4000-8000-0000000000b2', product: 'phone',
    });
    expect(a.out.join('\n')).toContain('(phone) added');
    // A name given is used.
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--name', 'Christy call', '--actor', ACTOR])).toBe(0);
    expect((a.calls.filter((c) => c[0] === 'insertPhoneType').at(-1)![1][0] as { name: string }).name).toBe('Christy call');
  });

  it('add-type --product phone a second time: one plain line, no usage dump, no database text, nothing audited (R-E)', async () => {
    const a = fakeAdmin();
    a.state.isHome = true;
    a.state.phoneTypeTaken = true;
    const audited = a.audits.length;
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--actor', ACTOR])).toBe(1);
    expect(a.err).toEqual([PHONE_TYPE_ALREADY_ACTIVE]);
    expect(PHONE_TYPE_ALREADY_ACTIVE).toBe('this connection already has an active phone assessment type; only one is allowed, so nothing was added');
    expect(a.audits).toHaveLength(audited);
    expect(a.out.join('\n')).not.toContain('added to connection');
  });

  it('add-type --product phone --call-now: the "Call now (Christy)" type (0214, N13)', async () => {
    const a = fakeAdmin();
    a.state.isHome = true;
    // --call-now is for the phone product only, and takes no value.
    expect(await a.run(['add-type', '--connection', CONN, '--name', 'x', '--call-now', '--actor', ACTOR])).toBe(2);
    expect(a.err).toContain('--call-now needs --product phone');
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--call-now', 'yes', '--actor', ACTOR])).toBe(2);
    expect(a.calls.map((c) => c[0])).not.toContain('insertPhoneType');
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--call-now', '--actor', ACTOR])).toBe(0);
    const input = a.calls.find((c) => c[0] === 'insertPhoneType')![1][0] as { name: string; description: string; callNow?: boolean };
    expect(input.name).toBe(CALL_NOW_TYPE_NAME);
    expect(CALL_NOW_TYPE_NAME).toBe('Call now (Christy)');
    expect(input.callNow).toBe(true);
    expect(input.description).not.toMatch(/role-?play|\u2014/i);
    expect(a.audits.at(-1)!.metadata).toMatchObject({ product: 'phone', call_now: true });
    expect(a.out.join('\n')).toContain('ASHBY_PARTNER_CALL_NOW_ENABLED');
    // The ordinary phone type is unchanged: no callNow key at all.
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--actor', ACTOR])).toBe(0);
    expect(a.calls.filter((c) => c[0] === 'insertPhoneType').at(-1)![1][0]).not.toHaveProperty('callNow');
    // A second active Call now type: its own plain line.
    a.state.phoneTypeTaken = true;
    a.err.length = 0;
    expect(await a.run(['add-type', '--connection', CONN, '--product', 'phone', '--call-now', '--actor', ACTOR])).toBe(1);
    expect(a.err).toEqual([CALL_NOW_TYPE_ALREADY_ACTIVE]);
  });

  it('the Supabase adapter writes call_now only for a Call now type', async () => {
    const inserted: unknown[] = [];
    const store = createSupabaseAdminStore({
      from: () => ({ insert: (row: unknown) => { inserted.push(row); return { select: () => ({ single: async () => ({ data: { id: 'x' }, error: null }) }) }; } }),
    } as unknown as SupabaseClient);
    await store.insertPhoneType({ connectionId: CONN, name: 'n', description: 'd' });
    await store.insertPhoneType({ connectionId: CONN, name: 'n', description: 'd', callNow: true });
    expect(inserted[0]).not.toHaveProperty('call_now');
    expect(inserted[1]).toMatchObject({ product: 'phone', call_now: true });
  });

  it('the Supabase adapter reads 23505 (the unique index) as already_active; any other error stays a fixed failure', async () => {
    const insertWith = (answer: { data: unknown; error: unknown }) => createSupabaseAdminStore({
      from: () => ({ insert: () => ({ select: () => ({ single: async () => answer }) }) }),
    } as unknown as SupabaseClient).insertPhoneType({ connectionId: CONN, name: 'x', description: 'y' });
    expect(await insertWith({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_x" DETAIL: secret' } }))
      .toEqual({ status: 'already_active' });
    expect(await insertWith({ data: { id: 'abc' }, error: null })).toEqual({ status: 'ok', id: 'abc' });
    await expect(insertWith({ data: null, error: { code: '23503', message: 'fk DETAIL: secret' } })).rejects.toThrow(/^insert_type_failed$/);
  });

  it('set-live-cap sets 1 to 200 and is audited like the other connection changes', async () => {
    const a = fakeAdmin();
    expect(await a.run(['set-live-cap', '--connection', CONN, '--max-live', '0', '--actor', ACTOR])).toBe(2);
    expect(await a.run(['set-live-cap', '--connection', CONN, '--max-live', '201', '--actor', ACTOR])).toBe(2);
    expect(await a.run(['set-live-cap', '--connection', CONN, '--max-live', '3'])).toBe(2);
    expect(a.calls.map((c) => c[0])).not.toContain('setMaxLive');
    expect(await a.run(['set-live-cap', '--connection', CONN, '--max-live', '3', '--actor', ACTOR])).toBe(0);
    expect(a.calls.find((c) => c[0] === 'setMaxLive')![1]).toEqual([CONN, 3, '2026-12-08T06:00:00.000Z']);
    expect(a.audits.at(-1)).toEqual({
      actor: ACTOR, command: 'set-live-cap', event: 'resource.update',
      metadata: { resource: 'partner_connection', connection_id: CONN, max_live_assessments: 3 },
    });
  });

  it('the Supabase adapter\'s list never selects the secret digest', async () => {
    const selected: string[] = [];
    const builder = (cols: string) => {
      selected.push(cols);
      const q: any = { eq: () => q, then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }) };
      return q;
    };
    const client = { from: () => ({ select: builder }) } as never;
    await createSupabaseAdminStore(client).list(CONN);
    expect(selected).toHaveLength(3);
    expect(selected.join(',')).not.toContain('secret');
  });
});

describe('ashby-partner-fake against the router on a local server', () => {
  let server: import('node:http').Server | undefined;
  beforeEach(() => setRateLimitStore(new MemoryRateLimitStore()));
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    server = undefined;
  });

  async function serve(enabled: boolean) {
    const w = partnerWorld();
    w.env.enabled = enabled;
    server = w.app.listen(0, '127.0.0.1');
    await new Promise((r) => server!.once('listening', r));
    return { w, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  const probe = (w: PartnerWorld) => async (id: string) => ({
    outbox: w.store.outboxOf(id).length,
    mailJobs: w.store.mailJobsOf(id).length,
  });
  const FULL_RUN = [
    ['list', 200, true],
    ['start', 200, true],
    ['invitation queued', 200, true],
    ['start again (same body)', 200, true],
    ['start again (changed body)', 409, true],
    ['cancel', 200, true],
    ['cancel again', 200, true],
  ];

  it.each([false, true])('a non-home connection: list, start, queued, replay, 409, cancel, cancel (password shape: %s)', async (passwordShape) => {
    const { w, base } = await serve(true);
    const out: string[] = [];
    const steps = await runFakeAshby({
      base, key: w.keyA, passwordShape, probe: probe(w), fetch: (u, i) => fetch(u, i), out: (l) => out.push(l), runId: 'run1',
    });
    expect(steps.map((s) => [s.step, s.status, s.ok])).toEqual(FULL_RUN);
    expect(out.join('\n')).not.toContain(w.keyA);
    // The secret is base64url and may itself hold or start with '_', so it is parsed, never split.
    expect(out.join('\n')).not.toContain(parsePartnerApiKey(w.keyA)!.secret);
    expect(out.join('\n')).not.toContain('example.com');
    expect(w.store.candidates.size).toBe(1);
    expect([...w.store.assessments.values()]).toEqual([
      expect.objectContaining({ origin: 'partner', channel: 'book', state: 'cancelled', cancelCode: 'cancelled_in_ashby' }),
    ]);
    expect(w.store.outbox).toHaveLength(1);
    expect(w.store.jobs).toHaveLength(1);
  });

  it('the home connection: an imported application, the candidate adopted, the same run', async () => {
    const { w, base } = await serve(true);
    const cand = w.store.addHomeApplicant(appId(7), 'home-7@example.com');
    const before = w.store.candidates.size;
    const steps = await runFakeAshby({
      base, key: w.keyH, applicationId: appId(7), probe: probe(w), fetch: (u, i) => fetch(u, i), out: () => undefined, runId: 'run2',
    });
    expect(steps.map((s) => [s.step, s.status, s.ok])).toEqual(FULL_RUN);
    expect(w.store.candidates.size).toBe(before);
    expect([...w.store.assessments.values()]).toEqual([expect.objectContaining({ origin: 'home_link', candidateId: cand, state: 'cancelled' })]);
  });

  it('the home connection without an imported application stops at the start', async () => {
    const { w, base } = await serve(true);
    const steps = await runFakeAshby({ base, key: w.keyH, fetch: (u, i) => fetch(u, i), out: () => undefined });
    expect(steps.map((s) => [s.step, s.status, s.ok])).toEqual([['list', 200, true], ['start', 422, false]]);
    expect(steps[1]!.detail).toContain('HIKU has not received this application yet');
  });

  it('with the invitation mail switched off the start fails with mail_unavailable and nothing is written', async () => {
    const { w, base } = await serve(true);
    w.mail.enabled = false;
    const steps = await runFakeAshby({ base, key: w.keyA, probe: probe(w), fetch: (u, i) => fetch(u, i), out: () => undefined });
    expect(steps.map((s) => [s.step, s.status, s.ok])).toEqual([['list', 200, true], ['start', 422, false]]);
    expect(steps[1]!.detail).toBe('HIKU cannot send invitations right now. Please try again later.');
    expect(w.store.outbox).toHaveLength(0);
  });

  it('without a probe (the command line) the queued step is skipped', async () => {
    const { w, base } = await serve(true);
    const steps = await runFakeAshby({ base, key: w.keyB, fetch: (u, i) => fetch(u, i), out: () => undefined });
    expect(steps.map((s) => s.step)).not.toContain('invitation queued');
    expect(steps.every((s) => s.ok)).toBe(true);
  });

  it('a dark API fails the run at the first step', async () => {
    const { w, base } = await serve(false);
    const steps = await runFakeAshby({ base, key: w.keyA, fetch: (u, i) => fetch(u, i), out: () => undefined });
    expect(steps).toEqual([{ step: 'list', status: 404, ok: false, detail: 'no body' }]);
  });

  it('refuses a non-local base', async () => {
    await expect(runFakeAshby({ base: 'https://api.example.com', key: 'k', fetch: (u, i) => fetch(u, i), out: () => undefined })).rejects.toThrow();
  });
});
