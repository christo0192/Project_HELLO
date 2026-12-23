/**
 * 0169: bot_type on create / update, and the two new agent actions
 * (POST /api/roles/:id/duplicate, POST /api/roles/:id/archive).
 *
 * A small in-memory fake of the tables these routes touch. It refuses any
 * other table (PostgREST would answer PGRST205), and records every write so a
 * test can assert what was NOT written (no Ashby mapping is ever copied).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequireAuth, mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { finalErrorHandler } from '../lib/validation.js';
import { hashRoleScorecard } from '../lib/scorecards/domain.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/audit.js', () => ({ recordAudit: vi.fn().mockResolvedValue(undefined) }));
// Question parts are scheduled in the background; keep them inert here.
vi.mock('../lib/question-parts-jobs.js', () => ({
  questionPartsEnabled: () => false,
  scheduleRoleQuestionParts: vi.fn(async () => undefined),
}));

const { rolesRouter, duplicateAgentName } = await import('../routes/roles.js');
const { supabase } = await import('../lib/supabase.js');
const { recordAudit } = await import('../lib/audit.js');

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = { Authorization: `Bearer ${JWT}` };
const OWNER = '00000000-0000-4000-8000-0000000000ff';
const OTHER = '00000000-0000-4000-8000-0000000000ee';
const SRC = '11111111-1111-4111-8111-111111111111';
const R1 = '22222222-2222-4222-8222-222222222222';
const V_SRC = '33333333-3333-4333-8333-333333333333';
const LIB = ['44444444-4444-4444-8444-444444444441', '44444444-4444-4444-8444-444444444442'];

type Row = Record<string, any>;
interface Db {
  roles: Row[];
  ashby_job_mappings: Row[];
  role_scorecard_versions: Row[];
  role_scorecard_version_metrics: Row[];
}
let db: Db;
let writes: Array<{ table: string; op: string; payload?: unknown }>;
let failInsert: Set<string>;
let failRoleDelete: boolean;
let idSeq: number;

const RUBRIC = { 1: 'weak', 2: 'fair', 3: 'good', 4: 'strong' };

function seed(): Db {
  return {
    roles: [
      {
        id: SRC, title: 'Sales Program Advisor US', agent_name: 'US advisor', jd: 'JD text',
        required_skills: ['sales'], screening_template: [{ id: 'q1', question: 'Tell me about your sales experience?' }],
        interviewer_instructions: 'Be kind', bot_type: 'warm', interest_check: false, interview_kind: null,
        is_active: false, owner_id: OWNER, active_scorecard_version_id: V_SRC,
      },
      {
        id: R1, title: 'R1 Role play', agent_name: null, jd: null, required_skills: [], screening_template: [],
        interviewer_instructions: '', bot_type: null, interest_check: false, interview_kind: 'sales_r1',
        is_active: true, owner_id: OWNER, active_scorecard_version_id: null,
      },
    ],
    ashby_job_mappings: [],
    role_scorecard_versions: [{ id: V_SRC, role_id: SRC, version: 3, configuration_hash: 'h' }],
    role_scorecard_version_metrics: [
      { id: 'm-1', scorecard_version_id: V_SRC, library_metric_id: LIB[0], metric_key: 'profile_relevance', name: 'Profile relevance', instruction: 'custom A', rubric: RUBRIC, weight_bps: 6000, display_order: 0 },
      { id: 'm-2', scorecard_version_id: V_SRC, library_metric_id: LIB[1], metric_key: 'communication', name: 'Communication', instruction: 'custom B', rubric: RUBRIC, weight_bps: 4000, display_order: 1 },
    ],
  };
}

function chain(table: string): any {
  if (!(table in db)) throw new Error(`PGRST205: relation "screening_v2.${table}" does not exist`);
  const q: { op: string; filters: Array<[string, string, unknown]>; payload?: any; count: boolean; desc: boolean } = {
    op: 'select', filters: [], count: false, desc: false,
  };
  const rows = () => (db as any)[table] as Row[];
  const match = (r: Row) =>
    q.filters.every(([kind, col, val]) =>
      kind === 'or'
        // PostgREST `or=(a.eq.x,b.eq.y)`: any one condition.
        ? col.split(',').some((c) => { const [k, , v] = c.split('.'); return String(r[k] ?? '') === v; })
        : kind === 'eq' ? r[col] === val : kind === 'is' ? (r[col] ?? null) === val : (r[col] ?? null) !== val);
  const exec = (one: boolean) => {
    if (q.op === 'insert') {
      if (failInsert.has(table)) return { data: null, error: { message: `insert ${table} failed` } };
      const list = (Array.isArray(q.payload) ? q.payload : [q.payload]).map((p: Row) => {
        const row: Row = { id: p.id ?? `new-${++idSeq}`, ...p };
        if (table === 'roles') {
          // the 0169 sync trigger and the column defaults
          row.bot_type = p.bot_type ?? null;
          row.interest_check = row.bot_type === 'cold';
          row.interview_kind = null;
          row.active_scorecard_version_id = null;
          row.is_active = p.is_active ?? true;
        }
        return row;
      });
      rows().push(...list);
      writes.push({ table, op: 'insert', payload: q.payload });
      return { data: one ? list[0] : list, error: null };
    }
    if (q.op === 'update') {
      const hit = rows().filter(match);
      hit.forEach((r) => Object.assign(r, q.payload));
      writes.push({ table, op: 'update', payload: q.payload });
      return { data: one ? hit[0] ?? null : hit, error: null };
    }
    if (q.op === 'delete') {
      if (table === 'roles' && failRoleDelete) return { data: null, error: { message: 'delete failed' } };
      const hit = rows().filter(match);
      (db as any)[table] = rows().filter((r) => !match(r));
      if (table === 'roles') {
        const ids = new Set(hit.map((r) => r.id));
        const vids = new Set(db.role_scorecard_versions.filter((v) => ids.has(v.role_id)).map((v) => v.id));
        db.role_scorecard_versions = db.role_scorecard_versions.filter((v) => !ids.has(v.role_id));
        db.role_scorecard_version_metrics = db.role_scorecard_version_metrics.filter((m) => !vids.has(m.scorecard_version_id));
      }
      writes.push({ table, op: 'delete' });
      return { data: one ? hit[0] ?? null : hit, error: null };
    }
    let hit = rows().filter(match);
    if (q.desc) hit = [...hit].sort((a, b) => b.version - a.version);
    if (q.count) return { count: hit.length, data: null, error: null };
    return { data: one ? hit[0] ?? null : hit, error: null };
  };
  const self: any = {
    select(_cols?: string, opts?: { count?: string }) { if (opts?.count) q.count = true; return self; },
    eq(col: string, val: unknown) { q.filters.push(['eq', col, val]); return self; },
    is(col: string, val: unknown) { q.filters.push(['is', col, val]); return self; },
    not(col: string, _op: string, val: unknown) { q.filters.push(['not', col, val]); return self; },
    or(expr: string) { q.filters.push(['or', expr, null]); return self; },
    order(_col: string, opts?: { ascending?: boolean }) { if (opts?.ascending === false) q.desc = true; return self; },
    limit() { return self; },
    insert(p: unknown) { q.op = 'insert'; q.payload = p; return self; },
    update(p: unknown) { q.op = 'update'; q.payload = p; return self; },
    delete() { q.op = 'delete'; return self; },
    maybeSingle: () => Promise.resolve(exec(true)),
    single: () => Promise.resolve(exec(true)),
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(exec(false)).then(res, rej),
  };
  return self;
}

function app(appRole: AuthUser['appRole'] = 'interviewer') {
  const user: AuthUser = { id: OWNER, email: 'r@example.com', aal: 'aal2', active: true, appRole, orgId: null };
  const a = express();
  a.use(express.json());
  a.use(createRequireAuth({ getUser: mockAuthGetUser(user, JWT) }));
  a.use('/api/roles', rolesRouter);
  a.use(finalErrorHandler);
  return a;
}

beforeEach(() => {
  db = seed();
  writes = [];
  failInsert = new Set();
  failRoleDelete = false;
  idSeq = 0;
  vi.mocked(supabase.from).mockImplementation((t: string) => chain(t) as never);
  vi.mocked(recordAudit).mockResolvedValue(undefined as never);
});
afterEach(() => vi.clearAllMocks());

const roleWrites = (op: string) => writes.filter((w) => w.table === 'roles' && w.op === op);

describe('bot_type on create and update', () => {
  it('create sends bot_type only when given (an older tab without it has no key)', async () => {
    await request(app()).post('/api/roles').set(AUTH).send({ title: 'A' }).expect(201);
    expect(roleWrites('insert')[0].payload).not.toHaveProperty('bot_type');
    await request(app()).post('/api/roles').set(AUTH).send({ title: 'B', bot_type: 'reactivation' }).expect(201);
    expect(roleWrites('insert')[1].payload).toMatchObject({ bot_type: 'reactivation' });
  });

  it('create refuses an unknown type', async () => {
    const res = await request(app()).post('/api/roles').set(AUTH).send({ title: 'A', bot_type: 'hot' });
    expect(res.status).toBe(400);
    expect(roleWrites('insert')).toHaveLength(0);
  });

  it('update writes bot_type (and null) and marks the audit row', async () => {
    await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold' }).expect(200);
    expect(roleWrites('update')[0].payload).toEqual({ bot_type: 'cold' });
    expect(vi.mocked(recordAudit).mock.calls[0][3]).toEqual({ metadata: { role_id: SRC, bot_type_changed: true } });
    await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: null }).expect(200);
    expect(roleWrites('update')[1].payload).toEqual({ bot_type: null });
  });

  it('an update without bot_type keeps the audit metadata exactly as before', async () => {
    await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ title: 'New' }).expect(200);
    expect(vi.mocked(recordAudit).mock.calls[0][3]).toEqual({ metadata: { role_id: SRC } });
  });

  it('an R1 agent cannot get a bot type (400, nothing written)', async () => {
    const res = await request(app()).put(`/api/roles/${R1}`).set(AUTH).send({ bot_type: 'warm' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('R1 role-play agents have no phone bot type.');
    expect(roleWrites('update')).toHaveLength(0);
  });

  it.each([['another owner', OTHER], ['nobody', null]])("an interviewer types %s's agent, and its owner does not change (M056)", async (_who, ownerId) => {
    db.roles[0].owner_id = ownerId;
    const res = await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold' });
    expect(res.status).toBe(200);
    expect(roleWrites('update').map((w) => w.payload)).toEqual([{ bot_type: 'cold' }]);
    expect(db.roles[0].owner_id).toBe(ownerId);
  });

  it('a viewer cannot (403, nothing written)', async () => {
    const res = await request(app('viewer')).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold' });
    expect(res.status).toBe(403);
    expect(roleWrites('update')).toHaveLength(0);
  });
});

describe('POST /api/roles/:id/duplicate', () => {
  it('copies every listed field, names it "(copy)", active, owned by the caller', async () => {
    db.roles[0].owner_id = OTHER;
    const res = await request(app('admin')).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({});
    expect(res.status).toBe(201);
    const ins = roleWrites('insert')[0].payload as Row;
    expect(ins).toEqual({
      title: 'Sales Program Advisor US',
      agent_name: 'US advisor (copy)',
      jd: 'JD text',
      required_skills: ['sales'],
      screening_template: [{ id: 'q1', question: 'Tell me about your sales experience?' }],
      interviewer_instructions: 'Be kind',
      bot_type: 'warm',
      is_active: true,
      owner_id: OWNER,
    });
    expect(res.body).toMatchObject({ has_ashby_mapping: false, ashby_mapping_statuses: [], bot_type: 'warm', is_active: true });
    expect(res.body.id).not.toBe(SRC);
  });

  it('never writes an Ashby mapping, and leaves the source untouched', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', role_id: SRC, archived_at: null });
    const before = JSON.stringify(db.roles[0]);
    await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({}).expect(201);
    expect(writes.filter((w) => w.table === 'ashby_job_mappings')).toHaveLength(0);
    expect(db.ashby_job_mappings).toEqual([{ id: 'map-1', role_id: SRC, archived_at: null }]);
    expect(JSON.stringify(db.roles[0])).toBe(before);
    expect(roleWrites('update').every((w) => Object.keys(w.payload as Row).join() === 'active_scorecard_version_id')).toBe(true);
  });

  it('copies the active scorecard as a frozen snapshot with new ids and a valid hash', async () => {
    const res = await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({}).expect(201);
    const copyId = res.body.id;
    const v = db.role_scorecard_versions.find((x) => x.role_id === copyId)!;
    expect(v.version).toBe(1);
    expect(res.body.active_scorecard_version_id).toBe(v.id);
    expect(db.roles.find((r) => r.id === copyId)!.active_scorecard_version_id).toBe(v.id);
    const metrics = db.role_scorecard_version_metrics.filter((m) => m.scorecard_version_id === v.id);
    expect(metrics.map((m) => [m.library_metric_id, m.metric_key, m.name, m.instruction, m.weight_bps, m.display_order])).toEqual([
      [LIB[0], 'profile_relevance', 'Profile relevance', 'custom A', 6000, 0],
      [LIB[1], 'communication', 'Communication', 'custom B', 4000, 1],
    ]);
    expect(metrics.every((m) => m.id !== 'm-1' && m.id !== 'm-2')).toBe(true);
    const recomputed = hashRoleScorecard(metrics.map((m) => ({
      id: m.id, libraryMetricId: m.library_metric_id, key: m.metric_key, name: m.name,
      instruction: m.instruction, rubric: m.rubric, weightBps: m.weight_bps, displayOrder: m.display_order,
    })));
    expect(v.configuration_hash).toBe(recomputed);
  });

  it('a scorecard failure deletes the copy and says nothing was created', async () => {
    failInsert.add('role_scorecard_version_metrics');
    const res = await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({});
    expect(res.status).toBe(500);
    expect(res.body.error.message).toBe('Could not copy the scorecard; nothing was created.');
    expect(db.roles.map((r) => r.id)).toEqual([SRC, R1]);
    expect(db.role_scorecard_versions.map((v) => v.id)).toEqual([V_SRC]);
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it('if the cleanup also fails, the copy stays and the answer says so', async () => {
    failInsert.add('role_scorecard_versions');
    failRoleDelete = true;
    const res = await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({});
    expect(res.status).toBe(500);
    expect(res.body.error.message).toMatch(/kept with the default scorecard/);
    expect(db.roles).toHaveLength(3);
  });

  it("an interviewer duplicates another owner's agent: the copy is theirs, the source keeps its owner (M056)", async () => {
    db.roles[0].owner_id = OTHER;
    const res = await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({});
    expect(res.status).toBe(201);
    expect((roleWrites('insert')[0].payload as Row).owner_id).toBe(OWNER);
    expect(db.roles.find((r) => r.id === SRC)!.owner_id).toBe(OTHER);
  });

  it('refuses an R1 agent (409) and a body', async () => {
    const r1 = await request(app()).post(`/api/roles/${R1}/duplicate`).set(AUTH).send({});
    expect(r1.status).toBe(409);
    expect(r1.body.error.message).toBe('R1 role-play agents cannot be duplicated.');
    const body = await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({ title: 'x' });
    expect(body.status).toBe(400);
    expect(writes).toHaveLength(0);
  });

  it('audits with duplicated_from', async () => {
    const res = await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({}).expect(201);
    expect(vi.mocked(recordAudit).mock.calls[0][1]).toBe('resource.create');
    expect(vi.mocked(recordAudit).mock.calls[0][3]).toEqual({ metadata: { role_id: res.body.id, duplicated_from: SRC } });
  });

  it('an untyped source gives an untyped copy (no bot_type key written)', async () => {
    db.roles[0].bot_type = null;
    await request(app()).post(`/api/roles/${SRC}/duplicate`).set(AUTH).send({}).expect(201);
    expect(roleWrites('insert')[0].payload).not.toHaveProperty('bot_type');
  });

  it('the copy label fits the 80-character column', () => {
    expect(duplicateAgentName(null, 'Title')).toBe('Title (copy)');
    expect(duplicateAgentName('  ', 'Title')).toBe('Title (copy)');
    const long = duplicateAgentName('x'.repeat(80), 'Title');
    expect(long).toHaveLength(80);
    expect(long.endsWith(' (copy)')).toBe(true);
  });
});

describe('POST /api/roles/:id/archive', () => {
  beforeEach(() => { db.roles[0].is_active = true; });

  it('sets only is_active = false and audits it', async () => {
    const res = await request(app()).post(`/api/roles/${SRC}/archive`).set(AUTH).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ outcome: 'archived' });
    expect(writes).toEqual([{ table: 'roles', op: 'update', payload: { is_active: false } }]);
    expect(vi.mocked(recordAudit).mock.calls[0][3]).toEqual({ metadata: { role_id: SRC, action: 'archive' } });
  });

  it('refuses while a live Ashby mapping names it, with the Delete sentence', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', role_id: SRC, archived_at: null });
    const res = await request(app()).post(`/api/roles/${SRC}/archive`).set(AUTH).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This agent is mapped to an Ashby job. Remove the mapping in Ashby Live Jobs first.');
    expect(writes).toHaveLength(0);
  });

  it('an archived (deleted) mapping does not block it', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', role_id: SRC, archived_at: '2026-12-01T00:00:00Z' });
    await request(app()).post(`/api/roles/${SRC}/archive`).set(AUTH).send({}).expect(200);
    expect(db.roles[0].is_active).toBe(false);
  });

  it('is idempotent: an archived agent answers 200 with no write and no audit row', async () => {
    db.roles[0].is_active = false;
    const res = await request(app()).post(`/api/roles/${SRC}/archive`).set(AUTH).send({});
    expect(res.status).toBe(200);
    expect(writes).toHaveLength(0);
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("refuses R1 (409); another owner's agent is archived too, and its owner does not change (M056)", async () => {
    const r1 = await request(app()).post(`/api/roles/${R1}/archive`).set(AUTH).send({});
    expect(r1.status).toBe(409);
    expect(r1.body.error.message).toBe('R1 role-play agents are managed on the R1 page.');
    expect(writes).toHaveLength(0);
    db.roles[0].owner_id = OTHER;
    await request(app()).post(`/api/roles/${SRC}/archive`).set(AUTH).send({}).expect(200);
    expect(db.roles[0]).toMatchObject({ is_active: false, owner_id: OTHER });
  });

  it('an admin may archive any agent', async () => {
    db.roles[0].owner_id = OTHER;
    await request(app('admin')).post(`/api/roles/${SRC}/archive`).set(AUTH).send({}).expect(200);
  });
});

describe('0208: an agent that is a job\'s cold or warm bot is never re-typed or archived silently', () => {
  it('re-typing the warm bot of a live job: 409 with the consequence, nothing written', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', label: 'Program Advisor', role_id: 'other', cold_role_id: null, warm_role_id: SRC, archived_at: null });
    const res = await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold' });
    expect(res.status).toBe(409);
    expect(res.body.error.type).toBe('agent_attached_to_lane');
    expect(res.body.error.message).toMatch(/the warm bot of "Program Advisor": nobody in Hello Christy on that job will be called by it/);
    expect(res.body.error.message).toMatch(/Save again to confirm\.$/);
    expect(roleWrites('update')).toHaveLength(0);
  });

  it('saved again with confirm_lane_change: written (the flag itself is not a column)', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', label: 'Program Advisor', role_id: 'other', cold_role_id: null, warm_role_id: SRC, archived_at: null });
    await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold', confirm_lane_change: true }).expect(200);
    expect(roleWrites('update')[0].payload).toEqual({ bot_type: 'cold' });
  });

  it('the job\'s main agent that calls a lane by its own type counts too', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', label: 'US', role_id: SRC, cold_role_id: null, warm_role_id: null, archived_at: null });
    const res = await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'reactivation' });
    expect(res.status).toBe(409);
  });

  it('the same type, or a deleted job, needs no confirmation', async () => {
    db.ashby_job_mappings.push({ id: 'map-1', label: 'Old', role_id: 'other', cold_role_id: null, warm_role_id: SRC, archived_at: '2026-12-01T00:00:00Z' });
    await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold' }).expect(200);
    await request(app()).put(`/api/roles/${SRC}`).set(AUTH).send({ bot_type: 'cold' }).expect(200);
  });

  it('archive is refused for a live job\'s cold bot, with the consequence', async () => {
    db.roles[0].is_active = true;
    db.ashby_job_mappings.push({ id: 'map-1', label: 'Program Advisor', role_id: 'other', cold_role_id: SRC, warm_role_id: null, archived_at: null });
    const res = await request(app()).post(`/api/roles/${SRC}/archive`).set(AUTH).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/the cold bot of "Program Advisor": nobody in New Lead on that job will be called/);
    expect(writes).toHaveLength(0);
  });
});
