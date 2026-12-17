/**
 * GET /api/candidates/:id — the answer, byte for byte, and the reads behind it (M045 S13).
 *
 * WHY. S13 runs the handler's independent reads in parallel, can count words in SQL (migration
 * 0185, `CANDIDATE_WORD_COUNT_MODE=sql`) and adds `role_title`. None of that may change a byte of
 * what the page reads today. The expected text below was captured from the handler BEFORE S13
 * (origin/main e883589c) on this exact fixture, for an admin and for an interviewer; the only
 * difference allowed is the added `role_title` at the end of the answer.
 *
 * The fixture database applies `eq`, `in`, `is`, `not … is true`, `or(… .in.(…))`, `order` and
 * `range`, so a read wired to the wrong ids or the wrong filter changes the answer. It also counts
 * every database read, which the slice report quotes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express, { type NextFunction, type Request, type Response } from 'express';

type Row = Record<string, unknown>;

interface Db {
  tables: Record<string, Row[]>;
  reads: string[];
  rpcs: Array<{ name: string; args: unknown }>;
  rpc: ((name: string, args: unknown) => { data: unknown; error: unknown }) | null;
  failTable: string | null;
}

const db: Db = { tables: {}, reads: [], rpcs: [], rpc: null, failTable: null };

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return String(a) < String(b) ? -1 : 1;
}

function builder(table: string): unknown {
  const filters: Array<(r: Row) => boolean> = [];
  const orders: Array<{ column: string; ascending: boolean }> = [];
  let range: [number, number] | null = null;
  let limit: number | null = null;
  let single: 'single' | 'maybeSingle' | null = null;
  const b: Record<string, unknown> = {};
  const self = (fn: (...args: any[]) => void) => (...args: any[]) => { fn(...args); return proxy; };
  b.select = self(() => {});
  b.eq = self((column: string, value: unknown) => filters.push((r) => r[column] === value));
  b.neq = self((column: string, value: unknown) => filters.push((r) => r[column] != null && r[column] !== value));
  b.in = self((column: string, values: unknown[]) => filters.push((r) => values.includes(r[column])));
  b.is = self((column: string, value: unknown) => filters.push((r) => (value === null ? r[column] == null : r[column] === value)));
  b.not = self((column: string, op: string, value: unknown) => {
    if (op === 'is' && value === true) filters.push((r) => r[column] !== true);
    else if (op === 'is' && value === null) filters.push((r) => r[column] != null);
    else throw new Error(`fixture db: not(${op}) is not modelled`);
  });
  b.or = self((list: string) => {
    const items = list.split(/,(?![^(]*\))/).map((item) => {
      const m = /^(\w+)\.in\.\((.*)\)$/.exec(item);
      if (!m) throw new Error(`fixture db: or(${item}) is not modelled`);
      const values = m[2].split(',');
      return (r: Row) => values.includes(String(r[m[1]]));
    });
    filters.push((r) => items.some((f) => f(r)));
  });
  b.order = self((column: string, opts?: { ascending?: boolean }) => orders.push({ column, ascending: opts?.ascending !== false }));
  b.range = self((from: number, to: number) => { range = [from, to]; });
  b.limit = self((n: number) => { limit = n; });
  b.single = self(() => { single = 'single'; });
  b.maybeSingle = self(() => { single = 'maybeSingle'; });
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    db.reads.push(table);
    if (db.failTable === table) {
      return Promise.resolve({ data: null, error: { message: 'boom', code: 'XX000' } }).then(resolve, reject);
    }
    let rows = (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    rows = [...rows].sort((x, y) => {
      for (const o of orders) {
        const c = compare(x[o.column], y[o.column]);
        if (c !== 0) return o.ascending ? c : -c;
      }
      return 0;
    });
    if (range) rows = rows.slice(range[0], range[1] + 1);
    if (limit !== null) rows = rows.slice(0, limit);
    const copies = rows.map((r) => ({ ...r }));
    if (single) {
      if (copies.length === 1) return Promise.resolve({ data: copies[0], error: null }).then(resolve, reject);
      if (copies.length === 0 && single === 'maybeSingle') return Promise.resolve({ data: null, error: null }).then(resolve, reject);
      return Promise.resolve({ data: null, error: { message: 'not one row', code: 'PGRST116' } }).then(resolve, reject);
    }
    return Promise.resolve({ data: copies, error: null }).then(resolve, reject);
  };
  const proxy: unknown = new Proxy(b, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop in target) return target[prop as string];
      if (prop === 'catch' || prop === 'finally' || prop === 'toJSON') return undefined;
      throw new Error(`fixture db: .${prop}() is not modelled`);
    },
  });
  return proxy;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => builder(table),
    rpc: async (name: string, args: unknown) => {
      db.rpcs.push({ name, args });
      db.reads.push(`rpc:${name}`);
      return db.rpc ? db.rpc(name, args) : { data: null, error: { message: `rpc ${name} is not stubbed`, code: 'PGRST202' } };
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

const { candidatesRouter } = await import('../routes/candidates.js');

const ADMIN = '00000000-0000-4000-8000-0000000000a1';
const INTERVIEWER = '00000000-0000-4000-8000-0000000000b1';
const CANDIDATE = '00000000-0000-4000-8000-000000000c01';
const ROLE = '00000000-0000-4000-8000-0000000000d1';
const S1 = '00000000-0000-4000-8000-00000000e001';
const S2 = '00000000-0000-4000-8000-00000000e002';
const S3 = '00000000-0000-4000-8000-00000000e003';

function seed(): void {
  db.tables = {
    candidates: [{
      id: CANDIDATE, name: 'Jane Fixture', email: 'jane@example.com', phone_raw: '+91 90000 00000', phone_e164: '+919000000000',
      phone_valid: true, status: 'screened', role_id: ROLE, resume_id: null, owner_id: INTERVIEWER,
      parsed: { phone: '+919000000000', skills: ['sales'] }, decision_use_blocked_at: null, ashby_phone_applied_at: null,
      created_at: '2026-12-01T10:00:00.000Z',
    }],
    roles: [{ id: ROLE, title: 'Sales Advisor', owner_id: INTERVIEWER }],
    call_sessions: [
      { id: S1, candidate_id: CANDIDATE, owner_id: INTERVIEWER, mode: 'live', status: 'completed', started_at: '2026-12-02T10:00:00.000Z', ended_at: '2026-12-02T10:09:00.000Z', duration_sec: 540, recording_revoked_at: null, recording_quarantined: false, recording_deleted_at: null },
      { id: S2, candidate_id: CANDIDATE, owner_id: ADMIN, mode: 'live', status: 'completed', started_at: '2026-12-03T10:00:00.000Z', ended_at: '2026-12-03T10:01:00.000Z', duration_sec: 60, recording_revoked_at: null, recording_quarantined: false, recording_deleted_at: null },
      { id: S3, candidate_id: CANDIDATE, owner_id: INTERVIEWER, mode: 'live', status: 'failed', started_at: '2026-12-04T10:00:00.000Z', ended_at: null, duration_sec: null, recording_revoked_at: null, recording_quarantined: false, recording_deleted_at: null },
    ],
    transcript_turns: [
      { session_id: S1, turn_index: 0, speaker: 'bot', text: 'Is this Jane? May we record?', is_gate: true },
      { session_id: S1, turn_index: 1, speaker: 'candidate', text: 'yes this is jane', is_gate: true },
      { session_id: S1, turn_index: 2, speaker: 'bot', text: 'Tell me about your sales work.', is_gate: false },
      { session_id: S1, turn_index: 3, speaker: 'candidate', text: '  I sold   courses\nfor two years ', is_gate: null },
      { session_id: S1, turn_index: 4, speaker: 'candidate', text: 'नमस्ते दुनिया', is_gate: false },
      { session_id: S2, turn_index: 0, speaker: 'bot', text: 'Hello? Are you there?', is_gate: false },
    ],
    assessments: [
      { id: '00000000-0000-4000-8000-00000000f001', candidate_id: CANDIDATE, session_id: S1, overall_score: 71, recommendation: 'advance', created_at: '2026-12-02T10:10:00.000Z' },
      { id: '00000000-0000-4000-8000-00000000f002', candidate_id: CANDIDATE, session_id: S2, overall_score: null, recommendation: null, created_at: '2026-12-03T10:02:00.000Z' },
    ],
    phone_call_attempts: [
      { id: '00000000-0000-4000-8000-0000000a0001', session_id: S1, recording_session_id: null, admitted_at: '2026-12-02T10:00:00.000Z', answered_at: '2026-12-02T10:00:05.000Z', ended_at: '2026-12-02T10:09:00.000Z', state: 'ended', abandon_reason: null, outcome_class: 'completed', recording_object_key: 'rec/key', recording_ready: true, recording_size_bytes: 1000, recording_content_type: 'audio/ogg', recording_quarantined: false, recording_deleted_at: null, egress_status: 'complete' },
    ],
    phone_review_marks: [
      { session_id: S1, candidate_id: CANDIDATE, reviewed_by: ADMIN, reviewed_at: '2026-12-05T09:00:00.000Z' },
    ],
    phone_engagements: [],
    ashby_application_links: [
      { candidate_id: CANDIDATE, provider: 'ashby', intake_type: 'phone', updated_at: '2026-12-01T10:00:00.000Z' },
    ],
  };
}

/** The SQL word counts (0185) over the fixture's turns, as the function computes them. */
function wordCountsRpc(name: string, args: unknown): { data: unknown; error: unknown } {
  if (name !== 'candidate_session_word_counts') return { data: null, error: { message: 'unknown', code: 'PGRST202' } };
  const candidateId = (args as { p_candidate_id?: unknown }).p_candidate_id;
  const sessions = new Set(db.tables.call_sessions.filter((s) => s.candidate_id === candidateId).map((s) => s.id));
  const bySession = new Map<string, { session_id: string; turns: number; candidate_words: number }>();
  for (const t of db.tables.transcript_turns) {
    if (!sessions.has(t.session_id) || t.is_gate === true) continue;
    const id = String(t.session_id);
    const entry = bySession.get(id) ?? { session_id: id, turns: 0, candidate_words: 0 };
    entry.turns += 1;
    if (t.speaker === 'candidate') entry.candidate_words += String(t.text ?? '').trim().split(/\s+/).filter(Boolean).length;
    bySession.set(id, entry);
  }
  return { data: [...bySession.values()], error: null };
}

function app(user: Row) {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = user;
    next();
  });
  a.use('/api/candidates', candidatesRouter);
  return a;
}

const admin = { id: ADMIN, email: 'admin@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: null };
const interviewer = { id: INTERVIEWER, email: 'int@example.com', aal: 'aal2', active: true, appRole: 'interviewer', orgId: null };
const get = (user: Row) => request(app(user)).get(`/api/candidates/${CANDIDATE}`);

/**
 * The answer before S13 (origin/main e883589c), captured on this fixture. `role_title` is added at
 * the end by S13, and `candidate.lead_lane` by 0218 (null here: the fixture's database has no 0218); both
 * are cut off before comparing (see `withoutRoleTitle`).
 */
const BEFORE_ADMIN = String.raw`{"candidate":{"id":"00000000-0000-4000-8000-000000000c01","name":"Jane Fixture","email":"jane@example.com","phone_raw":"+91 90000 00000","phone_e164":"+919000000000","phone_valid":true,"status":"screened","role_id":"00000000-0000-4000-8000-0000000000d1","resume_id":null,"owner_id":"00000000-0000-4000-8000-0000000000b1","parsed":{"phone":"+919000000000","skills":["sales"]},"decision_use_blocked_at":null,"ashby_phone_applied_at":null,"created_at":"2026-12-01T10:00:00.000Z","dial_count":0,"phone_state":null,"phone_state_reason":null,"last_dialed_at":null,"intake_type":null},"sessions":[{"id":"00000000-0000-4000-8000-00000000e003","candidate_id":"00000000-0000-4000-8000-000000000c01","owner_id":"00000000-0000-4000-8000-0000000000b1","mode":"live","status":"failed","started_at":"2026-12-04T10:00:00.000Z","ended_at":null,"duration_sec":null,"recording_revoked_at":null,"recording_quarantined":false,"recording_deleted_at":null,"candidate_words":null,"recorded_total_sec":null,"recorded_legs":null,"recorded_unknown_legs":null,"connected_complete":null,"connected_total_sec":null,"connected_unobserved_legs":null,"connected_detected_legs":null,"connected_open_legs":null,"review_mark":null},{"id":"00000000-0000-4000-8000-00000000e002","candidate_id":"00000000-0000-4000-8000-000000000c01","owner_id":"00000000-0000-4000-8000-0000000000a1","mode":"live","status":"completed","started_at":"2026-12-03T10:00:00.000Z","ended_at":"2026-12-03T10:01:00.000Z","duration_sec":60,"recording_revoked_at":null,"recording_quarantined":false,"recording_deleted_at":null,"candidate_words":0,"recorded_total_sec":null,"recorded_legs":null,"recorded_unknown_legs":null,"connected_complete":null,"connected_total_sec":null,"connected_unobserved_legs":null,"connected_detected_legs":null,"connected_open_legs":null,"review_mark":null},{"id":"00000000-0000-4000-8000-00000000e001","candidate_id":"00000000-0000-4000-8000-000000000c01","owner_id":"00000000-0000-4000-8000-0000000000b1","mode":"live","status":"completed","started_at":"2026-12-02T10:00:00.000Z","ended_at":"2026-12-02T10:09:00.000Z","duration_sec":540,"recording_revoked_at":null,"recording_quarantined":false,"recording_deleted_at":null,"candidate_words":8,"recorded_total_sec":null,"recorded_legs":0,"recorded_unknown_legs":1,"connected_complete":true,"connected_total_sec":535,"connected_unobserved_legs":0,"connected_detected_legs":0,"connected_open_legs":0,"review_mark":{"reviewed_at":"2026-12-05T09:00:00.000Z","reviewed_by":"00000000-0000-4000-8000-0000000000a1"}}],"assessments":[{"id":"00000000-0000-4000-8000-00000000f002","candidate_id":"00000000-0000-4000-8000-000000000c01","session_id":"00000000-0000-4000-8000-00000000e002","overall_score":null,"recommendation":null,"created_at":"2026-12-03T10:02:00.000Z"},{"id":"00000000-0000-4000-8000-00000000f001","candidate_id":"00000000-0000-4000-8000-000000000c01","session_id":"00000000-0000-4000-8000-00000000e001","overall_score":71,"recommendation":"advance","created_at":"2026-12-02T10:10:00.000Z"}]}`;
const BEFORE_INTERVIEWER = String.raw`{"candidate":{"id":"00000000-0000-4000-8000-000000000c01","name":"Jane Fixture","email":"jane@example.com","phone_e164":null,"phone_valid":true,"status":"screened","role_id":"00000000-0000-4000-8000-0000000000d1","resume_id":null,"owner_id":"00000000-0000-4000-8000-0000000000b1","parsed":{"phone":null,"skills":["sales"]},"decision_use_blocked_at":null,"ashby_phone_applied_at":null,"created_at":"2026-12-01T10:00:00.000Z","dial_count":0,"phone_state":null,"phone_state_reason":null,"last_dialed_at":null,"intake_type":null},"sessions":[{"id":"00000000-0000-4000-8000-00000000e003","candidate_id":"00000000-0000-4000-8000-000000000c01","owner_id":"00000000-0000-4000-8000-0000000000b1","mode":"live","status":"failed","started_at":"2026-12-04T10:00:00.000Z","ended_at":null,"duration_sec":null,"recording_revoked_at":null,"recording_quarantined":false,"recording_deleted_at":null,"candidate_words":null,"recorded_total_sec":null,"recorded_legs":null,"recorded_unknown_legs":null,"connected_complete":null,"connected_total_sec":null,"connected_unobserved_legs":null,"connected_detected_legs":null,"connected_open_legs":null,"review_mark":null},{"id":"00000000-0000-4000-8000-00000000e002","candidate_id":"00000000-0000-4000-8000-000000000c01","owner_id":"00000000-0000-4000-8000-0000000000a1","mode":"live","status":"completed","started_at":"2026-12-03T10:00:00.000Z","ended_at":"2026-12-03T10:01:00.000Z","duration_sec":60,"recording_revoked_at":null,"recording_quarantined":false,"recording_deleted_at":null,"candidate_words":0,"recorded_total_sec":null,"recorded_legs":null,"recorded_unknown_legs":null,"connected_complete":null,"connected_total_sec":null,"connected_unobserved_legs":null,"connected_detected_legs":null,"connected_open_legs":null,"review_mark":null},{"id":"00000000-0000-4000-8000-00000000e001","candidate_id":"00000000-0000-4000-8000-000000000c01","owner_id":"00000000-0000-4000-8000-0000000000b1","mode":"live","status":"completed","started_at":"2026-12-02T10:00:00.000Z","ended_at":"2026-12-02T10:09:00.000Z","duration_sec":540,"recording_revoked_at":null,"recording_quarantined":false,"recording_deleted_at":null,"candidate_words":8,"recorded_total_sec":null,"recorded_legs":0,"recorded_unknown_legs":1,"connected_complete":true,"connected_total_sec":535,"connected_unobserved_legs":0,"connected_detected_legs":0,"connected_open_legs":0,"review_mark":{"reviewed_at":"2026-12-05T09:00:00.000Z","reviewed_by":"00000000-0000-4000-8000-0000000000a1"}}],"assessments":[{"id":"00000000-0000-4000-8000-00000000f002","candidate_id":"00000000-0000-4000-8000-000000000c01","session_id":"00000000-0000-4000-8000-00000000e002","overall_score":null,"recommendation":null,"created_at":"2026-12-03T10:02:00.000Z"},{"id":"00000000-0000-4000-8000-00000000f001","candidate_id":"00000000-0000-4000-8000-000000000c01","session_id":"00000000-0000-4000-8000-00000000e001","overall_score":71,"recommendation":"advance","created_at":"2026-12-02T10:10:00.000Z"}]}`;

/** The answer's text with the added `role_title` and `candidate.lead_lane` taken off, and the title it carried. */
function withoutRoleTitle(text: string): { text: string; roleTitle: unknown } {
  const body = JSON.parse(text) as Record<string, unknown>;
  const roleTitle = 'role_title' in body ? body.role_title : undefined;
  delete body.role_title;
  const candidate = body.candidate as Record<string, unknown>;
  // 0218: always on the candidate, null when its lane cannot be read.
  if (candidate.lead_lane !== null) throw new Error('lead_lane is not null');
  delete candidate.lead_lane;
  return { text: JSON.stringify(body), roleTitle };
}

beforeEach(() => {
  seed();
  db.reads = [];
  db.rpcs = [];
  db.rpc = null;
  db.failTable = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/candidates/:id answers what it answered before S13', () => {
  it.each(['turns', 'sql'])('for an admin, word counts by %s', async (mode) => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', mode);
    db.rpc = wordCountsRpc;
    const res = await get(admin);
    expect(res.status).toBe(200);
    if (process.env.S13_CAPTURE) console.log(`CAPTURE admin ${res.text}`);
    const { text, roleTitle } = withoutRoleTitle(res.text);
    expect(text).toBe(BEFORE_ADMIN);
    expect(roleTitle).toBe('Sales Advisor');
  });

  it.each(['turns', 'sql'])('for an interviewer (phone redacted), word counts by %s', async (mode) => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', mode);
    db.rpc = wordCountsRpc;
    const res = await get(interviewer);
    expect(res.status).toBe(200);
    if (process.env.S13_CAPTURE) console.log(`CAPTURE interviewer ${res.text}`);
    const { text, roleTitle } = withoutRoleTitle(res.text);
    expect(text).toBe(BEFORE_INTERVIEWER);
    expect(roleTitle).toBe('Sales Advisor');
  });

  it('adds role_title as the last field, after the three it always had', async () => {
    const res = await get(admin);
    expect(Object.keys(res.body)).toEqual(['candidate', 'sessions', 'assessments', 'role_title']);
  });

  it('counts the same words both ways: 8 on the screening, a real 0 on the bot-only call, none where no transcript', async () => {
    for (const mode of ['turns', 'sql']) {
      vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', mode);
      db.rpc = wordCountsRpc;
      const res = await get(admin);
      const words = Object.fromEntries(res.body.sessions.map((s: Row) => [s.id, s.candidate_words]));
      expect(words).toEqual({ [S1]: 8, [S2]: 0, [S3]: null });
    }
  });
});

describe('role_title', () => {
  it('is the title of the candidate\'s role for an admin and a viewer', async () => {
    expect((await get(admin)).body.role_title).toBe('Sales Advisor');
    expect((await get({ ...admin, appRole: 'viewer' })).body.role_title).toBe('Sales Advisor');
  });

  it('follows the roles list\'s rule for an interviewer: only a role they own', async () => {
    expect((await get(interviewer)).body.role_title).toBe('Sales Advisor');
    db.tables.roles[0]!.owner_id = ADMIN;
    expect((await get(interviewer)).body.role_title).toBeNull();
  });

  it('is null for a shared viewer, who may not read the roles list', async () => {
    const res = await get({ ...admin, appRole: 'viewer', shared: true });
    expect(res.status).toBe(200);
    expect(res.body.role_title).toBeNull();
  });

  it('is null with no role, an unknown role, or a failed read, and the page still answers', async () => {
    db.tables.candidates[0]!.role_id = null;
    expect((await get(admin)).body.role_title).toBeNull();
    seed();
    db.tables.roles = [];
    expect((await get(admin)).body.role_title).toBeNull();
    seed();
    db.failTable = 'roles';
    const res = await get(admin);
    expect(res.status).toBe(200);
    expect(res.body.role_title).toBeNull();
    expect(res.body.candidate.id).toBe(CANDIDATE);
  });

  it('never reads roles for a candidate this person may not open', async () => {
    db.tables.candidates[0]!.owner_id = ADMIN;
    const res = await get(interviewer);
    expect(res.status).toBe(404);
    expect(db.reads).toEqual(['candidates']);
  });
});

describe('the words in SQL (CANDIDATE_WORD_COUNT_MODE=sql)', () => {
  it('reads no transcript turn, and calls the function once with the authorized candidate', async () => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', 'sql');
    db.rpc = wordCountsRpc;
    await get(admin);
    expect(db.reads).not.toContain('transcript_turns');
    // 0218: the lead lane read, for the same authorized candidate.
    expect(db.rpcs).toHaveLength(2);
    expect(db.rpcs).toContainEqual({ name: 'candidate_lead_lanes', args: { p_candidate_ids: [CANDIDATE] } });
    expect(db.rpcs).toContainEqual({ name: 'candidate_session_word_counts', args: { p_candidate_id: CANDIDATE } });
  });

  it('falls back to reading the turns when the function fails, with the same answer', async () => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', 'sql');
    const res = await get(admin);
    expect(db.rpcs).toHaveLength(2); // the words and the lead lane (0218)
    expect(db.reads).toContain('transcript_turns');
    expect(withoutRoleTitle(res.text).text).toBe(BEFORE_ADMIN);
  });

  it('falls back on an answer that is not a list of counts', async () => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', 'sql');
    db.rpc = () => ({ data: [{ session_id: S1, turns: 'x', candidate_words: 3 }], error: null });
    const res = await get(admin);
    expect(db.reads).toContain('transcript_turns');
    expect(withoutRoleTitle(res.text).text).toBe(BEFORE_ADMIN);
  });

  it('says no count, as the turn read does, past 100,000 turns', async () => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', 'sql');
    db.rpc = () => ({ data: [{ session_id: S1, turns: 60_000, candidate_words: 9 }, { session_id: S2, turns: 40_000, candidate_words: 0 }], error: null });
    const res = await get(admin);
    expect(res.body.sessions.map((s: Row) => s.candidate_words)).toEqual([null, null, null]);
    db.rpc = () => ({ data: [{ session_id: S1, turns: 60_000, candidate_words: 9 }, { session_id: S2, turns: 39_999, candidate_words: 0 }], error: null });
    const under = await get(admin);
    expect(Object.fromEntries(under.body.sessions.map((s: Row) => [s.id, s.candidate_words]))).toEqual({ [S1]: 9, [S2]: 0, [S3]: null });
  });
});

describe('database reads per request', () => {
  it('the turn read: the same reads as before, plus the role title', async () => {
    await get(admin);
    if (process.env.S13_CAPTURE) console.log(`CAPTURE reads-turns ${JSON.stringify(db.reads)}`);
    // Before S13 (captured on e883589c): candidates, ashby_application_links, call_sessions,
    // transcript_turns, assessments, phone_call_attempts, phone_call_events, phone_appointments,
    // call_sessions, phone_review_marks: ten reads, of which six ran one after another.
    expect([...db.reads].sort()).toEqual([
      'ashby_application_links', 'assessments', 'call_sessions', 'call_sessions', 'candidates',
      'phone_appointments', 'phone_call_attempts', 'phone_call_events',
      'phone_review_marks', 'roles', 'rpc:candidate_lead_lanes', 'transcript_turns', // 0218: + the lead lane
    ].sort());
  });

  it('the SQL words: one call in place of every transcript page', async () => {
    vi.stubEnv('CANDIDATE_WORD_COUNT_MODE', 'sql');
    db.rpc = wordCountsRpc;
    await get(admin);
    if (process.env.S13_CAPTURE) console.log(`CAPTURE reads-sql ${JSON.stringify(db.reads)}`);
    expect([...db.reads].sort()).toEqual([
      'ashby_application_links', 'assessments', 'call_sessions', 'call_sessions', 'candidates',
      'phone_appointments', 'phone_call_attempts', 'phone_call_events',
      'phone_review_marks', 'roles', 'rpc:candidate_lead_lanes', 'rpc:candidate_session_word_counts', // 0218: + the lead lane
    ].sort());
  });
});
