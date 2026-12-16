/**
 * DELETE /api/roles/:id — three outcomes, and why it is not one.
 *
 * `screening_v2.roles` is referenced six ways and the foreign keys disagree:
 * `candidates.role_id` and `call_sessions.role_id` are ON DELETE SET NULL,
 * `role_scorecards` is CASCADE, and `ashby_job_mappings.role_id` is NOT NULL
 * ON DELETE RESTRICT. So a plain delete would detach every candidate who ever
 * applied for a job from the job they applied for — the record survives and
 * stops saying what it was for — and would cascade away the scorecard the
 * historical assessments were scored against.
 *
 * These tests exist because that damage is INVISIBLE from the operator's side:
 * the card disappears either way.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequireAuth, mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { finalErrorHandler } from '../lib/validation.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/audit.js', () => ({ recordAudit: vi.fn().mockResolvedValue(undefined) }));

const { rolesRouter } = await import('../routes/roles.js');
const { supabase } = await import('../lib/supabase.js');
const { recordAudit } = await import('../lib/audit.js');

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = { Authorization: `Bearer ${JWT}` };
const OWNER = '00000000-0000-4000-8000-0000000000ff';
const ROLE = '11111111-1111-4111-8111-111111111111';

/** Per-table behaviour for one test. */
interface Scenario {
  /** The ownership read. `null` = not found / not owned. */
  role: { id: string } | null;
  /** LIVE mappings (`archived_at is null`). */
  mappings: number;
  /** Mappings deleted in Mission Control — archived rows (0109), still holding the role. */
  archivedMappings?: number;
  candidates: number;
  sessions: number;
  /** Rows the update/delete write reports back. */
  written?: { id: string } | null;
  /** 0208: live mappings naming the role as their cold/warm bot (rows of the lane read). */
  laneRows?: Array<Record<string, unknown>>;
  /** 0208: ARCHIVED mappings naming the role in a lane column. */
  archivedLaneMappings?: number;
}
let scenario: Scenario;
/** Every table a request touched, with the operation. */
let touched: Array<{
  table: string;
  op: string;
  filters: Array<[string, unknown]>;
  /** What an update/delete actually WROTE. Recorded AND asserted — see below. */
  payload?: Record<string, unknown>;
}>;

/**
 * The tables this route is allowed to read, and what each one answers.
 *
 * THE MAP THROWS ON ANYTHING ELSE, and that is the point. The first version
 * returned `counts[table] ?? 0` — so when the route asked for `sessions`, a
 * relation that does not exist (it is `call_sessions`), the mock cheerfully
 * answered "0 rows" and every test passed while production answered 500 on
 * every single delete. A reviewer found it; no test could have.
 *
 * PostgREST answers PGRST205 for an unknown relation, so the mock does the
 * nearest thing available to it: it refuses loudly.
 */
const KNOWN_TABLES = ['roles', 'ashby_job_mappings', 'candidates', 'call_sessions'];

function chain(table: string): any {
  if (!KNOWN_TABLES.includes(table)) {
    throw new Error(
      `PGRST205: relation "screening_v2.${table}" does not exist — ` +
        `the route asked for a table this schema has never had`,
    );
  }
  const call: (typeof touched)[number] = { table, op: 'select', filters: [] };
  touched.push(call);
  /**
   * Resolved when the query is AWAITED, after every filter is on it. An
   * UNFILTERED mapping count answers live + archived, because that is what
   * the table really holds — so a route that forgot `.is('archived_at', null)`
   * would see the deleted mapping and wrongly refuse.
   */
  const countFor = (): number => {
    if (table === 'ashby_job_mappings') {
      const has = (key: string) => call.filters.some(([col]) => col === key);
      // 0208: the lane-column reads (an `or` over cold_role_id / warm_role_id).
      if (has('or')) return has('archived_at not is') ? scenario.archivedLaneMappings ?? 0 : (scenario.laneRows ?? []).length;
      if (has('archived_at not is')) return scenario.archivedMappings ?? 0;
      if (has('archived_at is')) return scenario.mappings;
      return scenario.mappings + (scenario.archivedMappings ?? 0);
    }
    if (table === 'candidates') return scenario.candidates;
    if (table === 'call_sessions') return scenario.sessions;
    return 0;
  };
  const self: any = {
    select(_cols?: string, opts?: { count?: string; head?: boolean }) {
      // A HEAD+count read is the reference check; anything else is a row read.
      if (opts?.count) self.__counted = true;
      return self;
    },
    eq(col: string, val: unknown) {
      call.filters.push([col, val]);
      return self;
    },
    is(col: string, val: unknown) {
      call.filters.push([`${col} is`, val]);
      return self;
    },
    not(col: string, op: string, val: unknown) {
      call.filters.push([`${col} not ${op}`, val]);
      return self;
    },
    or(expr: string) {
      call.filters.push(['or', expr]);
      return self;
    },
    update(payload: Record<string, unknown>) {
      call.op = 'update';
      // ON THE CALL, not on `self`. It used to land on the builder, which no
      // assertion ever read — so `update({ is_active: false })` could become
      // `{ is_active: true }`, silently UN-archiving a role, with the whole
      // suite green. A mock that records something nothing reads is just a
      // slower way of not testing it.
      call.payload = payload;
      return self;
    },
    delete() {
      call.op = 'delete';
      return self;
    },
    maybeSingle: () =>
      Promise.resolve({
        data:
          call.op === 'select'
            ? scenario.role
            : scenario.written === undefined
              ? { id: ROLE }
              : scenario.written,
        error: null,
      }),
    then: (res: (v: unknown) => unknown) =>
      Promise.resolve({
        count: self.__counted ? countFor() : 0,
        data: !self.__counted && call.filters.some(([col]) => col === 'or') ? scenario.laneRows ?? [] : [],
        error: null,
      }).then(res),
  };
  return self;
}

function app(appRole: AuthUser['appRole'] = 'interviewer') {
  const user: AuthUser = {
    id: OWNER,
    email: 'r@example.com',
    aal: 'aal2',
    active: true,
    appRole,
    orgId: null,
  };
  const a = express();
  a.use(express.json());
  a.use(createRequireAuth({ getUser: mockAuthGetUser(user, JWT) }));
  a.use('/api/roles', rolesRouter);
  a.use(finalErrorHandler);
  return a;
}

const del = (role = 'interviewer' as AuthUser['appRole']) =>
  request(app(role)).delete(`/api/roles/${ROLE}`).set(AUTH);

beforeEach(() => {
  touched = [];
  scenario = { role: { id: ROLE }, mappings: 0, candidates: 0, sessions: 0 };
  vi.mocked(supabase.from).mockImplementation((t: string) => chain(t) as never);
  vi.mocked(recordAudit).mockResolvedValue(undefined as never);
});
afterEach(() => vi.clearAllMocks());

describe('DELETE /api/roles/:id', () => {
  it('DELETES a role nothing references', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ outcome: 'deleted' });
    expect(touched.some((t) => t.table === 'roles' && t.op === 'delete')).toBe(true);
  });

  it('ARCHIVES rather than deletes when candidates reference it', async () => {
    // THE WHOLE POINT. `candidates.role_id` is ON DELETE SET NULL, so a hard
    // delete would leave every screened candidate pointing at nothing — the
    // row survives and silently stops saying which job it was for.
    scenario.candidates = 12;
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('archived');
    expect(res.body.candidates).toBe(12);
    const write = touched.find((t) => t.table === 'roles' && t.op === 'update');
    expect(write, 'it must UPDATE, never delete').toBeTruthy();
    // AND WHAT IT WROTE. Asserting only that an update happened let the
    // payload be inverted — archiving by setting `is_active: true`.
    expect(write?.payload).toEqual({ is_active: false });
    expect(touched.some((t) => t.table === 'roles' && t.op === 'delete')).toBe(false);
  });

  it('READS call_sessions, the table that actually exists', async () => {
    // `from('sessions')` was the only one in the whole API and PostgREST
    // answers PGRST205 for it, so every delete and archive returned 500 and
    // the feature was inert 100% of the time. The mock above now refuses an
    // unknown relation, which is what makes this assertion meaningful rather
    // than decorative.
    await del();
    expect(touched.map((t) => t.table)).toContain('call_sessions');
    expect(touched.map((t) => t.table)).not.toContain('sessions');
  });

  it('ARCHIVES when only sessions reference it', async () => {
    // Sessions outlive candidates in some flows, and a call record that no
    // longer names its role is just as lossy.
    scenario.sessions = 3;
    const res = await del();
    expect(res.body.outcome).toBe('archived');
    expect(res.body.sessions).toBe(3);
  });

  it('REFUSES when an Ashby job is mapped to it, and changes nothing', async () => {
    // That key is ON DELETE RESTRICT, so the database would refuse anyway —
    // answering with the reason beats surfacing a constraint error, and the
    // message names the screen where the mapping can be removed.
    scenario.mappings = 1;
    const res = await del();
    expect(res.status).toBe(409);
    // Names the screen by its user-facing name (renamed from "Ashby Mission Control").
    expect(res.body.error.message).toMatch(/Ashby Live Jobs/);
    expect(res.body.error.message).not.toMatch(/Mission Control/);
    expect(touched.some((t) => t.table === 'roles' && t.op !== 'select')).toBe(false);
  });

  it('ARCHIVES — does not refuse — when only a DELETED Ashby mapping references it', async () => {
    // Deleting a mapping in Mission Control archives it (0109); the row stays
    // and RESTRICT still blocks a hard delete. Answering "remove the mapping
    // in Ashby Mission Control first" would send the operator to a screen
    // where there is nothing left to remove.
    scenario.archivedMappings = 1;
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('archived');
    expect(res.body.reason).toBe('deleted_ashby_mapping_exists');
    expect(res.body.deleted_ashby_mappings).toBe(1);
    const write = touched.find((t) => t.table === 'roles' && t.op === 'update');
    expect(write?.payload).toEqual({ is_active: false });
    expect(touched.some((t) => t.table === 'roles' && t.op === 'delete')).toBe(false);
  });

  it('still REFUSES a live mapping when a deleted one exists as well', async () => {
    scenario.mappings = 1;
    scenario.archivedMappings = 2;
    const res = await del();
    expect(res.status).toBe(409);
    expect(touched.some((t) => t.table === 'roles' && t.op !== 'select')).toBe(false);
  });

  it('keeps the candidates reason when candidates AND a deleted mapping reference it', async () => {
    scenario.candidates = 5;
    scenario.archivedMappings = 1;
    const res = await del();
    expect(res.body.outcome).toBe('archived');
    expect(res.body.reason).toBe('candidates_or_sessions_exist');
  });

  it('SCOPES EVERY roles OPERATION to the caller for an interviewer', async () => {
    // `.find()` returned the first roles entry — the ownership READ — so both
    // write-side `.eq('owner_id', …)` guards could be deleted with the suite
    // green. The read already 404s a non-owner, so those are defence in depth
    // against a TOCTOU, which is exactly the kind of guard that rots unnoticed.
    await del('interviewer');
    const roleOps = touched.filter((t) => t.table === 'roles');
    expect(roleOps.length).toBeGreaterThan(1);
    for (const op of roleOps) {
      expect(op.filters, `${op.op} must be owner-scoped`).toContainEqual(['owner_id', OWNER]);
    }
  });

  it('SCOPES THE ARCHIVE WRITE too', async () => {
    scenario.candidates = 4;
    await del('interviewer');
    const write = touched.find((t) => t.table === 'roles' && t.op === 'update');
    expect(write?.filters).toContainEqual(['owner_id', OWNER]);
  });

  it('does NOT scope an admin to their own roles', async () => {
    await del('admin');
    for (const op of touched.filter((t) => t.table === 'roles')) {
      expect(op.filters.some(([col]) => col === 'owner_id')).toBe(false);
    }
  });

  it('404s a role the caller does not own, without touching anything', async () => {
    scenario.role = null;
    const res = await del();
    expect(res.status).toBe(404);
    expect(touched.some((t) => t.op !== 'select')).toBe(false);
  });

  it('refuses a viewer', async () => {
    const res = await del('viewer');
    expect(res.status).toBe(403);
  });

  it('REPORTS a dead audit sink rather than swallowing it', async () => {
    // The row is already gone by the time the audit runs, so this is a loud
    // failure rather than a prevented one — the same convention `POST /` and
    // `PUT /:id` use in this file. Worth pinning either way: a delete whose
    // record was lost is the one an operator will most want to look up.
    vi.mocked(recordAudit).mockRejectedValue(new Error('sink down') as never);
    const res = await del();
    expect(res.status).toBe(500);
  });

  it('reports a dead audit sink on the ARCHIVE branch as well', async () => {
    // The test above runs the default scenario, which takes the DELETE path,
    // so the archive branch's own catch was never executed. Two branches, two
    // audit writes, and only one of them was covered.
    scenario.candidates = 7;
    vi.mocked(recordAudit).mockRejectedValue(new Error('sink down') as never);
    const res = await del();
    expect(res.status).toBe(500);
  });
});

describe('0208: cold / warm bot columns count as "in use"', () => {
  it('a live job\'s cold bot cannot be deleted: 409 with the reason, nothing written', async () => {
    scenario.laneRows = [{ label: 'Program Advisor', role_id: 'other', cold_role_id: ROLE, warm_role_id: null }];
    const res = await request(app()).delete(`/api/roles/${ROLE}`).set(AUTH);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/cold or warm bot of an Ashby job/);
    expect(touched.some((c) => c.op === 'delete' || c.op === 'update')).toBe(false);
  });

  it('an archived job that named it as a lane bot is history: archived, not deleted', async () => {
    scenario.archivedLaneMappings = 1;
    const res = await request(app()).delete(`/api/roles/${ROLE}`).set(AUTH);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: 'archived', reason: 'deleted_ashby_mapping_exists', deleted_ashby_mappings: 1 });
  });
});
