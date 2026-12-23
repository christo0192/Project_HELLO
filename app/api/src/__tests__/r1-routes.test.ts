import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
const { from, rpc } = mocks;
vi.mock('../lib/supabase.js', () => ({ supabase: { from: mocks.from, rpc: mocks.rpc } }));

import { r1InternalRouter, r1Router } from '../routes/r1.js';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import { env } from '../lib/env.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATE = '10000000-0000-4000-8000-000000000001';
const ROUND = '20000000-0000-4000-8000-000000000001';
const SESSION = '30000000-0000-4000-8000-000000000001';
const OWNER = '40000000-0000-4000-8000-000000000001';
const OTHER = '50000000-0000-4000-8000-000000000001';
const SECRET = 'r'.repeat(32);
const DB_NOW = '2030-05-06T07:08:09.000Z';
const DB_POOL_PURE = 123.45;

type Row = Record<string, any>;
type Tables = Record<string, Row[]>;

/** A deliberately small Supabase query double. It preserves the methods this
 * router uses so the tests exercise its authorization and ordering logic. */
/** Tables whose SELECTs answer a PostgREST-style error (a transient read failure). */
const failingTables = new Set<string>();

function query(table: string, tables: Tables) {
  let operation = 'select';
  let value: any;
  let filters: Array<(row: Row) => boolean> = [];
  const rows = () => (tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
  const result = (): { data: any; error: any } => {
    if (operation === 'select' && failingTables.has(table)) return { data: null, error: { message: 'boom' } };
    if (operation === 'select') return { data: rows(), error: null };
    if (operation === 'insert') {
      const inserted = (Array.isArray(value) ? value : [value]).map((item) => ({ ...item, id: item.id ?? `${table}-${tables[table]!.length + 1}` }));
      (tables[table] ??= []).push(...inserted);
      return { data: inserted, error: null };
    }
    // Models the 0119 trigger: only a write that NAMES monthly_cap_minutes stamps allocation_set_at.
    const stamp = table === 'r1_settings' && 'monthly_cap_minutes' in value ? { allocation_set_at: DB_NOW } : {};
    const updated = rows().map((row) => Object.assign(row, value, stamp));
    return { data: updated, error: null };
  };
  const q: any = {
    select: () => q,
    eq: (key: string, expected: unknown) => { filters.push((row) => row[key] === expected); return q; },
    is: (key: string, expected: unknown) => { filters.push((row) => row[key] === expected); return q; },
    in: (key: string, expected: unknown[]) => { filters.push((row) => expected.includes(row[key])); return q; },
    order: () => q,
    limit: () => q,
    update: (next: Row) => { operation = 'update'; value = next; return q; },
    insert: (next: Row | Row[]) => { operation = 'insert'; value = next; return q; },
    maybeSingle: async () => { const r = result(); return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : null, error: r.error }; },
    single: async () => { const r = result(); return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : null, error: r.error }; },
    then: (resolve: (x: any) => unknown, reject?: (x: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject),
  };
  return q;
}

function baseTables(): Tables {
  return {
    candidates: [{ id: CANDIDATE, owner_id: OWNER, status: 'new', decision_use_blocked_at: null, name: 'Ava O\'Neil', resume_text: 'must not leave this boundary' }],
    r1_settings: [{ singleton: true, enabled: true, paused: false, monthly_cap_minutes: 4000, pause_line_minutes: 4000, dashboard_minutes: 0, advance_threshold: 65, hold_threshold: 45, livekit_target: 'cloud' }],
    roles: [{ id: 'role-r1', interview_kind: 'sales_r1' }],
    interview_rounds: [], phone_engagements: [], call_sessions: [], job_queue: [],
    r1_budget_month: [{ month_start: new Date().toISOString().slice(0, 7) + '-01', minutes_used: 0, minutes_reserved: 0 }],
    interview_round_attempts: [], r1_usage_ledger: [], r1_admin_log: [], audit_events: [],
  };
}

function appFor(role: 'admin' | 'interviewer' | 'viewer', id = OWNER, tables = baseTables()) {
  from.mockImplementation((table: string) => query(table, tables));
  rpc.mockImplementation(async (fn: string, args: any) => {
    if (fn === 'r1_send_round') {
      const settings = tables.r1_settings[0];
      if (!settings.enabled || settings.paused) return { data: { status: settings.paused ? 'paused' : 'disabled' }, error: null };
      const committed = (tables.r1_budget_month[0]?.minutes_used ?? 0) + (tables.r1_budget_month[0]?.minutes_reserved ?? 0) + 65; if (committed > settings.monthly_cap_minutes || (settings.livekit_target === 'cloud' && committed > settings.pause_line_minutes)) return { data: { status: 'capacity_exhausted' }, error: null };
      if (tables.phone_engagements.some((x) => ['pending_prereqs', 'eligible', 'scheduled', 'dialing', 'in_call', 'reconnecting', 'awaiting_retry'].includes(x.state))) return { data: { status: 'phone_engagement_active' }, error: null };
      if (tables.call_sessions.some((s) => s.mode === 'live') && tables.job_queue.some((j) => j.name === 'phone.assessment')) return { data: { status: 'phone_assessment_pending' }, error: null };
      const row = { id: `round-${tables.interview_rounds.length + 1}`, status: 'invited', candidate_id: args.p_candidate_id, role_id: args.p_role_id, created_by: args.p_created_by, link_token_digest: args.p_link_token_digest, expires_at: args.p_expires_at, held_minutes: 65 };
      tables.interview_rounds.push(row); tables.r1_budget_month[0].minutes_reserved += 65;
      return { data: { status: 'ok', id: row.id, round_status: row.status, expires_at: row.expires_at }, error: null };
    }
    if (fn === 'r1_transition_round') {
      const row = tables.interview_rounds.find((r) => r.id === args.p_round_id);
      if (!row || row.version !== args.p_expected_version) return { data: { status: 'version_conflict' }, error: null };
      if (args.p_action === 'reissue' && row.status !== 'invited') return { data: { status: 'round_terminal' }, error: null };
      if (args.p_action === 'grant-retake' && !(row.status === 'completed' && row.attempts_counted === 1 && row.attempts_allowed > 1)) return { data: { status: 'retake_not_allowed' }, error: null };
      if (args.p_action === 'cancel') row.status = 'cancelled';
      if (args.p_action === 'grant-retake') { row.status = 'invited'; row.expires_at = args.p_expires_at; }
      if (args.p_action === 'reissue') { row.link_token_digest = args.p_link_token_digest; row.expires_at = args.p_expires_at; }
      row.version += 1; return { data: { status: 'ok' }, error: null };
    }
    if (fn === 'r1_record_usage') { const duplicate = tables.r1_usage_ledger.some((r) => r.session_id === args.p_session_id && r.event_key === args.p_event_key); if (!duplicate) tables.r1_usage_ledger.push({ session_id: args.p_session_id, round_id: args.p_round_id, participant_kind: args.p_participant_kind, event: args.p_event, seconds: args.p_seconds, event_key: args.p_event_key }); return { data: { status: 'ok', duplicate }, error: null }; }
    if (fn === 'r1_integrity_set_rules') {
      // Models 0173: the rules sent are merged over the stored object in one statement.
      if (tables.r1_settings[0].__integrityFails) return { data: null, error: { message: 'boom' } };
      const settings = tables.r1_settings[0];
      const stored = settings.integrity_rules && typeof settings.integrity_rules === 'object' && !Array.isArray(settings.integrity_rules) ? settings.integrity_rules : {};
      Object.assign(settings, { integrity_rules: { ...stored, ...args.p_rules }, updated_by: args.p_updated_by });
      return { data: settings.integrity_rules, error: null };
    }
    if (fn === 'r1_stamp_dashboard_reading') {
      // Models the 0119 RPC: the DATABASE supplies the clock and the pool-estimate baseline.
      if (tables.r1_settings[0].__stampFails) return { data: null, error: { message: 'boom' } };
      const settings = tables.r1_settings[0];
      const changed = settings.dashboard_minutes !== args.p_dashboard_minutes || !settings.dashboard_read_at;
      if (changed) Object.assign(settings, { dashboard_minutes: args.p_dashboard_minutes, dashboard_read_at: DB_NOW, dashboard_estimate_baseline: DB_POOL_PURE, updated_by: args.p_updated_by });
      return { data: { status: 'ok', changed, settings: { ...settings } }, error: null };
    }
    return { data: null, error: null };
  });
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as any).authUser = { id, appRole: role };
    next();
  });
  app.use('/api', r1Router);
  return { app, tables };
}

function internalApp(tables = baseTables()) {
  from.mockImplementation((table: string) => query(table, tables));
  rpc.mockImplementation(async (fn: string, args: any) => { if (fn === 'r1_record_usage') { const duplicate = tables.r1_usage_ledger.some((row) => row.session_id === args.p_session_id && row.event_key === args.p_event_key); if (!duplicate) tables.r1_usage_ledger.push({ session_id: args.p_session_id, event_key: args.p_event_key }); return { data: { status: 'ok', duplicate }, error: null }; } return { data: null, error: null }; });
  const app = express();
  app.use(express.json());
  app.use('/api/internal/r1', r1InternalRouter);
  return { app, tables };
}

describe('R1 recruiter routes', () => {
  let originalSink: ReturnType<typeof getAuditSink>;
  let audits: AuditEntry[];

  beforeEach(() => {
    process.env.R1_ENABLED = 'true';
    process.env.WORKER_CONTEXT_SECRET = SECRET;
    from.mockReset();
    rpc.mockReset();
    audits = [];
    originalSink = getAuditSink();
    setAuditSink((entry) => { audits.push(entry); });
  });

  it('sends a token-free audited one-time link with no-store', async () => {
    const { app, tables } = appFor('interviewer');
    const response = await request(app).post(`/api/candidates/${CANDIDATE}/interview-rounds`)
      .send({ india_location_attested: true });
    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toContain('no-store');
    const token = response.body.join_url.split('#')[1];
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(tables.interview_rounds[0].link_token_digest).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(audits)).not.toContain(token);
    expect(tables.candidates[0].status).toBe('new');
  });

  it.each([
    ['paused', (t: Tables) => { t.r1_settings[0].paused = true; }, 'r1_paused'],
    ['cap exhausted', (t: Tables) => { t.r1_budget_month[0].minutes_used = 3946; }, 'r1_capacity_exhausted'],
    ['active phone engagement', (t: Tables) => { t.phone_engagements.push({ candidate_id: CANDIDATE, state: 'in_call' }); }, 'phone_engagement_active'],
    ['pending phone assessment', (t: Tables) => { t.call_sessions.push({ id: 'phone-session', candidate_id: CANDIDATE, mode: 'live' }); t.job_queue.push({ name: 'phone.assessment', status: 'pending', payload: { session_id: 'phone-session' } }); }, 'phone_assessment_pending'],
    ['decision-use block', (t: Tables) => { t.candidates[0].decision_use_blocked_at = '2026-01-01T00:00:00Z'; }, 'decision_use_blocked'],
  ])('refuses Send R1 when %s', async (_name, arrange, code) => {
    const tables = baseTables(); arrange(tables);
    const { app } = appFor('admin', OWNER, tables);
    const response = await request(app).post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({ india_location_attested: true });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe(code);
  });

  it('requires India attestation and a seeded R1 role', async () => {
    const { app } = appFor('admin');
    expect((await request(app).post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({})).body.error)
      .toBe('india_location_attestation_required');
    const tables = baseTables(); tables.roles = [];
    const missing = await request(appFor('admin', OWNER, tables).app)
      .post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({ india_location_attested: true });
    expect(missing.status).toBe(409);
    expect(missing.body.error).toBe('r1_role_not_configured');
  });

  it('admin and interviewer act on any round, whoever owns the candidate; a viewer reads and never writes (M056)', async () => {
    const tables = baseTables();
    tables.interview_rounds.push({ id: ROUND, candidate_id: CANDIDATE, created_by: OWNER, status: 'invited', attempts_allowed: 2, attempts_counted: 0, version: 1 });
    expect((await request(appFor('admin', OTHER, tables).app).post(`/api/interview-rounds/${ROUND}/cancel`)).status).toBe(200);
    tables.interview_rounds[0].status = 'invited';
    expect((await request(appFor('interviewer', OWNER, tables).app).post(`/api/interview-rounds/${ROUND}/cancel`)).status).toBe(200);
    tables.interview_rounds[0].status = 'invited';
    expect((await request(appFor('interviewer', OTHER, tables).app).post(`/api/interview-rounds/${ROUND}/cancel`)).status).toBe(200);
    expect(tables.interview_rounds[0].status).toBe('cancelled');
    tables.interview_rounds[0].status = 'invited';
    expect((await request(appFor('viewer', OTHER, tables).app).get(`/api/candidates/${CANDIDATE}/interview-rounds`)).status).toBe(200);
    expect((await request(appFor('viewer', OTHER, tables).app).post(`/api/interview-rounds/${ROUND}/cancel`)).status).toBe(403);
    expect(tables.interview_rounds[0].status).toBe('invited');
  });

  it.each([['somebody else', OTHER], ['nobody', null]])('an interviewer sends R1 for a candidate %s owns, and the owner does not change (M056)', async (_who, ownerId) => {
    const tables = baseTables();
    tables.candidates[0].owner_id = ownerId;
    const response = await request(appFor('interviewer', OWNER, tables).app)
      .post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({ india_location_attested: true });
    expect(response.status).toBe(201);
    expect(tables.interview_rounds[0].created_by).toBe(OWNER);
    // Sending used to make the sender the owner of an unowned candidate. No row changes owner any more.
    expect(tables.candidates[0].owner_id).toBe(ownerId);
  });

  describe('GET /candidates/:id/interview-rounds while an appeal blocks decision use', () => {
    const scoredRound = { id: ROUND, candidate_id: CANDIDATE, created_by: OWNER, status: 'completed', attempts_allowed: 2, attempts_counted: 1, recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-10-07T00:00:00.000Z', created_at: '2026-10-05T00:00:00.000Z', version: 1 };

    it('shows the scores when decision use is not blocked', async () => {
      const tables = baseTables();
      tables.interview_rounds.push({ ...scoredRound });
      const response = await request(appFor('viewer', OTHER, tables).app).get(`/api/candidates/${CANDIDATE}/interview-rounds`);
      expect(response.status).toBe(200);
      expect(response.body.rounds[0]).toMatchObject({ recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-10-07T00:00:00.000Z' });
      expect(response.body.rounds[0]).not.toHaveProperty('scores_withheld');
    });

    it.each(['admin', 'interviewer', 'viewer'] as const)('withholds the result and every field that gives it away for %s, as the phone list does, and keeps the round', async (role) => {
      const tables = baseTables();
      tables.candidates[0].decision_use_blocked_at = '2026-10-06T00:00:00.000Z';
      tables.interview_rounds.push({ ...scoredRound });
      const response = await request(appFor(role, OWNER, tables).app).get(`/api/candidates/${CANDIDATE}/interview-rounds`);
      expect(response.status).toBe(200);
      expect(response.body.rounds).toHaveLength(1);
      // Null, not absent: the web reads both scores, and the rest of the round still shows.
      expect(response.body.rounds[0]).toMatchObject({ id: ROUND, status: 'completed', attempts_counted: 1, recommendation: null, overall: null, status_write: null, pending_reject_until: null, scores_withheld: true });
      // The stored row is not rewritten: this is a read-time rule, lifted when the appeal closes.
      expect(tables.interview_rounds[0]).toMatchObject({ recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-10-07T00:00:00.000Z' });
    });

    it('says the result is withheld on a round that has none yet, so the flag does not reveal which rounds were scored', async () => {
      const tables = baseTables();
      tables.candidates[0].decision_use_blocked_at = '2026-10-06T00:00:00.000Z';
      tables.interview_rounds.push({ ...scoredRound, recommendation: null, overall: null, status_write: null, pending_reject_until: null });
      const response = await request(appFor('viewer', OTHER, tables).app).get(`/api/candidates/${CANDIDATE}/interview-rounds`);
      expect(response.body.rounds[0]).toMatchObject({ recommendation: null, overall: null, scores_withheld: true });
    });
  });

  // M034 S09 (the S10-R1 go-live blocker): the staff page marks a Meet round "Via Meet" and offers no reissue
  // (0142 refuses one), so this read must send how the candidate joins.
  describe('GET /candidates/:id/interview-rounds carries channel', () => {
    const scoredRound = { id: ROUND, candidate_id: CANDIDATE, created_by: OWNER, status: 'completed', attempts_allowed: 2, attempts_counted: 1, recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-10-07T00:00:00.000Z', created_at: '2026-10-05T00:00:00.000Z', version: 1 };

    /** The candidate rounds read with the columns it asked `interview_rounds` for. */
    async function readRounds(rows: Row[], blockedAt: string | null = null) {
      const tables = baseTables();
      tables.candidates[0].decision_use_blocked_at = blockedAt;
      tables.interview_rounds.push(...rows);
      const { app } = appFor('viewer', OTHER, tables);
      const selected: string[] = [];
      from.mockImplementation((table: string) => {
        const q = query(table, tables);
        if (table !== 'interview_rounds') return q;
        const select = q.select;
        q.select = (columns: string) => { selected.push(columns); return select(columns); };
        return q;
      });
      const response = await request(app).get(`/api/candidates/${CANDIDATE}/interview-rounds`);
      expect(response.status).toBe(200);
      return { rounds: response.body.rounds as Row[], selected };
    }

    it('asks the store for channel, so a Meet round can ever read as one', async () => {
      const { selected } = await readRounds([{ ...scoredRound, channel: 'meet' }]);
      expect(selected).toHaveLength(1);
      expect(selected[0].split(',')).toContain('channel');
    });

    it('answers a browser round exactly as before, plus channel browser', async () => {
      const { rounds } = await readRounds([{ ...scoredRound, consent_locale: 'en-IN', channel: 'browser' }]);
      // This double hands back whole rows and does not model the attempts read, so the round comes back as
      // stored, less consent_locale, plus the two marks and no attempts (the list's fail-open path).
      expect(rounds).toEqual([{
        id: ROUND, candidate_id: CANDIDATE, created_by: OWNER, status: 'completed', attempts_allowed: 2, attempts_counted: 1,
        recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-10-07T00:00:00.000Z',
        created_at: '2026-10-05T00:00:00.000Z', version: 1, is_staff_dry_run: false, channel: 'browser',
        // What the result reads as (lib/r1/verdict.ts): no assessment attached in this double, so none.
        result: null,
      }]);
    });

    it('answers meet for a round stored as meet', async () => {
      const { rounds } = await readRounds([{ ...scoredRound, channel: 'meet' }]);
      expect(rounds[0]).toMatchObject({ id: ROUND, channel: 'meet', recommendation: 'reject', overall: 31 });
    });

    it('reads a round without the column, or with any other value, as our browser link, so no raw value leaves', async () => {
      const { rounds } = await readRounds([
        { ...scoredRound },
        { ...scoredRound, id: '20000000-0000-4000-8000-000000000002', channel: 'MEET' },
        { ...scoredRound, id: '20000000-0000-4000-8000-000000000003', channel: null },
      ]);
      expect(rounds.map((round) => round.channel)).toEqual(['browser', 'browser', 'browser']);
    });

    it('keeps channel while an appeal withholds the result: how the candidate joins is no verdict', async () => {
      const { rounds } = await readRounds([{ ...scoredRound, channel: 'meet' }], '2026-10-06T00:00:00.000Z');
      expect(rounds[0]).toMatchObject({ recommendation: null, overall: null, status_write: null, pending_reject_until: null, scores_withheld: true, channel: 'meet' });
    });
  });

  it('reissues a different digest and grants only an unspent counted retake', async () => {
    const tables = baseTables();
    tables.interview_rounds.push({ id: ROUND, candidate_id: CANDIDATE, created_by: OWNER, status: 'completed', attempts_allowed: 2, attempts_counted: 1, version: 4, link_token_digest: 'a'.repeat(64) });
    const { app } = appFor('admin', OWNER, tables);
    const reissue = await request(app).post(`/api/interview-rounds/${ROUND}/reissue`);
    expect(reissue.status).toBe(409);
    // A live invite can reissue; its previous digest is replaced and never returned.
    tables.interview_rounds[0].status = 'invited';
    const live = await request(app).post(`/api/interview-rounds/${ROUND}/reissue`);
    expect(live.status).toBe(200);
    expect(tables.interview_rounds[0].link_token_digest).not.toBe('a'.repeat(64));
    expect(live.headers['cache-control']).toContain('no-store');
    tables.interview_rounds[0].status = 'completed';
    const retake = await request(app).post(`/api/interview-rounds/${ROUND}/grant-retake`);
    expect(retake.status).toBe(200);
    tables.interview_rounds[0].attempts_counted = 2;
    expect((await request(app).post(`/api/interview-rounds/${ROUND}/grant-retake`)).body.error).toBe('retake_not_allowed');
  });

  it('keeps settings admin-only and audits an update', async () => {
    const tables = baseTables();
    expect((await request(appFor('interviewer', OWNER, tables).app).get('/api/admin/r1/settings')).status).toBe(403);
    const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ paused: true, livekit_target: 'r1' });
    expect(response.status).toBe(200);
    expect(tables.r1_settings[0]).toMatchObject({ paused: true, livekit_target: 'r1', updated_by: OWNER });
    expect(audits.some((entry) => entry.event === 'resource.update' && entry.metadata?.resource === 'r1_settings')).toBe(true);
  });

  describe('integrity_rules (M044 S02, contracts 9.4)', () => {
    const rule = () => ({
      enabled: true, engine: 'pb', action: 'record_and_speak', speak_after_s: 0, max_per_interview: 1, cooldown_s: 300,
      visible_to_reviewers: true, calibrating: false, thresholds: { min_conf: 0.7, min_height_ratio: 0.06, hits: 5, window: 6 },
    });

    describe('runtime.integrity_mode (contracts 1.6 R26)', () => {
      const saved = process.env.R1_MEET_INTEGRITY;
      afterEach(() => { if (saved === undefined) delete process.env.R1_MEET_INTEGRITY; else process.env.R1_MEET_INTEGRITY = saved; });

      it.each([
        [undefined, 'off'], ['', 'off'], ['off', 'off'], ['staff', 'staff'], [' Observe ', 'observe'], ['ON', 'on'],
        ['enabled', 'off'], ['true', 'off'],
      ])('R1_MEET_INTEGRITY=%j answers %s, with the deploy runtime kept beside it', async (value, mode) => {
        if (value === undefined) delete process.env.R1_MEET_INTEGRITY; else process.env.R1_MEET_INTEGRITY = value;
        const response = await request(appFor('admin', OWNER, baseTables()).app).get('/api/admin/r1/settings');
        expect(response.status).toBe(200);
        expect(response.body.runtime.integrity_mode).toBe(mode);
        expect(response.body.runtime).toMatchObject({ enabled: true });
        expect(Object.keys(response.body.runtime).sort()).toEqual(
          Object.keys({ ...(await import('../lib/r1/config.js')).getR1Config(), integrity_mode: mode }).sort());
      });

      it('never echoes an invalid value', async () => {
        process.env.R1_MEET_INTEGRITY = 'secret-looking-value';
        const response = await request(appFor('admin', OWNER, baseTables()).app).get('/api/admin/r1/settings');
        expect(response.status).toBe(200);
        expect(JSON.stringify(response.body)).not.toContain('secret-looking-value');
      });
    });

    it('GET answers the effective rules: every rule id, the stored null as the code defaults', async () => {
      const tables = baseTables();
      const response = await request(appFor('admin', OWNER, tables).app).get('/api/admin/r1/settings');
      expect(response.status).toBe(200);
      expect(Object.keys(response.body.integrity_rules)).toHaveLength(12);
      expect(response.body.integrity_rules.face_absent).toMatchObject({ action: 'record_and_speak', calibrating: true, thresholds: { absent_s: 5 } });
    });

    it('PUT merges a partial object of complete rules, audits the rule ids and answers the effective rules', async () => {
      const tables = baseTables();
      tables.r1_settings[0].integrity_rules = { still_face_in_view: { ...rule(), engine: 'pb', thresholds: { still_s: 90 } } };
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ integrity_rules: { faces_multiple: rule() } });
      expect(response.status).toBe(200);
      expect(tables.r1_settings[0].integrity_rules).toEqual({
        still_face_in_view: { ...rule(), thresholds: { still_s: 90 } },
        faces_multiple: rule(),
      });
      expect(tables.r1_settings[0].updated_by).toBe(OWNER);
      expect(response.body.integrity_rules.faces_multiple).toEqual(rule());
      expect(response.body.integrity_rules.still_face_in_view.thresholds).toEqual({ still_s: 90 });
      expect(response.body.integrity_rules.face_absent.calibrating).toBe(true);
      const entry = audits.filter((a) => a.event === 'resource.update' && a.metadata?.resource === 'r1_settings').at(-1);
      expect(entry?.metadata).toEqual({ resource: 'r1_settings', integrity_rules: 'faces_multiple' });
    });

    // Ruling R11 (M044 S03): the refusal names the path of the field at fault.
    it.each([
      [{ made_up: rule() }, 'integrity_rules.made_up'],
      [{ faces_multiple: { ...rule(), cooldown_s: 3601 } }, 'integrity_rules.faces_multiple.cooldown_s'],
      [{ faces_multiple: { ...rule(), extra: true } }, 'integrity_rules.faces_multiple.extra'],
      [{ faces_multiple: { enabled: false } }, 'integrity_rules.faces_multiple.engine'],
      [{ faces_multiple: { ...rule(), thresholds: { ...rule().thresholds, min_conf: 2 } } }, 'integrity_rules.faces_multiple.thresholds.min_conf'],
      [[], 'integrity_rules'],
    ])('PUT refuses %j with 400 and writes nothing', async (value, field) => {
      const tables = baseTables();
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ integrity_rules: value, paused: true });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_r1_settings', field });
      expect(tables.r1_settings[0].integrity_rules).toBeUndefined();
      expect(tables.r1_settings[0].paused).not.toBe(true);
      expect(rpc).not.toHaveBeenCalledWith('r1_integrity_set_rules', expect.anything());
    });

    it('a failed merge is 503 and still audits the other fields it saved', async () => {
      const tables = baseTables();
      tables.r1_settings[0].__integrityFails = true;
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ integrity_rules: { faces_multiple: rule() }, paused: true });
      expect(response.status).toBe(503);
      expect(tables.r1_settings[0].paused).toBe(true);
      expect(audits.some((a) => a.event === 'resource.update' && a.metadata?.resource === 'r1_settings')).toBe(true);
    });

    it('is admin-only', async () => {
      const tables = baseTables();
      expect((await request(appFor('interviewer', OWNER, tables).app).put('/api/admin/r1/settings').send({ integrity_rules: { faces_multiple: rule() } })).status).toBe(403);
      expect(tables.r1_settings[0].integrity_rules).toBeUndefined();
    });
  });

  describe('recording_mode (R1-REC): the instant operational switch for interview recording', () => {
    it.each(['off', 'audio', 'av'])('accepts %s from an admin, stores it and puts the new value in the audit row', async (mode) => {
      const tables = baseTables();
      tables.r1_settings[0].recording_mode = mode === 'off' ? 'av' : 'off';
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ recording_mode: mode });
      expect(response.status).toBe(200);
      expect(tables.r1_settings[0]).toMatchObject({ recording_mode: mode, updated_by: OWNER });
      expect(response.body.recording_mode).toBe(mode);
      const entry = audits.find((a) => a.event === 'resource.update' && a.metadata?.resource === 'r1_settings');
      expect(entry?.metadata).toMatchObject({ resource: 'r1_settings', recording_mode: mode });
    });

    it.each([['video'], ['AV'], [''], [1], [true], [null], [['av']], [{ mode: 'av' }]])('refuses %j with 400 invalid_r1_settings and changes nothing', async (value) => {
      const tables = baseTables();
      tables.r1_settings[0].recording_mode = 'off';
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ recording_mode: value });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_r1_settings' });
      expect(tables.r1_settings[0].recording_mode).toBe('off');
    });

    it('is admin-only, and an update that does not name it leaves it (and the audit row) alone', async () => {
      const tables = baseTables();
      tables.r1_settings[0].recording_mode = 'av';
      expect((await request(appFor('interviewer', OWNER, tables).app).put('/api/admin/r1/settings').send({ recording_mode: 'off' })).status).toBe(403);
      expect((await request(appFor('viewer', OWNER, tables).app).put('/api/admin/r1/settings').send({ recording_mode: 'off' })).status).toBe(403);
      expect(tables.r1_settings[0].recording_mode).toBe('av');
      expect((await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ paused: true })).status).toBe(200);
      expect(tables.r1_settings[0].recording_mode).toBe('av');
      const entry = audits.filter((a) => a.event === 'resource.update' && a.metadata?.resource === 'r1_settings').at(-1);
      expect(entry?.metadata).toEqual({ resource: 'r1_settings' });
    });

    it('is readable by the admin settings GET', async () => {
      const tables = baseTables();
      tables.r1_settings[0].recording_mode = 'audio';
      const response = await request(appFor('admin', OWNER, tables).app).get('/api/admin/r1/settings');
      expect(response.body.recording_mode).toBe('audio');
    });
  });

  describe('max_concurrent_sessions (0131): how many R1 interviews may run at once', () => {
    const pool = (tables: Tables, machines: number, extra: Row[] = []) => {
      tables.voice_worker_leases = [
        ...Array.from({ length: machines }, (_, i) => ({ app: 'project-hello-voice', pipeline: 'browser', machine_id: `m${i}`, state: i === 0 ? 'busy' : 'stopped' })),
        ...extra,
      ];
    };
    // Raising the limit above 1 needs per-machine dispatch names (the interlock); every case
    // below runs with the flag on unless it says otherwise.
    const requireNames = env.browserRequireMachineAgentName;
    beforeEach(() => { env.browserRequireMachineAgentName = true; });
    afterEach(() => { env.browserRequireMachineAgentName = requireNames; });

    it('refuses a limit above 1 with 409 r1_concurrency_needs_machine_names while BROWSER_REQUIRE_MACHINE_AGENT_NAME is off, and changes nothing', async () => {
      env.browserRequireMachineAgentName = false;
      for (const value of [2, 15]) {
        const tables = baseTables();
        tables.r1_settings[0].max_concurrent_sessions = 1;
        pool(tables, 15);
        const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: value, paused: true });
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: 'r1_concurrency_needs_machine_names' });
        expect(tables.r1_settings[0]).toMatchObject({ max_concurrent_sessions: 1, paused: false });
      }
      expect(audits).toHaveLength(0);
    });

    it('accepts a limit above 1 once BROWSER_REQUIRE_MACHINE_AGENT_NAME is on', async () => {
      env.browserRequireMachineAgentName = true;
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 1;
      pool(tables, 3);
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: 3 });
      expect(response.status).toBe(200);
      expect(tables.r1_settings[0].max_concurrent_sessions).toBe(3);
    });

    it.each([[false], [true]])('always allows lowering the limit to 1 (machine names required: %s)', async (flag) => {
      env.browserRequireMachineAgentName = flag;
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 4;
      pool(tables, 0);
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: 1 });
      expect(response.status).toBe(200);
      expect(tables.r1_settings[0].max_concurrent_sessions).toBe(1);
    });

    it('GET returns the setting and the browser worker pool size admission counts (every state, browser app only)', async () => {
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 1;
      pool(tables, 3, [
        { app: 'project-hello-phone-voice', pipeline: 'phone', machine_id: 'p0', state: 'stopped' },
        { app: 'project-hello-voice', pipeline: 'phone', machine_id: 'x0', state: 'stopped' },
      ]);
      const response = await request(appFor('admin', OWNER, tables).app).get('/api/admin/r1/settings');
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ max_concurrent_sessions: 1, browser_worker_pool_size: 3 });
    });

    it('GET still answers when the pool cannot be read, with a null pool size', async () => {
      const tables = baseTables();
      failingTables.add('voice_worker_leases');
      try {
        const response = await request(appFor('admin', OWNER, tables).app).get('/api/admin/r1/settings');
        expect(response.status).toBe(200);
        expect(response.body.browser_worker_pool_size).toBeNull();
        expect(response.body.runtime).toBeDefined();
      } finally { failingTables.delete('voice_worker_leases'); }
    });

    it.each([[1, 0], [2, 2], [15, 15], [3, 10]])('accepts %i with %i browser machines, stores it and puts the new value in the audit row', async (value, machines) => {
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = value === 1 ? 4 : 1;
      pool(tables, machines);
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: value });
      expect(response.status).toBe(200);
      expect(tables.r1_settings[0]).toMatchObject({ max_concurrent_sessions: value, updated_by: OWNER });
      const entry = audits.find((a) => a.event === 'resource.update' && a.metadata?.resource === 'r1_settings');
      expect(entry?.metadata).toEqual({ resource: 'r1_settings', max_concurrent_sessions: value });
    });

    it.each([[0], [16], [26], [-1], [2.5], ['3'], [''], [null], [true], [[3]], [{ n: 3 }]])('refuses %j with 400 invalid_r1_settings and changes nothing', async (value) => {
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 1;
      pool(tables, 30);
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: value });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_r1_settings' });
      expect(tables.r1_settings[0].max_concurrent_sessions).toBe(1);
      expect(audits).toHaveLength(0);
    });

    it('refuses a value above the browser worker pool with 409 and the pool size, and changes nothing', async () => {
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 1;
      pool(tables, 2);
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: 3, paused: true });
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'r1_concurrency_above_worker_pool', browser_worker_pool_size: 2 });
      expect(tables.r1_settings[0]).toMatchObject({ max_concurrent_sessions: 1, paused: false });
      expect(audits).toHaveLength(0);
    });

    it('fails closed (503) when the pool cannot be read for a value above 1, but always allows lowering to 1', async () => {
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 4;
      failingTables.add('voice_worker_leases');
      try {
        const { app } = appFor('admin', OWNER, tables);
        const raise = await request(app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: 2 });
        expect(raise.status).toBe(503);
        expect(raise.body).toEqual({ error: 'service_unavailable' });
        expect(tables.r1_settings[0].max_concurrent_sessions).toBe(4);
        const lower = await request(app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: 1 });
        expect(lower.status).toBe(200);
        expect(tables.r1_settings[0].max_concurrent_sessions).toBe(1);
      } finally { failingTables.delete('voice_worker_leases'); }
    });

    it('is admin-only, a client can never write the pool size, and an update that does not name it leaves it alone', async () => {
      const tables = baseTables();
      tables.r1_settings[0].max_concurrent_sessions = 2;
      pool(tables, 5);
      expect((await request(appFor('interviewer', OWNER, tables).app).put('/api/admin/r1/settings').send({ max_concurrent_sessions: 1 })).status).toBe(403);
      expect((await request(appFor('viewer', OWNER, tables).app).get('/api/admin/r1/settings')).status).toBe(403);
      const forged = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ browser_worker_pool_size: 25 });
      expect(forged.status).toBe(400);
      expect(tables.r1_settings[0].browser_worker_pool_size).toBeUndefined();
      expect((await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ paused: true })).status).toBe(200);
      expect(tables.r1_settings[0].max_concurrent_sessions).toBe(2);
      const entry = audits.filter((a) => a.event === 'resource.update' && a.metadata?.resource === 'r1_settings').at(-1);
      expect(entry?.metadata).toEqual({ resource: 'r1_settings' });
    });

    it('counts the pool exactly as 0131 admission does, and names the app the orchestrator manages', async () => {
      const { R1_BROWSER_WORKER_APP } = await import('../routes/r1.js');
      const { BROWSER_FLY_APP } = await import('../lib/worker-orchestration-runtime.js');
      expect(R1_BROWSER_WORKER_APP).toBe(BROWSER_FLY_APP);
      const migration = readFileSync(path.resolve(here, '../../../supabase/migrations/0131_r1_concurrent_sessions.sql'), 'utf8');
      expect(migration).toContain(`l.app='${R1_BROWSER_WORKER_APP}' and l.pipeline='browser'`);
      expect(migration).toContain('check (max_concurrent_sessions between 1 and 15)');
    });
  });

  it('stamps a dashboard reading through the database RPC, never in the route', async () => {
    const { app, tables } = appFor('admin');
    const response = await request(app).put('/api/admin/r1/settings').send({ dashboard_minutes: 2500 });
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
    // Exactly the reading and the actor: no clock, no baseline, no pool estimate leave this process.
    expect(rpc).toHaveBeenCalledWith('r1_stamp_dashboard_reading', { p_dashboard_minutes: 2500, p_updated_by: OWNER });
    expect(response.body).toMatchObject({ dashboard_minutes: 2500, dashboard_read_at: DB_NOW, dashboard_estimate_baseline: DB_POOL_PURE, updated_by: OWNER });
    expect(tables.r1_settings[0]).toMatchObject({ dashboard_minutes: 2500, dashboard_read_at: DB_NOW, dashboard_estimate_baseline: DB_POOL_PURE });
    expect(audits.filter((entry) => entry.event === 'resource.update' && entry.metadata?.resource === 'r1_settings')).toHaveLength(1);
  });

  it('keeps other settings on the table update and sends only the reading to the stamp RPC', async () => {
    const tables = baseTables();
    const { app } = appFor('admin', OWNER, tables);
    const response = await request(app).put('/api/admin/r1/settings').send({ paused: true, monthly_cap_minutes: 1100, dashboard_minutes: '2600.5' });
    expect(response.status).toBe(200);
    expect(tables.r1_settings[0]).toMatchObject({ paused: true, monthly_cap_minutes: 1100, updated_by: OWNER, dashboard_minutes: 2600.5 });
    expect(rpc).toHaveBeenCalledWith('r1_stamp_dashboard_reading', { p_dashboard_minutes: 2600.5, p_updated_by: OWNER });
    expect(response.body.paused).toBe(true);
    expect(audits.filter((entry) => entry.metadata?.resource === 'r1_settings')).toHaveLength(1);
  });

  it('does not stamp when no dashboard reading is submitted', async () => {
    const tables = baseTables();
    const { app } = appFor('admin', OWNER, tables);
    expect((await request(app).put('/api/admin/r1/settings').send({ pause_line_minutes: 4000 })).status).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
    expect(tables.r1_settings[0].dashboard_read_at).toBeUndefined();
  });

  it.each([
    ['dashboard_read_at', '2030-01-01T00:00:00Z'],
    ['dashboard_read_at', null],
    ['dashboard_estimate_baseline', 0],
  ])('rejects a client-supplied %s and writes nothing', async (field, value) => {
    const tables = baseTables();
    const { app } = appFor('admin', OWNER, tables);
    const response = await request(app).put('/api/admin/r1/settings').send({ dashboard_minutes: 2500, paused: true, [field]: value });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_r1_settings' });
    expect(rpc).not.toHaveBeenCalled();
    expect(tables.r1_settings[0].paused).toBe(false);
    expect(tables.r1_settings[0].dashboard_read_at).toBeUndefined();
    expect(audits.filter((entry) => entry.metadata?.resource === 'r1_settings')).toHaveLength(0);
  });

  it.each([null, '', '  ', true, 'abc', -1, 100000000, Number.NaN])('rejects an unusable dashboard reading %p before any write', async (value) => {
    const tables = baseTables();
    const { app } = appFor('admin', OWNER, tables);
    const response = await request(app).put('/api/admin/r1/settings').send({ dashboard_minutes: value, paused: true });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_r1_settings' });
    expect(rpc).not.toHaveBeenCalled();
    expect(tables.r1_settings[0].paused).toBe(false);
  });

  it('fails closed with a 503 when the stamp RPC fails, still auditing a partially applied update', async () => {
    const tables = baseTables(); tables.r1_settings[0].__stampFails = true;
    const { app } = appFor('admin', OWNER, tables);
    const response = await request(app).put('/api/admin/r1/settings').send({ paused: true, dashboard_minutes: 2500 });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'service_unavailable' });
    expect(tables.r1_settings[0].paused).toBe(true);
    expect(tables.r1_settings[0].dashboard_read_at).toBeUndefined();
    expect(audits.filter((entry) => entry.metadata?.resource === 'r1_settings')).toHaveLength(1);
  });

  it('refuses Send R1 at the R1 allocation in either target, and at the pause line only for Cloud', async () => {
    const outcome = async (arrange: (t: Tables) => void) => {
      const tables = baseTables(); arrange(tables);
      return (await request(appFor('admin', OWNER, tables).app).post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({ india_location_attested: true })).status;
    };
    // Allocation 64 < 65: refused even though the pause line is huge and the target is self-hosted.
    expect(await outcome((t) => { Object.assign(t.r1_settings[0], { livekit_target: 'r1', monthly_cap_minutes: 64, pause_line_minutes: 100000 }); })).toBe(409);
    // A tiny pause line never gates a self-hosted R1 ...
    expect(await outcome((t) => { Object.assign(t.r1_settings[0], { livekit_target: 'r1', monthly_cap_minutes: 1100, pause_line_minutes: 1 }); })).toBe(201);
    // ... but does gate the Cloud fallback.
    expect(await outcome((t) => { Object.assign(t.r1_settings[0], { livekit_target: 'cloud', monthly_cap_minutes: 1100, pause_line_minutes: 1 }); })).toBe(409);
  });

  describe('enabling R1 with the untouched default allocation (0119 repurposed monthly_cap_minutes)', () => {
    // 0115 created monthly_cap_minutes = 4000 as a total-pool placeholder; it is now the R1 allocation (sessions x 65).
    const untouched = () => { const tables = baseTables(); Object.assign(tables.r1_settings[0], { enabled: false }); return tables; };

    it('refuses enabled=true while the allocation is still the default 4000 and has never been saved', async () => {
      const tables = untouched();
      expect(tables.r1_settings[0]).toMatchObject({ monthly_cap_minutes: 4000, enabled: false });
      expect(tables.r1_settings[0].updated_by).toBeUndefined();
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ enabled: true });
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'r1_allocation_not_set' });
      expect(tables.r1_settings[0].enabled).toBe(false);
      expect(tables.r1_settings[0].updated_by).toBeUndefined();
      expect(audits.filter((entry) => entry.metadata?.resource === 'r1_settings')).toHaveLength(0);
    });

    it('refuses it even when other fields ride along, and writes none of them', async () => {
      const tables = untouched();
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ enabled: true, paused: true, pause_line_minutes: 4000 });
      expect(response.status).toBe(409);
      expect(tables.r1_settings[0]).toMatchObject({ enabled: false, paused: false });
    });

    it.each([
      ['the request sets the allocation', (t: Tables) => { void t; }, { enabled: true, monthly_cap_minutes: 1100 }],
      ['the request deliberately sets 4000', (t: Tables) => { void t; }, { enabled: true, monthly_cap_minutes: 4000 }],
      ['the allocation was saved before', (t: Tables) => { t.r1_settings[0].allocation_set_at = DB_NOW; }, { enabled: true }],
      ['the stored allocation is not the default', (t: Tables) => { t.r1_settings[0].monthly_cap_minutes = 1100; }, { enabled: true }],
    ])('allows enabled=true when %s', async (_label, arrange, body) => {
      const tables = untouched(); arrange(tables);
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send(body);
      expect(response.status).toBe(200);
      expect(tables.r1_settings[0].enabled).toBe(true);
    });

    // Gate review: the guard was keyed on updated_by, which ANY settings write records (the dashboard stamp RPC sets it,
    // and so does an empty save). Only a save of the allocation itself may lift it.
    it.each([
      ['a dashboard reading was saved', { dashboard_minutes: 1200 }],
      ['an empty save was made', {}],
      ['a pause was saved', { paused: true }],
      ['a pause line was saved', { pause_line_minutes: 4000 }],
      ['thresholds were saved', { advance_threshold: 70, hold_threshold: 40 }],
    ])('keeps refusing enabled=true after %s (updated_by is set, the allocation is not)', async (_label, earlier) => {
      const tables = untouched();
      const { app } = appFor('admin', OWNER, tables);
      expect((await request(app).put('/api/admin/r1/settings').send(earlier)).status).toBe(200);
      expect(tables.r1_settings[0].updated_by).toBe(OWNER);
      expect(tables.r1_settings[0].allocation_set_at).toBeUndefined();
      const response = await request(app).put('/api/admin/r1/settings').send({ enabled: true });
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'r1_allocation_not_set' });
      expect(tables.r1_settings[0].enabled).toBe(false);
      expect(tables.r1_settings[0].monthly_cap_minutes).toBe(4000);
    });

    it('lets enabled=true through once the allocation itself was saved, even a deliberate unchanged 4000', async () => {
      const tables = untouched();
      const { app } = appFor('admin', OWNER, tables);
      expect((await request(app).put('/api/admin/r1/settings').send({ dashboard_minutes: 1200 })).status).toBe(200);
      expect((await request(app).put('/api/admin/r1/settings').send({ enabled: true })).status).toBe(409);
      expect((await request(app).put('/api/admin/r1/settings').send({ monthly_cap_minutes: 4000 })).status).toBe(200);
      expect(tables.r1_settings[0].allocation_set_at).toBe(DB_NOW);
      expect((await request(app).put('/api/admin/r1/settings').send({ enabled: true })).status).toBe(200);
      expect(tables.r1_settings[0]).toMatchObject({ enabled: true, monthly_cap_minutes: 4000 });
    });

    it('rejects a client-supplied allocation_set_at and writes nothing', async () => {
      const tables = untouched();
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ enabled: true, allocation_set_at: DB_NOW });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_r1_settings' });
      expect(tables.r1_settings[0].enabled).toBe(false);
      expect(tables.r1_settings[0].allocation_set_at).toBeUndefined();
      expect(audits.filter((entry) => entry.metadata?.resource === 'r1_settings')).toHaveLength(0);
    });

    it('never blocks disabling or an update that does not enable', async () => {
      const tables = untouched();
      expect((await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ enabled: false })).status).toBe(200);
      expect((await request(appFor('admin', OWNER, untouched()).app).put('/api/admin/r1/settings').send({ pause_line_minutes: 4000 })).status).toBe(200);
    });

    it('rejects a non-boolean enabled so the guard cannot be sidestepped with a string', async () => {
      const tables = untouched();
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ enabled: 'true' });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_r1_settings' });
      expect(tables.r1_settings[0].enabled).toBe(false);
    });

    it('fails closed when the stored settings cannot be read', async () => {
      const tables = untouched(); tables.r1_settings = [];
      const response = await request(appFor('admin', OWNER, tables).app).put('/api/admin/r1/settings').send({ enabled: true });
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'service_unavailable' });
    });
  });

  it('reports a reissue refused for capacity as r1_capacity_exhausted, not a generic transition conflict', async () => {
    const tables = baseTables();
    tables.interview_rounds.push({ id: ROUND, candidate_id: CANDIDATE, created_by: OWNER, status: 'invited', attempts_allowed: 2, attempts_counted: 0, version: 1, expires_at: new Date(Date.now() - 1000).toISOString(), held_minutes: 65 });
    const { app } = appFor('admin', OWNER, tables);
    // A lapsed link's hold stopped counting before any sweep; the database re-checks capacity when it is revived.
    rpc.mockImplementation(async (fn: string) => (fn === 'r1_transition_round' ? { data: { status: 'capacity_exhausted' }, error: null } : { data: null, error: null }));
    const response = await request(app).post(`/api/interview-rounds/${ROUND}/reissue`);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'r1_capacity_exhausted' });
    expect(audits.filter((entry) => entry.metadata?.resource === 'interview_round_reissue')).toHaveLength(0);
  });

  it.each([{ monthly_cap_minutes: 0 }, { pause_line_minutes: 1.5 }, { advance_threshold: 101 }, { hold_threshold: -1 }, { dashboard_minutes: -1 }, { livekit_target: 'elsewhere' }])('rejects invalid settings %#', async (body) => {
    const response = await request(appFor('admin').app).put('/api/admin/r1/settings').send(body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_r1_settings' });
  });
});

describe('R1 internal worker routes', () => {
  afterEach(() => { delete process.env.R1_STAGED_ROLEPLAY_ENABLED; });
  beforeEach(() => {
    process.env.WORKER_CONTEXT_SECRET = SECRET;
    from.mockReset();
    failingTables.clear();
  });

  function readyTables() {
    const tables = baseTables();
    tables.call_sessions.push({ id: SESSION, candidate_id: CANDIDATE, interview_round_id: ROUND, status: 'waiting', mode: 'browser', external_call_id: `screening-${SESSION}` });
    tables.interview_round_attempts.push({ session_id: SESSION, round_id: ROUND, attempt_number: 1, persona_id: 'p1', persona_version: 1, persona_variant: 'a', content_sha: 'b'.repeat(64) });
    return tables;
  }

  it('S02 refuses staged context even when the flag is set; no partial staged admission', async () => {
    process.env.R1_STAGED_ROLEPLAY_ENABLED = 'true';
    const tables = readyTables();
    const response = await request(internalApp(tables).app).post('/api/internal/r1/context')
      .set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'r1_staged_not_ready' });
    expect(tables.r1_admin_log).toEqual([]);
  });

  it('S09 staged context only once the database is ready: hold 85 and the 35-minute notice in force', async () => {
    process.env.R1_STAGED_ROLEPLAY_ENABLED = 'true';
    const notice = (locale: string, version: string, is_active: boolean) => ({ id: `${version}-${locale}`, version, locale, is_active });
    const arrange = (hold: number, stagedActive: boolean) => {
      const tables = readyTables();
      tables.r1_settings[0].admission_hold_minutes = hold;
      tables.interview_round_consent_templates = [
        notice('en-IN', '2026-10-16.1', true), notice('en-IN-x-staff', '2026-10-16.1', true),
        notice('en-IN', '2026-12-02.1', stagedActive), notice('en-IN-x-staff', '2026-12-02.1', stagedActive),
      ];
      return tables;
    };
    for (const [hold, stagedActive] of [[65, false], [85, false], [65, true]] as const) {
      const response = await request(internalApp(arrange(hold, stagedActive)).app).post('/api/internal/r1/context')
        .set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });
      expect(response.status, `${hold} ${stagedActive}`).toBe(503);
      expect(response.body).toEqual({ error: 'r1_staged_not_ready' });
    }
    const tables = arrange(85, true);
    const response = await request(internalApp(tables).app).post('/api/internal/r1/context')
      .set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });
    expect(response.status).toBe(200);
    // The legacy shape, then the one new key last: the worker latches it against its own flag.
    expect(response.text).toBe(JSON.stringify({ first_name: 'Ava', round_id: ROUND,
      attempt_id: SESSION, attempt: tables.interview_round_attempts[0], settings: tables.r1_settings[0], recording: { mode: 'off' },
      roleplay_mode: 'staged_v1' }));
    expect(tables.r1_admin_log).toEqual([]);
  });

  it('S02 legacy context bytes and admin-row count are unchanged', async () => {
    const tables = readyTables();
    const response = await request(internalApp(tables).app).post('/api/internal/r1/context')
      .set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });
    expect(response.text).toBe(JSON.stringify({ first_name: 'Ava', round_id: ROUND,
      attempt_id: SESSION, attempt: tables.interview_round_attempts[0], settings: tables.r1_settings[0], recording: { mode: 'off' } }));
    expect(tables.r1_admin_log).toEqual([]);
  });

  it('requires the worker bearer and a current R1 browser session', async () => {
    const { app, tables } = internalApp(readyTables());
    const body = { room: `screening-${SESSION}` };
    expect((await request(app).post('/api/internal/r1/context').send(body)).status).toBe(401);
    expect((await request(app).post('/api/internal/r1/context').set('authorization', 'Bearer wrong').send(body)).status).toBe(403);
    tables.call_sessions[0].status = 'completed';
    const denied = await request(app).post('/api/internal/r1/context').set('authorization', `Bearer ${SECRET}`).send(body);
    expect(denied.status).toBe(409);
    expect(denied.body.error).toBe('r1_session');
  });

  it('returns only a sanitized first name and writes only validated usage', async () => {
    const tables = readyTables(); tables.candidates[0].name = 'Ava O\'Neil';
    const { app } = internalApp(tables);
    const room = `screening-${SESSION}`;
    const context = await request(app).post('/api/internal/r1/context').set('authorization', `Bearer ${SECRET}`).send({ room });
    expect(context.status).toBe(200);
    expect(context.body.first_name).toBe('Ava');
    expect(JSON.stringify(context.body)).not.toMatch(/resume|o'neil/i);
    expect((await request(app).post('/api/internal/r1/usage').set('authorization', `Bearer ${SECRET}`).send({ room, participant_kind: 'candidate', seconds: -1 })).status).toBe(400);
    expect((await request(app).post('/api/internal/r1/usage').set('authorization', `Bearer ${SECRET}`).send({ room, participant_kind: 'candidate', seconds: 12, event: 'disconnect', event_key: 'first' })).status).toBe(201);
    expect((await request(app).post('/api/internal/r1/usage').set('authorization', `Bearer ${SECRET}`).send({ room, participant_kind: 'candidate', seconds: 12, event: 'disconnect', event_key: 'first' })).status).toBe(200);
    expect(tables.r1_usage_ledger).toHaveLength(1);
    expect((await request(app).post('/api/internal/r1/usage').set('authorization', `Bearer ${SECRET}`).send({ room, participant_kind: 'preflight', seconds: 16, event_key: 'bad' })).status).toBe(400);
  });

  describe('POST context fails closed (a failed read must never become a silent seed-picked persona)', () => {
    const context = (app: express.Express) =>
      request(app).post('/api/internal/r1/context').set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });

    it('returns the server-assigned attempt (persona included) when every read succeeds', async () => {
      const response = await context(internalApp(readyTables()).app);
      expect(response.status).toBe(200);
      expect(response.body.attempt).toMatchObject({ persona_id: 'p1', attempt_number: 1 });
      expect(response.body.attempt_id).toBe(SESSION);
      expect(response.body.settings).toMatchObject({ enabled: true });
    });

    it.each(['interview_round_attempts', 'candidates', 'r1_settings'])(
      'answers 503 service_unavailable, with no attempt and no context, when the %s read fails',
      async (table) => {
        const { app } = internalApp(readyTables());
        failingTables.add(table);
        const response = await context(app);
        expect(response.status).toBe(503);
        expect(response.body).toEqual({ error: 'service_unavailable' });
      },
    );

    it('answers 503 when the attempt the admission created for the session is missing (no 200 with attempt: null)', async () => {
      const tables = readyTables();
      tables.interview_round_attempts.length = 0;
      const response = await context(internalApp(tables).app);
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'service_unavailable' });
      expect('attempt' in response.body).toBe(false);
    });

    it('still refuses a non-R1 or settled session with 409 before any read', async () => {
      const tables = readyTables();
      tables.call_sessions[0].status = 'failed';
      failingTables.add('interview_round_attempts');
      const response = await context(internalApp(tables).app);
      expect(response.status).toBe(409);
      expect(response.body.error).toBe('r1_session');
    });
  });

  describe('POST context projects the recording mode (R1-REC), in its own guarded read', () => {
    const FAKE_R2 = {
      R1_RECORDING_S3_ENDPOINT: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      R1_RECORDING_S3_REGION: 'auto',
      R1_RECORDING_S3_BUCKET: 'ik-r1-recordings',
      R1_RECORDING_S3_ACCESS_KEY_ID: 'fixture-id',
      R1_RECORDING_S3_SECRET_ACCESS_KEY: 'fixture-value',
    };
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const name of [...Object.keys(FAKE_R2), 'R1_ENABLED']) saved[name] = process.env[name];
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    });
    const recordingTables = (mode: string | undefined, consents: string[] | null = ['ai_interview', 'video_audio_recording']) => {
      const tables = readyTables();
      if (mode !== undefined) tables.r1_settings[0].recording_mode = mode;
      tables.interview_round_consents = consents ? [{ id: 'consent-1', round_id: ROUND, consents, withdrawn_at: null }] : [];
      return tables;
    };
    const context = (app: express.Express) =>
      request(app).post('/api/internal/r1/context').set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });

    it('is off by default: the storage secrets are not set', async () => {
      for (const name of Object.keys(FAKE_R2)) delete process.env[name];
      const response = await context(internalApp(recordingTables('av')).app);
      expect(response.status).toBe(200);
      expect(response.body.recording).toEqual({ mode: 'off' });
      // The rest of the start context is untouched.
      expect(response.body.attempt).toMatchObject({ persona_id: 'p1' });
    });

    it.each([['audio'], ['av']])('answers %s only when every lock is open', async (mode) => {
      Object.assign(process.env, FAKE_R2);
      const response = await context(internalApp(recordingTables(mode)).app);
      expect(response.status).toBe(200);
      expect(response.body.recording).toEqual({ mode });
    });

    it.each([
      ['recording_mode is off', () => recordingTables('off'), undefined],
      ['recording_mode is not a mode', () => recordingTables('video'), undefined],
      ['recording_mode is not migrated yet (no column)', () => recordingTables(undefined), undefined],
      ['the round has no live consent', () => recordingTables('av', null), undefined],
      ['the live consent lacks video_audio_recording', () => recordingTables('av', ['ai_interview', 'ai_evaluation']), undefined],
      ['R1 itself is off', () => recordingTables('av'), () => { process.env.R1_ENABLED = 'false'; }],
      ['the storage config is invalid', () => recordingTables('av'), () => { process.env.R1_RECORDING_S3_REGION = 'nowhere'; }],
      ['the storage config is partial', () => recordingTables('av'), () => { delete process.env.R1_RECORDING_S3_BUCKET; }],
    ])('answers off when %s', async (_name, arrange, tweak) => {
      Object.assign(process.env, FAKE_R2);
      tweak?.();
      const response = await context(internalApp(arrange()).app);
      expect(response.status).toBe(200);
      expect(response.body.recording).toEqual({ mode: 'off' });
    });

    it('a withdrawn consent (no live row) is off', async () => {
      Object.assign(process.env, FAKE_R2);
      const tables = recordingTables('av');
      tables.interview_round_consents[0].withdrawn_at = '2026-10-12T09:00:00.000Z';
      expect((await context(internalApp(tables).app)).body.recording).toEqual({ mode: 'off' });
    });

    it('a failing recording read leaves /context a 200 with mode off (it never turns into a 503)', async () => {
      Object.assign(process.env, FAKE_R2);
      const { app } = internalApp(recordingTables('av'));
      failingTables.add('interview_round_consents');
      const response = await context(app);
      expect(response.status).toBe(200);
      expect(response.body.recording).toEqual({ mode: 'off' });
      expect(response.body.attempt).toMatchObject({ persona_id: 'p1' });
    });

    it('a throwing recording read is off too, and the required reads still fail closed', async () => {
      Object.assign(process.env, FAKE_R2);
      const tables = recordingTables('av');
      from.mockImplementation((table: string) => {
        if (table === 'interview_round_consents') throw new Error('connection refused');
        return query(table, tables);
      });
      const response = await context(express().use(express.json()).use('/api/internal/r1', r1InternalRouter));
      expect(response.status).toBe(200);
      expect(response.body.recording).toEqual({ mode: 'off' });
      failingTables.add('interview_round_attempts');
      expect((await context(express().use(express.json()).use('/api/internal/r1', r1InternalRouter))).status).toBe(503);
    });
  });

  describe('POST usage clamps a residency-timeout exit instead of losing its ledger row', () => {
    const usage = (app: express.Express, body: Record<string, unknown>) =>
      request(app).post('/api/internal/r1/usage').set('authorization', `Bearer ${SECRET}`)
        .send({ room: `screening-${SESSION}`, ...body });
    const recorded = () => {
      const call = rpc.mock.calls.filter(([fn]) => fn === 'r1_record_usage').at(-1);
      return call?.[1] as Record<string, any> | undefined;
    };

    it.each([
      [2190, 2190],
      [2191, 2190],
      [2205.7, 2190],
      [3600, 2190],
      [1799.5, 1799.5],
      [0, 0],
    ])('accepts seconds=%s for a disconnect row and records %s', async (seconds, expected) => {
      rpc.mockClear();
      const { app, tables } = internalApp(readyTables());
      const response = await usage(app, { participant_kind: 'agent', event: 'disconnect', seconds, event_key: `exit-${String(seconds).replace('.', '_')}` });
      expect(response.status).toBe(201);
      expect(response.body).toEqual({ ok: true, duplicate: false });
      expect(recorded()).toMatchObject({ p_seconds: expected, p_participant_kind: 'agent', p_event: 'disconnect', p_session_id: SESSION });
      expect(tables.r1_usage_ledger).toHaveLength(1);
    });

    it('clamps for the candidate and manual_test kinds as well', async () => {
      for (const participant_kind of ['candidate', 'manual_test']) {
        rpc.mockClear();
        const { app } = internalApp(readyTables());
        expect((await usage(app, { participant_kind, event: 'disconnect', seconds: 2300, event_key: `k-${participant_kind}` })).status).toBe(201);
        expect(recorded()!.p_seconds).toBe(2190);
      }
    });

    it.each([
      [2190, 2190],
      [2460, 2460],
      [2490, 2490],
      [2491, 2490],
      [3600, 2490],
    ])('S08 staged: with R1_STAGED_ROLEPLAY_ENABLED the bound is 2490 s (0147), seconds=%s records %s', async (seconds, expected) => {
      process.env.R1_STAGED_ROLEPLAY_ENABLED = 'true';
      rpc.mockClear();
      const { app } = internalApp(readyTables());
      const response = await usage(app, { participant_kind: 'agent', event: 'disconnect', seconds, event_key: `staged-${seconds}` });
      expect(response.status).toBe(201);
      expect(recorded()).toMatchObject({ p_seconds: expected });
    });

    it('S08 legacy: the flag off (unset, false or any other value) keeps the 2190 s clamp exactly', async () => {
      for (const value of [undefined, 'false', '1', 'TRUE']) {
        if (value === undefined) delete process.env.R1_STAGED_ROLEPLAY_ENABLED;
        else process.env.R1_STAGED_ROLEPLAY_ENABLED = value;
        rpc.mockClear();
        const { app } = internalApp(readyTables());
        expect((await usage(app, { participant_kind: 'candidate', event: 'disconnect', seconds: 2490, event_key: `legacy-${value}` })).status).toBe(201);
        expect(recorded()!.p_seconds, String(value)).toBe(2190);
      }
      delete process.env.R1_STAGED_ROLEPLAY_ENABLED;
    });

    it('S08: the staged flag never stretches the 15 s preflight bound', async () => {
      process.env.R1_STAGED_ROLEPLAY_ENABLED = 'true';
      rpc.mockClear();
      const { app } = internalApp(readyTables());
      const response = await usage(app, { participant_kind: 'preflight', event: 'connect', seconds: 16, event_key: 'staged-pf' });
      expect(response.status).toBe(400);
      expect(recorded()).toBeUndefined();
    });

    it('answers the RPC business status truthfully: a refused ledger write is never a 201', async () => {
      // r1_record_usage (0147) answers {status:'ok', duplicate} or a refusal; a refusal records nothing.
      const answer = (data: unknown) => {
        const { app } = internalApp(readyTables());
        rpc.mockImplementation(async (fn: string) => (fn === 'r1_record_usage' ? { data, error: null } : { data: null, error: null }));
        return usage(app, { participant_kind: 'agent', event: 'disconnect', seconds: 600, event_key: 'status-check' });
      };
      for (const [data, status, body] of [
        [{ status: 'ok', duplicate: false }, 201, { ok: true, duplicate: false }],
        [{ status: 'ok', duplicate: true }, 200, { ok: true, duplicate: true }],
        [{ status: 'session_invalid' }, 409, { error: 'r1_session' }],
        [{ status: 'invalid_usage' }, 400, { error: 'invalid_usage' }],
        [{ duplicate: false }, 503, { error: 'service_unavailable' }],
        [{ status: 'something_new' }, 503, { error: 'service_unavailable' }],
        [null, 503, { error: 'service_unavailable' }],
      ] as const) {
        const response = await answer(data);
        expect(response.status, JSON.stringify(data)).toBe(status);
        expect(response.body, JSON.stringify(data)).toEqual(body);
      }
    });

    it('still refuses what is not a usable number, an unknown kind, a bad key, a stale clock, and a long preflight', async () => {
      const { app } = internalApp(readyTables());
      const base = { participant_kind: 'candidate', event: 'disconnect', seconds: 12, event_key: 'ok-key' };
      for (const bad of [
        { seconds: -1 },
        { seconds: Number.NaN },
        { seconds: null },
        { seconds: '1900' },
        { seconds: 1e999 },
        { participant_kind: 'recruiter' },
        { event_key: 'has space' },
        { event_key: '' },
        { occurred_at: '2000-01-01T00:00:00Z' },
        { participant_kind: 'preflight', seconds: 16 },
      ]) {
        rpc.mockClear();
        const response = await usage(app, { ...base, ...bad });
        expect(response.status, JSON.stringify(bad)).toBe(400);
        expect(response.body).toEqual({ error: 'invalid_usage' });
        expect(recorded()).toBeUndefined();
      }
      rpc.mockClear();
      expect((await usage(app, { ...base, participant_kind: 'preflight', seconds: 15, event_key: 'pf' })).status).toBe(201);
      expect(recorded()!.p_seconds).toBe(15);
    });
  });

  describe('admin-log ordering contract (PR-4b must post BEFORE the terminal transition)', () => {
    const post = (app: express.Express, body: Record<string, unknown>) =>
      request(app).post('/api/internal/r1/admin-log').set('authorization', `Bearer ${SECRET}`)
        .send({ room: `screening-${SESSION}`, ...body });
    const facts = {
      event_type: 'session_facts',
      payload: {
        roleplay_seconds: 700, talk_share_pct: 50, longest_monologue_seconds: 40, barge_in_count: 0,
        question_count: 8, interruption_count: 0, first_audio_p95_ms: 2000,
      },
    };

    it('accepts session_facts while the session is waiting or in progress', async () => {
      const tables = readyTables();
      const { app } = internalApp(tables);
      expect((await post(app, facts)).status).toBe(201);
      tables.call_sessions[0].status = 'in_progress';
      expect((await post(app, facts)).status).toBe(201);
      expect(tables.r1_admin_log).toHaveLength(2);
      expect(tables.r1_admin_log[0]).toMatchObject({ session_id: SESSION, round_id: ROUND, event_type: 'session_facts' });
    });

    it('accepts every canonical row the worker posts and stores its payload untouched (pins and bookkeeping keys ride along)', async () => {
      const tables = readyTables();
      const { app } = internalApp(tables);
      const pins = { persona_id: 'p4_research_scholar', persona_source: 'attempt' };
      const canonical = [
        { event_type: 'need_revealed', turn_index: 12, payload: { pins, need: 'H1', probed_turn: 10, revealed_turn: 12 } },
        { event_type: 'family_delivered', turn_index: 21, family_id: 'F1', payload: { pins, move_id: 'F1-ANCHOR', slip_seconds: 5 } },
        { event_type: 'counter_delivered', turn_index: 23, family_id: 'F1', payload: { pins, move_id: 'F1-COUNTER', slip_seconds: 3 } },
        { event_type: 'push_delivered', turn_index: 15, family_id: 'F3', payload: { pins, move_id: 'F3-PUSH', slip_seconds: 0 } },
        { event_type: 'discount_detected', turn_index: 22, payload: { pins, amount_usd: 500, conditional: true, value_before: true } },
        { event_type: 'guard_hit', turn_index: 24, payload: { pins, kind: 'control', rule: 'vendor' } },
        { event_type: 'time_cue', payload: { pins, roleplay_seconds: 660 } },
        facts,
      ];
      for (const body of canonical) expect((await post(app, body)).status, body.event_type).toBe(201);
      expect(tables.r1_admin_log).toHaveLength(canonical.length);
      expect(tables.r1_admin_log[1]).toMatchObject({
        event_type: 'family_delivered', family_id: 'F1', turn_index: 21,
        payload: { move_id: 'F1-ANCHOR', slip_seconds: 5 },
      });
      // An explicit null turn_index / family_id (a row with no transcript turn, e.g. session_facts or the
      // time cue) is stored as NULL, exactly like an omitted one; a negative or fractional index is not.
      expect((await post(app, { event_type: 'time_cue', turn_index: null, family_id: null, payload: { roleplay_seconds: 661 } })).status).toBe(201);
      expect(tables.r1_admin_log.at(-1)).toMatchObject({ event_type: 'time_cue', turn_index: null, family_id: null });
      expect((await post(app, { event_type: 'time_cue', turn_index: -1, payload: {} })).status).toBe(400);
      expect((await post(app, { event_type: 'time_cue', turn_index: 1.5, payload: {} })).status).toBe(400);
      // A stray event type is still refused: the worker cannot invent rows the scorer reads.
      expect((await post(app, { event_type: 'free_text', payload: {} })).status).toBe(400);
    });

    it.each(['completed', 'failed', 'cancelled', 'expired'])(
      'refuses session_facts with 409 r1_session once the session is %s: the row would arrive too late to be scored',
      async (status) => {
        const tables = readyTables();
        tables.call_sessions[0].status = status;
        const { app } = internalApp(tables);
        const response = await post(app, facts);
        expect(response.status).toBe(409);
        expect(response.body.error).toBe('r1_session');
        expect(tables.r1_admin_log).toHaveLength(0);
      },
    );

    it('applies the same ordering to every admin-log event type, not only session_facts', async () => {
      const tables = readyTables();
      tables.call_sessions[0].status = 'completed';
      const { app } = internalApp(tables);
      for (const event_type of ['need_revealed', 'family_delivered', 'push_delivered', 'counter_delivered', 'discount_detected', 'guard_hit', 'time_cue']) {
        expect((await post(app, { event_type })).status, event_type).toBe(409);
      }
      expect(tables.r1_admin_log).toHaveLength(0);
    });

    it('documents the contract where the worker author will read it', () => {
      const parser = readFileSync(path.resolve(here, '../lib/r1/admin-log.ts'), 'utf8');
      expect(parser).toContain('ORDERING CONTRACT');
      expect(parser).toContain('BEFORE the session\'s terminal transition');
      const runbook = readFileSync(path.resolve(here, '../../../../docs/runbooks/r1-operations.md'), 'utf8');
      expect(runbook).toContain('Ordering: post everything BEFORE the terminal transition');
    });
  });

  it.each(['\u{1f600}', 'Robert; DROP TABLE candidates;--', 'a'.repeat(100), 'नमस्ते'])('falls back safely for unsafe worker names: %s', async (name) => {
    const tables = readyTables(); tables.candidates[0].name = name;
    const response = await request(internalApp(tables).app).post('/api/internal/r1/context').set('authorization', `Bearer ${SECRET}`).send({ room: `screening-${SESSION}` });
    expect(response.status).toBe(200);
    expect(response.body.first_name).toBe('there');
  });
});
