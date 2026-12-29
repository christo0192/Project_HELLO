/**
 * Phase 3-5 L4 Governance — GOV-04/05/10 tests.
 *
 * Covers:
 *   - Retention policy CRUD
 *   - Legal hold creation, release, and erasure blocking (negative)
 *   - DSAR create, export, delete (incl. legal hold block), correct
 *   - Consent boundary: job_application alone cannot unlock recording/outbound
 *   - D-009: retain-default does NOT mean no erasure
 *   - Audit trail for all governance actions
 *
 * Uses top-level vi.mock with module-level mock functions (same pattern as
 * recordings.test.ts and provider-resilience.test.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink } from '../lib/audit.js';

// ── Module-level mock state ──────────────────────────────────────────
// These are swapped by beforeEach. vi.mock factory captures them by ref.

let mockFromImpl: (tableName: string) => any;
let mockRpcImpl: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;

// Hoisted mock — uses the mutable reference above
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from(tableName: string) {
      return mockFromImpl(tableName);
    },
    rpc(fn: string, args: Record<string, unknown>) {
      return mockRpcImpl(fn, args);
    },
    storage: {
      from() {
        return {
          createSignedUrl() {
            return Promise.resolve({ data: { signedUrl: 'https://example.com/signed-url' }, error: null });
          },
        };
      },
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

// ── Simple UUID counter ──────────────────────────────────────────────

let _idCounter = 0;
function nextId(): string {
  _idCounter++;
  return `00000000-0000-4000-8000-${String(_idCounter).padStart(12, '0')}`;
}
function ts(): string { return new Date().toISOString(); }

// ── In-memory governance database ────────────────────────────────────

interface TableStore {
  retentionPolicies: any[];
  legalHolds: any[];
  erasureExceptions: any[];
  dsarRequests: any[];
  governanceAudits: any[];
  candidates: any[];
  callSessions: any[];
  assessments: any[];
  transcriptTurns: any[];
  resumes: any[];
  ashbyApplicationLinks: any[];
  /** 0140 `ashby_erased_application_links`: the link ids an erasure listed. */
  ashbyErasedLinks: string[];
  /** Tables by their own name, for the few the erasure only looks at (the phone tables, the reconciliation log). */
  other: Record<string, any[]>;
}

/**
 * The candidate fixtures use a SYNTHETIC strict Indian mobile, not the older
 * `+1555…` placeholder. `phone_e164` is now guaranteed to be NULL or to match
 * `^\+91[6-9][0-9]{9}$` — the predicate 0042's admission and its opt-out
 * suppression digest both depend on — so a fixture carrying a non-strict value
 * alongside `phone_valid: true` describes a row the system can no longer
 * produce, and would read as precedent for one that could.
 */
function freshTables(): TableStore {
  return {
    retentionPolicies: [
      { id: nextId(), data_category: 'candidate', retention_days: -1, strategy: 'archive', is_default: true, notes: 'D-009 default: retain indefinitely', created_by: null, created_at: ts(), updated_at: ts() },
      { id: nextId(), data_category: 'session', retention_days: -1, strategy: 'archive', is_default: true, notes: null, created_by: null, created_at: ts(), updated_at: ts() },
      { id: nextId(), data_category: 'recording', retention_days: -1, strategy: 'archive', is_default: true, notes: null, created_by: null, created_at: ts(), updated_at: ts() },
    ],
    legalHolds: [],
    erasureExceptions: [],
    dsarRequests: [],
    governanceAudits: [],
    candidates: [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Alice Applicant', email: 'alice@example.com', skills: ['JavaScript', 'Python'], consent_source: 'recording_consent', owner_id: '22222222-2222-4222-8222-222222222222', created_at: ts(), updated_at: ts(), role_id: nextId(), phone_e164: '+919876543210', phone_valid: true, status: 'active', experience_years: 5, phone_raw: '+91 98765-43210', parsed: null, consent_at: ts(), ats_external_id: null, ats_source: null, resume_id: 'aaaaaaaa-0000-4000-8000-000000000001' },
      { id: '33333333-3333-4333-8333-333333333333', name: 'Bob Builder', email: 'bob@example.com', skills: ['Go', 'Rust'], consent_source: 'job_application', owner_id: '22222222-2222-4222-8222-222222222222', created_at: ts(), updated_at: ts(), role_id: nextId(), phone_e164: null, phone_valid: false, status: 'active', experience_years: 3, phone_raw: null, parsed: null, consent_at: ts(), ats_external_id: null, ats_source: null, resume_id: null },
    ],
    callSessions: [
      { id: '44444444-4444-4444-8444-444444444444', candidate_id: '11111111-1111-4111-8111-111111111111', mode: 'browser', status: 'completed', recording_object_key: 'recordings/session-001.webm', owner_id: '22222222-2222-4222-8222-222222222222', started_at: ts(), ended_at: ts(), duration_sec: 600 },
    ],
    assessments: [
      { id: nextId(), candidate_id: '11111111-1111-4111-8111-111111111111', overall_score: 85, recommendation: 'advance', summary: 'Strong candidate', created_at: ts() },
    ],
    transcriptTurns: [
      { id: nextId(), session_id: '44444444-4444-4444-8444-444444444444', speaker: 'bot', text: 'Tell me about your experience.', turn_index: 1, created_at: ts() },
    ],
    resumes: [
      { id: 'aaaaaaaa-0000-4000-8000-000000000001', file_name: 'alice_resume.pdf', mime_type: 'application/pdf', text_extracted: 'Alice Applicant - 5 years experience', created_at: ts() },
    ],
    ashbyApplicationLinks: [],
    ashbyErasedLinks: [],
    other: {},
  };
}

let tables: TableStore;

/**
 * Every write and filter call, in order, per table — so a test can pin WHICH
 * filters a write carried and WHEN it ran relative to another table's write.
 */
let queryLog: Array<{ table: string; method: string; args: unknown[] }> = [];
/** 0220: when set, hiku_sessions_erase_all answers a database error with this code. */
let sessionEraseFails: string | null = null;
/** 0241: when set, hiku_pictures_erase_all answers a database error with this code. */
let pictureEraseFails: string | null = null;
/** The next operation of this kind on this table answers a database error; `skip` lets that many through first. */
let failNext: { table: string; op: 'select' | 'update' | 'delete'; skip?: number } | null = null;

function makeFrom(tableName: string) {
  const source: any[] = (() => {
    switch (tableName) {
      case 'retention_policies': return tables.retentionPolicies;
      case 'legal_holds': return tables.legalHolds;
      case 'erasure_exceptions': return tables.erasureExceptions;
      case 'data_subject_requests': return tables.dsarRequests;
      case 'governance_audit': return tables.governanceAudits;
      case 'candidates': return tables.candidates;
      case 'call_sessions': return tables.callSessions;
      case 'assessments': return tables.assessments;
      case 'transcript_turns': return tables.transcriptTurns;
      case 'resumes': return tables.resumes;
      case 'ashby_application_links': return tables.ashbyApplicationLinks;
      default: return (tables.other[tableName] ??= []);
    }
  })();

  const filters: Array<(row: any) => boolean> = [];
  let sortField: string | undefined;
  let sortAsc = true;
  let limitCount: number | undefined;
  let rangeStart = 0;
  let single = false;
  let maybeSingle = false;
  let isInsert = false;
  let insertPayload: any;
  let isUpdate = false;
  let updatePayload: any;
  let isDelete = false;
  const log = (method: string, args: unknown[]) => { queryLog.push({ table: tableName, method, args }); };

  const q: any = {
    select() { return q; },
    eq(f: string, v: unknown) { log('eq', [f, v]); filters.push((r: any) => r[f] === v); return q; },
    is(f: string, v: unknown) {
      log('is', [f, v]);
      if (v === null) filters.push((r: any) => r[f] === null || r[f] === undefined);
      else filters.push((r: any) => r[f] === v);
      return q;
    },
    not(f: string, _op: string, _v: unknown) { filters.push((r: any) => r[f] !== null); return q; },
    in(f: string, vs: unknown[]) { filters.push((r: any) => vs.includes(r[f])); return q; },
    order(f: string, opts?: { ascending?: boolean }) { sortField = f; sortAsc = opts?.ascending ?? true; return q; },
    limit(n: number) { limitCount = n; return q; },
    range(from: number, to: number) { rangeStart = from; limitCount = to - from + 1; return q; },
    single() { single = true; return q; },
    maybeSingle() { maybeSingle = true; return q; },
    insert(p: any) { isInsert = true; insertPayload = p; return q; },
    update(p: any) { log('update', [p]); isUpdate = true; updatePayload = p; return q; },
    delete() { log('delete', []); isDelete = true; return q; },
    then(resolve: any, _reject?: any) { return Promise.resolve(exec()).then(resolve); },

    // Support both thenable and await
    _exec: exec,
  };

  function exec() {
    const op = isInsert ? 'insert' : isUpdate ? 'update' : isDelete ? 'delete' : 'select';
    if (failNext?.table === tableName && failNext.op === op) {
      if (!failNext.skip) {
        failNext = null;
        return { data: null, error: { message: 'injected', code: 'XX000' } };
      }
      failNext.skip -= 1;
    }
    // INSERT
    if (isInsert) {
      const payloads = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
      const inserted: any[] = [];
      for (const p of payloads) {
        const row = { id: p.id ?? nextId(), ...p, created_at: p.created_at ?? ts(), updated_at: p.updated_at ?? ts() };
        source.push(row);
        inserted.push(row);
      }
      return { data: single || inserted.length === 1 ? (inserted[0] ?? null) : inserted, error: null };
    }

    // UPDATE
    if (isUpdate) {
      let matched = [...source];
      for (const f of filters) matched = matched.filter(f);
      for (const row of matched) { Object.assign(row, updatePayload); row.updated_at = ts(); }
      return {
        data: single ? (matched[0] ?? null) : matched,
        error: matched.length === 0 && single ? { message: 'not found', code: 'PGRST116' } : null,
      };
    }

    // DELETE
    if (isDelete) {
      const deleted: any[] = [];
      for (let i = source.length - 1; i >= 0; i--) {
        let matches = true;
        for (const f of filters) { if (!f(source[i])) { matches = false; break; } }
        if (matches) { deleted.push(source[i]); source.splice(i, 1); }
      }
      return { data: deleted.length === 1 ? deleted[0] : deleted, error: null };
    }

    // SELECT
    let matched = [...source];
    for (const f of filters) matched = matched.filter(f);

    if (matched.length === 0) {
      if (single) return { data: null, error: { message: 'not found', code: 'PGRST116' } };
      if (maybeSingle) return { data: null, error: null };
      return { data: [], error: null };
    }

    if (sortField) {
      matched.sort((a, b) => {
        const av = (a as any)[sortField!];
        const bv = (b as any)[sortField!];
        if (typeof av === 'string') return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        return sortAsc ? (av as number) - (bv as number) : (bv as number) - (av as number);
      });
    }

    if (limitCount !== undefined) matched = matched.slice(rangeStart, rangeStart + limitCount);

    // As PostgREST: asking for one row and matching several is an error.
    if ((single || maybeSingle) && matched.length > 1) return { data: null, error: { message: 'multiple rows', code: 'PGRST116' } };
    if (single || maybeSingle) {
      return { data: matched[0] ?? null, error: matched.length === 0 && single ? { message: 'not found', code: 'PGRST116' } : null };
    }
    return { data: matched, error: null };
  }

  return q;
}

/**
 * The database functions the erasure calls. `mark_ashby_application_links_erased`
 * as 0140 defines it: it lists EVERY link of the person (live or already terminal)
 * while they have a deletion request, and refuses otherwise.
 * `hiku_change_log_erase_candidate` (0203) blanks the person in the Ask Hiku change
 * log and answers how many rows. Every call is logged under the table name `rpc`.
 */
const LISTED = { status: 'ok', already_suppressed: false, dials_stopped: 0 };
let doNotCallAnswer: Record<string, unknown> = LISTED;
const LISTED_NOTE = " This person's phone number is on the do-not-call list, so HIKU plans no more calls to it. A call that is being set up right now can still go out.";
const NO_NUMBER_NOTE = ' HIKU has no phone number for this person, so nothing was added to the do-not-call list.';
async function fakeRpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> {
  queryLog.push({ table: 'rpc', method: fn, args: [args] });
  // 0094: the first step of every deletion.
  if (fn === 'suppress_candidate_phone') return { data: doNotCallAnswer, error: null };
  if (fn === 'hiku_change_log_erase_candidate') return { data: 0, error: null };
  // 0220: the stored Ask Hiku sessions that name the person.
  if (fn === 'hiku_sessions_erase_all') return { data: sessionEraseFails ? null : 0, error: sessionEraseFails ? { message: 'down', code: sessionEraseFails } : null };
  // 0241: the stored Ask Hiku pasted pictures, which may show the person.
  if (fn === 'hiku_pictures_erase_all') return { data: pictureEraseFails ? null : 0, error: pictureEraseFails ? { message: 'down', code: pictureEraseFails } : null };
  if (fn !== 'mark_ashby_application_links_erased') return { data: null, error: { message: `no function ${fn}` } };
  const candidateId = args.p_candidate_id;
  if (!candidateId) return { data: { status: 'invalid_request' }, error: null };
  const requested = tables.dsarRequests.some(r => r.candidate_id === candidateId && r.request_type === 'delete'
    && ['pending', 'in_progress', 'fulfilled'].includes(r.request_status));
  if (!requested) return { data: { status: 'no_erasure_request' }, error: null };
  const mine = tables.ashbyApplicationLinks.filter(l => l.candidate_id === candidateId).map(l => l.id as string);
  const added = mine.filter(id => !tables.ashbyErasedLinks.includes(id));
  tables.ashbyErasedLinks.push(...added);
  return { data: { status: 'ok', listed: mine.length, added: added.length }, error: null };
}

// ── JWT constants ────────────────────────────────────────────────────

const JWT_AAL2 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const VALID_TOKEN = 'Bearer ' + JWT_AAL2;

// ── Auth helpers ─────────────────────────────────────────────────────

function makeAdmin(): AuthUser {
  return { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'admin@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: 'org-0000-0000-0000-000000000001' };
}

function makeInterviewer(): AuthUser {
  return { id: '22222222-2222-4222-8222-222222222222', email: 'interviewer@example.com', aal: 'aal2', active: true, appRole: 'interviewer', orgId: 'org-0000-0000-0000-000000000001' };
}

function makeViewer(): AuthUser {
  return { id: 'user-view-0000-0000-000000000003', email: 'viewer@example.com', aal: 'aal1', active: true, appRole: 'viewer', orgId: null };
}

// ── App factory ──────────────────────────────────────────────────────

let auditEntries: any[] = [];

function createGovApp(user: AuthUser) {
  _idCounter = 100;
  tables = freshTables();
  mockFromImpl = makeFrom;
  mockRpcImpl = fakeRpc;
  auditEntries = [];
  queryLog = [];
  failNext = null;

  const app = createApp({
    authDeps: { getUser: mockAuthGetUser(user, JWT_AAL2) },
    auditSinkOverride: async (entry: any) => { auditEntries.push(entry); },
  });

  return { app, auditEntries: () => auditEntries, tables, queryLog };
}

// ── Tests ────────────────────────────────────────────────────────────

describe('GOV-04: Legal Holds', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should create a legal hold (admin only)', async () => {
    const { app } = createGovApp(makeAdmin());

    const res = await request(app)
      .post('/api/dsar/legal-holds')
      .set('Authorization', VALID_TOKEN)
      .send({
        entity_type: 'candidate',
        entity_id: '11111111-1111-4111-8111-111111111111',
        hold_reason: 'Active litigation case #1234',
        hold_source: 'litigation_hold',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.holdReason).toBe('Active litigation case #1234');
    expect(res.body.data.releasedAt == null).toBe(true);
  });

  it('should reject legal hold creation by non-admin', async () => {
    const { app } = createGovApp(makeInterviewer());
    const res = await request(app)
      .post('/api/dsar/legal-holds')
      .set('Authorization', VALID_TOKEN)
      .send({
        entity_type: 'candidate',
        entity_id: '11111111-1111-4111-8111-111111111111',
        hold_reason: 'Test hold',
        hold_source: 'internal_investigation',
      });
    expect(res.status).toBe(403);
  });

  it('should release a legal hold', async () => {
    const { app } = createGovApp(makeAdmin());
    const createRes = await request(app)
      .post('/api/dsar/legal-holds')
      .set('Authorization', VALID_TOKEN)
      .send({
        entity_type: 'candidate',
        entity_id: '11111111-1111-4111-8111-111111111111',
        hold_reason: 'Test hold for release',
        hold_source: 'court_order',
      });
    expect(createRes.status).toBe(201);
    const holdId = createRes.body.data.id;

    const releaseRes = await request(app)
      .post(`/api/dsar/legal-holds/${holdId}/release`)
      .set('Authorization', VALID_TOKEN)
      .send({ release_reason: 'Case resolved' });

    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body.data.releasedAt).not.toBeNull();
  });

  it('should block erasure when legal hold is active', async () => {
    const { app } = createGovApp(makeAdmin());
    // Create legal hold
    await request(app)
      .post('/api/dsar/legal-holds')
      .set('Authorization', VALID_TOKEN)
      .send({
        entity_type: 'candidate',
        entity_id: '11111111-1111-4111-8111-111111111111',
        hold_reason: 'Active litigation',
        hold_source: 'litigation_hold',
      });

    const dsarRes = await request(app)
      .post('/api/dsar')
      .set('Authorization', VALID_TOKEN)
      .send({
        candidate_id: '11111111-1111-4111-8111-111111111111',
        request_type: 'delete',
      });
    expect(dsarRes.status).toBe(201);
    const dsarId = dsarRes.body.data.id;

    const deleteRes = await request(app)
      .post(`/api/dsar/${dsarId}/delete`)
      .set('Authorization', VALID_TOKEN);

    expect(deleteRes.status).toBe(409);
    expect(deleteRes.body.error.type).toBe('conflict');
    expect(deleteRes.body.error.holds.length).toBeGreaterThanOrEqual(1);
  });

  it('should check legal hold status for an entity', async () => {
    const { app } = createGovApp(makeAdmin());
    await request(app)
      .post('/api/dsar/legal-holds')
      .set('Authorization', VALID_TOKEN)
      .send({
        entity_type: 'candidate',
        entity_id: '11111111-1111-4111-8111-111111111111',
        hold_reason: 'Investigation Q3',
        hold_source: 'internal_investigation',
      });

    const checkRes = await request(app)
      .get('/api/dsar/legal-holds/check?entity_type=candidate&entity_id=11111111-1111-4111-8111-111111111111')
      .set('Authorization', VALID_TOKEN);

    expect(checkRes.status).toBe(200);
    expect(checkRes.body.data.under_legal_hold).toBe(true);
  });

  it('should report no holds when none exist', async () => {
    const { app } = createGovApp(makeAdmin());
    const checkRes = await request(app)
      .get('/api/dsar/legal-holds/check?entity_type=candidate&entity_id=11111111-1111-4111-8111-111111111111')
      .set('Authorization', VALID_TOKEN);
    expect(checkRes.status).toBe(200);
    expect(checkRes.body.data.under_legal_hold).toBe(false);
  });
});

describe('GOV-05: DSAR — Create and Status', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should create a DSAR export request', async () => {
    const { app } = createGovApp(makeInterviewer());
    const res = await request(app)
      .post('/api/dsar')
      .set('Authorization', VALID_TOKEN)
      .send({
        candidate_id: '11111111-1111-4111-8111-111111111111',
        request_type: 'export',
        notes: 'Candidate requested data export',
      });
    expect(res.status).toBe(201);
    expect(res.body.data.requestType).toBe('export');
    expect(res.body.data.requestStatus).toBe('pending');
  });

  it('should create a DSAR delete request', async () => {
    const { app } = createGovApp(makeInterviewer());
    const res = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'delete',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.requestType).toBe('delete');
  });

  it('should create a DSAR correct request', async () => {
    const { app } = createGovApp(makeInterviewer());
    const res = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'correct',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.requestType).toBe('correct');
  });

  it('should get DSAR status by ID', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;
    const getRes = await request(app).get(`/api/dsar/${dsarId}`).set('Authorization', VALID_TOKEN);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.id).toBe(dsarId);
  });

  it('should list DSARs for a candidate', async () => {
    const { app } = createGovApp(makeInterviewer());
    await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'delete',
    });
    const listRes = await request(app)
      .get('/api/dsar/candidate/11111111-1111-4111-8111-111111111111')
      .set('Authorization', VALID_TOKEN);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.length).toBe(2);
  });

  it('should fulfill a DSAR request', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;
    const fulfillRes = await request(app).post(`/api/dsar/${dsarId}/fulfill`).set('Authorization', VALID_TOKEN).send({ status: 'fulfilled' });
    expect(fulfillRes.status).toBe(200);
    expect(fulfillRes.body.data.requestStatus).toBe('fulfilled');
  });

  it('a deletion request cannot be marked fulfilled by hand, but can be cancelled', async () => {
    const { app } = createGovApp(makeInterviewer());
    const made = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'delete',
    });
    expect(made.status).toBe(201);
    const send = (status: string) => request(app).post(`/api/dsar/${made.body.data.id}/fulfill`).set('Authorization', VALID_TOKEN).send({ status });
    const byHand = await send('fulfilled');
    expect(byHand.status).toBe(409);
    expect(byHand.body.error.code).toBe('deletion_not_run');
    const cancelled = await send('cancelled');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.requestStatus).toBe('cancelled');
  });

  it('should reject a DSAR request with reason', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;
    const rejectRes = await request(app).post(`/api/dsar/${dsarId}/fulfill`).set('Authorization', VALID_TOKEN).send({ status: 'rejected', rejection_reason: 'Insufficient identification' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.requestStatus).toBe('rejected');
  });
});

describe('GOV-05: DSAR Export', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should export candidate data with recording consent', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const exportRes = await request(app).post(`/api/dsar/${dsarId}/export`).set('Authorization', VALID_TOKEN);
    expect(exportRes.status).toBe(200);
    expect(exportRes.body.data.candidate.name).toBe('Alice Applicant');
    expect(exportRes.body.data.recordingDataIncluded).toBe(true);
  });

  it('should NOT include recording data for job_application consent only', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '33333333-3333-4333-8333-333333333333', request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const exportRes = await request(app).post(`/api/dsar/${dsarId}/export`).set('Authorization', VALID_TOKEN);
    expect(exportRes.status).toBe(200);
    expect(exportRes.body.data.recordingDataIncluded).toBe(false);
    expect(exportRes.body.data.recordings.length).toBe(0);
  });

  const ALICE_ID = '11111111-1111-4111-8111-111111111111';
  const askFor = async (app: any, type = 'export') => (await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN)
    .send({ candidate_id: ALICE_ID, request_type: type })).body.data.id as string;

  it('holds the words of the calls and the resume, and the request is fulfilled by the person who asked', async () => {
    const { app } = createGovApp(makeInterviewer());
    const dsarId = await askFor(app);
    const { body } = await request(app).post(`/api/dsar/${dsarId}/export`).set('Authorization', VALID_TOKEN);
    expect(body.data.transcripts).toEqual([expect.objectContaining({ speaker: 'bot', text: 'Tell me about your experience.' })]);
    expect(body.data.resumes).toEqual([expect.objectContaining({ file_name: 'alice_resume.pdf' })]);
    const row = tables.dsarRequests.find((r) => r.id === dsarId);
    expect(row).toMatchObject({ request_status: 'fulfilled', reviewed_by: row.requested_by });
  });

  it('is recorded under the person who ran it, not the one who opened the request', async () => {
    const { app } = createGovApp(makeInterviewer());
    const dsarId = await askFor(app);
    const row = tables.dsarRequests.find((r) => r.id === dsarId);
    const ranBy = row.requested_by;
    row.requested_by = '99999999-9999-4999-8999-999999999999';
    await request(app).post(`/api/dsar/${dsarId}/export`).set('Authorization', VALID_TOKEN).expect(200);
    expect(tables.dsarRequests.find((r) => r.id === dsarId)).toMatchObject({ request_status: 'fulfilled', reviewed_by: ranBy });
  });

  // `skip` steps over the reads that come before: the session list is read before the recordings of those sessions.
  it.each([
    ['call_sessions', 0], ['call_sessions', 1], ['assessments', 0], ['transcript_turns', 0], ['resumes', 0],
  ])('answers 500 and is not fulfilled when a part of it cannot be read (%s, read %i)', async (table, skip) => {
    const { app } = createGovApp(makeInterviewer());
    const dsarId = await askFor(app);
    failNext = { table: table as string, op: 'select', skip: skip as number };
    const res = await request(app).post(`/api/dsar/${dsarId}/export`).set('Authorization', VALID_TOKEN);
    expect(res.status).toBe(500);
    expect(failNext).toBeNull();
    expect(tables.dsarRequests.find((r) => r.id === dsarId).request_status).toBe('in_progress');
  });

  it('a failed look at who owns the candidate is an error, not a refusal on record', async () => {
    const { app } = createGovApp(makeInterviewer());
    const dsarId = await askFor(app);
    const audited: string[] = [];
    setAuditSink(async (row: any) => { audited.push(row.event ?? row.action); });
    failNext = { table: 'candidates', op: 'select' };
    const res = await request(app).get(`/api/dsar/${dsarId}`).set('Authorization', VALID_TOKEN);
    expect(res.status).toBe(500);
    expect(audited).not.toContain('rbac.ownership_denied');
  });

  it('an unread request is not "not found", and an unread list is not "no requests"', async () => {
    const { app } = createGovApp(makeInterviewer());
    const dsarId = await askFor(app);
    failNext = { table: 'data_subject_requests', op: 'select' };
    expect((await request(app).get(`/api/dsar/${dsarId}`).set('Authorization', VALID_TOKEN)).status).toBe(500);
    failNext = { table: 'data_subject_requests', op: 'select' };
    expect((await request(app).get(`/api/dsar/candidate/${ALICE_ID}`).set('Authorization', VALID_TOKEN)).status).toBe(500);
  });

  it('a correction that is saved but not marked done is a success with a log line', async () => {
    const { app } = createGovApp(makeInterviewer());
    const dsarId = await askFor(app, 'correct');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failNext = { table: 'data_subject_requests', op: 'update' };
    const res = await request(app).post(`/api/dsar/${dsarId}/correct`).set('Authorization', VALID_TOKEN)
      .send({ corrections: [{ field: 'name', value: 'Alice Corrected' }] });
    expect(res.status).toBe(200);
    expect(tables.candidates[0].name).toBe('Alice Corrected');
    expect(logged.mock.calls.flat().join('\n')).toContain('dsar_status_update_failed');
  });

  it('should include v2 scorecard fields in the assessment export projection (v1 rows intact)', async () => {
    const { app } = createGovApp(makeInterviewer());
    const ALICE = '11111111-1111-4111-8111-111111111111';
    // Make the existing v1 assessment realistic (DB carries schema_version=1 +
    // defaulted scoring_status), so the projection reports the discriminator.
    Object.assign(tables.assessments[0], {
      schema_version: 1,
      revision: 1,
      weighted_score_5: null,
      scoring_status: 'complete',
      metric_results: null,
    });
    // Add a schema_version=2 assessment for the same candidate.
    tables.assessments.push({
      id: '00000000-0000-4000-8000-0000000000e2',
      candidate_id: ALICE,
      overall_score: 88,
      recommendation: 'advance',
      summary: null,
      created_at: '2025-06-01T00:00:00.000Z',
      schema_version: 2,
      revision: 2,
      scorecard_version_id: '00000000-0000-4000-8000-0000000000sv',
      weighted_score_5: 4.5,
      scoring_status: 'complete',
      metric_results: [
        {
          configMetricId: '00000000-0000-4000-8000-0000000000m1',
          score: 5,
          evidenceStatus: 'scored',
          rationale: 'excellent',
          evidenceRefs: ['turn:3'],
          // The stored snapshot embeds the recruiter's INTERNAL scoring config;
          // the DSAR export must strip instruction/rubric/weightBps.
          metric: {
            id: '00000000-0000-4000-8000-0000000000m1',
            key: 'communication',
            name: 'Customer Communication',
            instruction: 'INTERNAL-INSTRUCTION-MARKER judge clarity to a customer',
            rubric: { 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'e' },
            weightBps: 6000,
          },
        },
      ],
    });

    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: ALICE, request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const exportRes = await request(app).post(`/api/dsar/${dsarId}/export`).set('Authorization', VALID_TOKEN);
    expect(exportRes.status).toBe(200);
    const exported: any[] = exportRes.body.data.assessments;

    const v1 = exported.find((a) => a.schema_version === 1);
    const v2 = exported.find((a) => a.schema_version === 2);
    expect(v1).toBeTruthy();
    expect(v2).toBeTruthy();

    // v1 export shape intact: original fields preserved, v2 columns null.
    expect(v1.overall_score).toBe(85);
    expect(v1.recommendation).toBe('advance');
    expect(v1.summary).toBe('Strong candidate');
    expect(v1.revision).toBe(1);
    expect(v1.weighted_score_5).toBeNull();
    expect(v1.metric_results).toBeNull();

    // v2 export is COMPLETE for the data subject's OWN judgement, but stripped of
    // the recruiter's internal scoring config.
    expect(v2.revision).toBe(2);
    expect(v2.weighted_score_5).toBe(4.5);
    expect(v2.scoring_status).toBe('complete');
    expect(Array.isArray(v2.metric_results)).toBe(true);
    // Candidate-facing fields PRESENT: score, rationale, evidence status, and the
    // metric's key + name.
    expect(v2.metric_results[0].metric.key).toBe('communication');
    expect(v2.metric_results[0].metric.name).toBe('Customer Communication');
    expect(v2.metric_results[0].score).toBe(5);
    expect(v2.metric_results[0].rationale).toBe('excellent');
    expect(v2.metric_results[0].evidenceStatus).toBe('scored');
    expect(v2.metric_results[0].evidenceRefs).toEqual(['turn:3']);
    // FIX 4: internal recruiter scoring IP DROPPED — instruction/rubric/weightBps
    // must not leak to a candidate-owner via the DSAR export.
    expect(v2.metric_results[0].metric.instruction).toBeUndefined();
    expect(v2.metric_results[0].metric.rubric).toBeUndefined();
    expect(v2.metric_results[0].metric.weightBps).toBeUndefined();
    // Belt-and-braces: the internal instruction text is nowhere in the payload.
    expect(JSON.stringify(exportRes.body)).not.toContain('INTERNAL-INSTRUCTION-MARKER');
  });
});

describe('GOV-05: DSAR Delete (Erasure)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should delete candidate data when no legal hold exists', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '33333333-3333-4333-8333-333333333333', request_type: 'delete',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const deleteRes = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.data.success).toBe(true);
  });

  it('should block deletion when legal hold is active', async () => {
    const { app } = createGovApp(makeAdmin());
    await request(app).post('/api/dsar/legal-holds').set('Authorization', VALID_TOKEN).send({
      entity_type: 'candidate',
      entity_id: '11111111-1111-4111-8111-111111111111',
      hold_reason: 'Regulatory investigation',
      hold_source: 'regulatory',
    });
    const dsarRes = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'delete',
    });
    expect(dsarRes.status).toBe(201);
    const dsarId = dsarRes.body.data.id;

    const deleteRes = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
    expect(deleteRes.status).toBe(409);
    expect(deleteRes.body.error.holds.length).toBeGreaterThanOrEqual(1);
  });

  // M017 (ADR-0018): a live Ashby link is what the import and the phone-parsing profile sweep act
  // on, so erasure terminates it — or the Ashby record would re-collect the erased person's data.
  it('terminates the candidate\'s live Ashby links BEFORE the candidate row is deleted', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const alice = '11111111-1111-4111-8111-111111111111';
    const { app, tables, queryLog } = createGovApp(makeInterviewer());
    tables.ashbyApplicationLinks.push(
      { id: 'link-live', candidate_id: bob, terminal_state: null, terminal_reason: null },
      { id: 'link-withdrawn', candidate_id: bob, terminal_state: 'withdrawn', terminal_reason: 'terminal_cancel' },
      { id: 'link-other', candidate_id: alice, terminal_state: null, terminal_reason: null },
    );
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: bob, request_type: 'delete',
    });
    expect(crate.status).toBe(201);

    const deleteRes = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.data.deleted_entities).toContain('ashby_link_terminated:1');

    const link = (id: string) => tables.ashbyApplicationLinks.find(l => l.id === id);
    expect(link('link-live')).toMatchObject({ terminal_state: 'deleted', terminal_reason: 'subject_erasure' });
    // Already terminal: its own state and reason survive. Another candidate's link is untouched.
    expect(link('link-withdrawn')).toMatchObject({ terminal_state: 'withdrawn', terminal_reason: 'terminal_cancel' });
    expect(link('link-other')).toMatchObject({ terminal_state: null, terminal_reason: null });

    // The write itself: scoped to the candidate and to live links only.
    expect(queryLog.filter(e => e.table === 'ashby_application_links').map(e => [e.method, ...e.args])).toEqual([
      ['update', { terminal_state: 'deleted', terminal_reason: 'subject_erasure', updated_at: expect.any(String) }],
      ['eq', 'candidate_id', bob],
      ['is', 'terminal_state', null],
      // 0203: then one read of this person's links, for the Ashby candidate ids the change log holds.
      ['eq', 'candidate_id', bob],
    ]);
    // `candidate_id` is `on delete set null`, so the order is load-bearing.
    const linkUpdate = queryLog.findIndex(e => e.table === 'ashby_application_links' && e.method === 'update');
    const candidateDelete = queryLog.findIndex(e => e.table === 'candidates' && e.method === 'delete');
    expect(linkUpdate).toBeGreaterThanOrEqual(0);
    expect(candidateDelete).toBeGreaterThan(linkUpdate);
    expect(tables.candidates.map(c => c.id)).toEqual([alice]);
  });

  it('a failed link termination keeps the candidate and the request in progress, and a retry completes', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const { app, tables } = createGovApp(makeInterviewer());
    tables.ashbyApplicationLinks.push({ id: 'link-live', candidate_id: bob, terminal_state: null, terminal_reason: null });
    let failLinks = true;
    mockFromImpl = (tableName: string) => {
      const q = makeFrom(tableName);
      if (tableName === 'ashby_application_links' && failLinks) {
        q.then = (resolve: any) => Promise.resolve({ data: null, error: { message: 'synthetic failure' } }).then(resolve);
      }
      return q;
    };
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: bob, request_type: 'delete',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const failed = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
    expect(failed.status).toBe(500);
    // `candidate_id` is `on delete set null`: deleting the row now would orphan a live link.
    expect(tables.candidates.map(c => c.id)).toContain(bob);
    expect(tables.ashbyApplicationLinks[0]).toMatchObject({ terminal_state: null });
    expect(tables.dsarRequests.find(r => r.id === dsarId)).toMatchObject({ request_status: 'in_progress' });
    expect(tables.governanceAudits).toContainEqual(expect.objectContaining({
      action: 'data_deleted',
      outcome: 'failure',
      entity_id: bob,
      details: { dsar_id: dsarId, stage: 'ashby_links', code: 'ashby_link_terminate_error', do_not_call: 'added' },
    }));

    failLinks = false;
    const retried = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
    expect(retried.status).toBe(200);
    expect(retried.body.data.deleted_entities).toContain('ashby_link_terminated:1');
    expect(tables.ashbyApplicationLinks[0]).toMatchObject({ terminal_state: 'deleted', terminal_reason: 'subject_erasure' });
    expect(tables.candidates.map(c => c.id)).not.toContain(bob);
    expect(tables.dsarRequests.find(r => r.id === dsarId)).toMatchObject({ request_status: 'fulfilled' });
  });

  it('a deletion blocked by a legal hold leaves the Ashby links live', async () => {
    const alice = '11111111-1111-4111-8111-111111111111';
    const { app, tables } = createGovApp(makeAdmin());
    tables.ashbyApplicationLinks.push({ id: 'link-live', candidate_id: alice, terminal_state: null, terminal_reason: null });
    await request(app).post('/api/dsar/legal-holds').set('Authorization', VALID_TOKEN).send({
      entity_type: 'candidate', entity_id: alice, hold_reason: 'Regulatory investigation', hold_source: 'regulatory',
    });
    const dsarRes = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: alice, request_type: 'delete',
    });

    const deleteRes = await request(app).post(`/api/dsar/${dsarRes.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
    expect(deleteRes.status).toBe(409);
    expect(tables.ashbyApplicationLinks[0]).toMatchObject({ terminal_state: null, terminal_reason: null });
    expect(tables.ashbyErasedLinks).toEqual([]);
  });

  // M031 (0140): a link that was ALREADY terminal keeps its own terminal_reason, and the request row goes
  // with the candidate (ON DELETE CASCADE), so after the delete nothing says the link was an erased
  // person's. The business-impact read model would count and list it. Erasure therefore lists EVERY
  // link of the person, while `candidate_id` still ties them, and only the new list is written.
  it('lists every Ashby link of the person, an already-terminal one too, BEFORE the candidate row is deleted (M031)', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const alice = '11111111-1111-4111-8111-111111111111';
    const { app, tables, queryLog } = createGovApp(makeInterviewer());
    tables.ashbyApplicationLinks.push(
      { id: 'link-live', candidate_id: bob, terminal_state: null, terminal_reason: null },
      { id: 'link-withdrawn', candidate_id: bob, terminal_state: 'withdrawn', terminal_reason: 'terminal_cancel' },
      { id: 'link-other', candidate_id: alice, terminal_state: null, terminal_reason: null },
    );
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: bob, request_type: 'delete',
    });
    expect(crate.status).toBe(201);

    const deleteRes = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.data.deleted_entities).toEqual(expect.arrayContaining(['ashby_link_terminated:1', 'ashby_link_erasure_listed:2']));
    expect([...tables.ashbyErasedLinks].sort()).toEqual(['link-live', 'link-withdrawn']);
    // The already-terminal link keeps its own state: the list is the only write for it.
    expect(tables.ashbyApplicationLinks.find(l => l.id === 'link-withdrawn')).toMatchObject({ terminal_state: 'withdrawn', terminal_reason: 'terminal_cancel' });

    // Each called once, scoped to the person; the listing after the live links are terminated and before the candidate goes.
    expect(queryLog.filter(e => e.table === 'rpc')).toEqual([
      // 0094: first of all, no more phone calls.
      { table: 'rpc', method: 'suppress_candidate_phone', args: [{ p_candidate_id: bob, p_reason: 'operator', p_source: 'operator', p_actor_id: makeInterviewer().id }] },
      { table: 'rpc', method: 'mark_ashby_application_links_erased', args: [{ p_candidate_id: bob }] },
      // 0203: then the Ask Hiku change log loses the person, also before the candidate goes.
      { table: 'rpc', method: 'hiku_change_log_erase_candidate', args: [{ p_candidate_id: bob, p_ashby_candidate_id: null }] },
      // 0220: then every stored Ask Hiku session (any of them may know the person).
      { table: 'rpc', method: 'hiku_sessions_erase_all', args: [undefined] },
      // 0241: and every stored pasted picture (a screenshot may show the person; pictures cannot be selected per person).
      { table: 'rpc', method: 'hiku_pictures_erase_all', args: [undefined] },
    ]);
    const linkUpdate = queryLog.findIndex(e => e.table === 'ashby_application_links' && e.method === 'update');
    const listed = queryLog.findIndex(e => e.table === 'rpc' && e.method === 'mark_ashby_application_links_erased');
    const candidateDelete = queryLog.findIndex(e => e.table === 'candidates' && e.method === 'delete');
    expect(listed).toBeGreaterThan(linkUpdate);
    expect(candidateDelete).toBeGreaterThan(listed);
    expect(candidateDelete).toBeGreaterThan(queryLog.findIndex(e => e.table === 'rpc' && e.method === 'hiku_change_log_erase_candidate'));
  });

  it('0220: a failed session erasure keeps the candidate and the request in progress; a retry completes', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const { app, tables } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({ candidate_id: bob, request_type: 'delete' });
    expect(crate.status).toBe(201);
    sessionEraseFails = 'XX000';
    try {
      const first = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
      expect(first.status).toBe(500);
      expect(tables.candidates.some((c: { id: string }) => c.id === bob)).toBe(true);
    } finally {
      sessionEraseFails = null;
    }
    const retry = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
    expect(retry.status).toBe(200);
    expect(retry.body.data.deleted_entities).toEqual(expect.arrayContaining(['hiku_sessions_erased:0']));
  });

  it('0241: a failed picture erasure keeps the candidate and the request in progress; a retry completes and says how many pictures went', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const { app, tables } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({ candidate_id: bob, request_type: 'delete' });
    pictureEraseFails = 'XX000';
    try {
      const first = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
      expect(first.status).toBe(500);
      expect(tables.candidates.some((c: { id: string }) => c.id === bob)).toBe(true);
    } finally {
      pictureEraseFails = null;
    }
    const retry = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
    expect(retry.status).toBe(200);
    expect(retry.body.data.deleted_entities).toEqual(expect.arrayContaining(['hiku_pictures_erased:0']));
  });

  it('0241: before the migration is applied (no such function) there is no picture to erase: the erasure completes', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({ candidate_id: bob, request_type: 'delete' });
    pictureEraseFails = 'PGRST202';
    try {
      const res = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
      expect(res.status).toBe(200);
    } finally {
      pictureEraseFails = null;
    }
  });

  it('0220: before the migration is applied (no such function) there is no session to erase: the erasure completes', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({ candidate_id: bob, request_type: 'delete' });
    sessionEraseFails = 'PGRST202';
    try {
      const res = await request(app).post(`/api/dsar/${crate.body.data.id}/delete`).set('Authorization', VALID_TOKEN);
      expect(res.status).toBe(200);
    } finally {
      sessionEraseFails = null;
    }
  });

  it('a failed or refused erasure listing keeps the candidate and the request in progress, and a retry completes (M031)', async () => {
    const bob = '33333333-3333-4333-8333-333333333333';
    const { app, tables } = createGovApp(makeInterviewer());
    tables.ashbyApplicationLinks.push({ id: 'link-withdrawn', candidate_id: bob, terminal_state: 'withdrawn', terminal_reason: 'terminal_cancel' });
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: bob, request_type: 'delete',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    // A database error, a refusal and an empty answer all fail closed: after the candidate delete
    // nothing could tie the link to the person again.
    const answers: Array<{ data: unknown; error: unknown; code: string }> = [
      { data: null, error: { message: 'synthetic failure' }, code: 'ashby_erasure_list_error' },
      { data: { status: 'no_erasure_request' }, error: null, code: 'ashby_erasure_list_refused' },
      { data: null, error: null, code: 'ashby_erasure_list_refused' },
    ];
    for (const answer of answers) {
      mockRpcImpl = async (fn, args) => (fn === 'suppress_candidate_phone' ? fakeRpc(fn, args) : { data: answer.data, error: answer.error });
      const failed = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
      expect(failed.status).toBe(500);
      expect(tables.candidates.map(c => c.id)).toContain(bob);
      expect(tables.dsarRequests.find(r => r.id === dsarId)).toMatchObject({
        request_status: 'in_progress', notes: `Ashby erasure list incomplete (${answer.code})`,
      });
      expect(tables.governanceAudits).toContainEqual(expect.objectContaining({
        action: 'data_deleted',
        outcome: 'failure',
        entity_id: bob,
        details: { dsar_id: dsarId, stage: 'ashby_erasure_list', code: answer.code, do_not_call: 'added' },
      }));
    }
    expect(tables.ashbyErasedLinks).toEqual([]);

    mockRpcImpl = fakeRpc;
    const retried = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
    expect(retried.status).toBe(200);
    expect(retried.body.data.deleted_entities).toContain('ashby_link_erasure_listed:1');
    expect(tables.ashbyErasedLinks).toEqual(['link-withdrawn']);
    expect(tables.candidates.map(c => c.id)).not.toContain(bob);
    expect(tables.dsarRequests.find(r => r.id === dsarId)).toMatchObject({ request_status: 'fulfilled' });
  });
});

describe('GOV-05: DSAR Delete stops safely', () => {
  const alice = '11111111-1111-4111-8111-111111111111';
  const session = '44444444-4444-4444-8444-444444444444';
  const resume = 'aaaaaaaa-0000-4000-8000-000000000001';

  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  /** An open deletion request for a person with a session, a transcript, an assessment and a resume, no file stored. */
  async function openRequest() {
    const ctx = createGovApp(makeInterviewer());
    ctx.tables.callSessions.find(c => c.id === session)!.recording_object_key = null;
    const created = await request(ctx.app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({ candidate_id: alice, request_type: 'delete' });
    expect(created.status).toBe(201);
    const dsarId = created.body.data.id as string;
    return {
      ...ctx,
      dsarId,
      run: () => request(ctx.app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN),
      dsar: () => ctx.tables.dsarRequests.find(r => r.id === dsarId),
      /** Rows of the person, in the order the erasure deletes them. */
      left: () => ({
        turns: ctx.tables.transcriptTurns.filter(t => t.session_id === session).length,
        assessments: ctx.tables.assessments.filter(a => a.candidate_id === alice).length,
        sessions: ctx.tables.callSessions.filter(c => c.candidate_id === alice).length,
        resume: ctx.tables.resumes.filter(r => r.id === resume).length,
        candidate: ctx.tables.candidates.filter(c => c.id === alice).length,
      }),
      failures: () => ctx.tables.governanceAudits.filter(a => a.action === 'data_deleted' && a.outcome === 'failure'),
      successes: () => ctx.tables.governanceAudits.filter(a => a.action === 'data_deleted' && a.outcome === 'success'),
    };
  }
  const WHOLE = { turns: 1, assessments: 1, sessions: 1, resume: 1, candidate: 1 };
  const GONE = { turns: 0, assessments: 0, sessions: 0, resume: 0, candidate: 0 };
  const hold = (entityType: string, entityId: string) => ({
    id: nextId(), entity_type: entityType, entity_id: entityId, hold_reason: 'case', hold_source: 'litigation_hold',
    placed_by: 'admin', placed_at: ts(), released_at: null, released_by: null, release_reason: null,
  });

  it('a person without phone records is deleted with transcript and resume, and the request is fulfilled', async () => {
    const t = await openRequest();
    const res = await t.run();
    expect(res.status).toBe(200);
    expect(t.left()).toEqual(GONE);
    expect(t.dsar()).toMatchObject({ request_status: 'fulfilled' });
    expect(t.successes()).toHaveLength(1);
    expect(t.failures()).toEqual([]);
  });

  it.each<[string, NonNullable<typeof failNext>, string, string]>([
    ['the session list', { table: 'call_sessions', op: 'select' }, 'session_list', 'session_list_read_error'],
    ['the assessment list', { table: 'assessments', op: 'select' }, 'assessment_list', 'assessment_list_read_error'],
    ['the legal holds of the candidate', { table: 'legal_holds', op: 'select' }, 'legal_holds', 'legal_hold_check_error'],
    ['the legal holds of a session', { table: 'legal_holds', op: 'select', skip: 1 }, 'legal_holds', 'legal_hold_check_error'],
    ['the resume row', { table: 'resumes', op: 'select' }, 'resume_read', 'resume_read_error'],
    ['the erasure exceptions', { table: 'erasure_exceptions', op: 'select' }, 'erasure_exceptions', 'erasure_exception_check_error'],
    ['the phone records', { table: 'phone_engagements', op: 'select' }, 'undeletable_records', 'undeletable_records_check_error'],
    ['the reconciliation log of the sessions', { table: 'reconciliation_log', op: 'select', skip: 1 }, 'undeletable_records', 'undeletable_records_check_error'],
  ])('a failed read of %s stops before anything is deleted; a second run completes', async (_name, fail, stage, code) => {
    const t = await openRequest();
    failNext = { ...fail };
    const res = await t.run();
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe(code);
    expect(t.left()).toEqual(WHOLE);
    expect(t.dsar()).toMatchObject({ request_status: 'in_progress', notes: expect.stringContaining(code) });
    expect(t.failures()).toEqual([expect.objectContaining({ entity_id: alice, details: { dsar_id: t.dsarId, stage, code, do_not_call: 'added' } })]);

    expect((await t.run()).status).toBe(200);
    expect(t.left()).toEqual(GONE);
    expect(t.successes()).toHaveLength(1);
  });

  it('a failed read of the candidate row stops before anything is deleted', async () => {
    const t = await openRequest();
    // The route reads the candidate once for its ownership check; the erasure's own read is the next one.
    failNext = { table: 'candidates', op: 'select', skip: 1 };
    const res = await t.run();
    expect(res.body.error.code).toBe('candidate_read_error');
    expect(t.left()).toEqual(WHOLE);
    expect(t.dsar()).toMatchObject({ request_status: 'in_progress' });
  });

  it.each<[string, NonNullable<typeof failNext>, string, Partial<typeof WHOLE>]>([
    ['Ashby link', { table: 'ashby_application_links', op: 'update' }, 'ashby_link_terminate_error', WHOLE],
    ['transcript', { table: 'transcript_turns', op: 'delete' }, 'transcript_delete_error', { turns: 1, assessments: 1, candidate: 1 }],
    ['assessment', { table: 'assessments', op: 'delete' }, 'assessment_delete_error', { assessments: 1, sessions: 1, candidate: 1 }],
    ['invite', { table: 'candidate_invites', op: 'delete' }, 'invite_delete_error', { sessions: 1, resume: 1, candidate: 1 }],
    ['session', { table: 'call_sessions', op: 'delete' }, 'session_delete_error', { sessions: 1, resume: 1, candidate: 1 }],
    ['resume', { table: 'resumes', op: 'delete' }, 'resume_delete_error', { resume: 1, candidate: 1 }],
    ['candidate', { table: 'candidates', op: 'delete' }, 'candidate_delete_error', { candidate: 1 }],
  ])('a failed %s step stops, is never reported as done, and a second run completes', async (_name, fail, code, still) => {
    const t = await openRequest();
    failNext = { ...fail };
    const res = await t.run();
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe(code);
    expect(t.left()).toMatchObject(still);
    expect(t.dsar()).toMatchObject({ request_status: 'in_progress', fulfilled_at: null });
    expect(t.failures()).toEqual([expect.objectContaining({ details: expect.objectContaining({ code }) })]);
    expect(t.successes()).toEqual([]);

    expect((await t.run()).status).toBe(200);
    expect(t.left()).toEqual(GONE);
    expect(t.dsar()).toMatchObject({ request_status: 'fulfilled' });
  });

  it.each(['phone_engagements', 'phone_number_verifications', 'phone_rescreen_requests', 'phone_test_gates', 'reconciliation_log'])(
    'a row in %s: 409 with a clear answer, nothing deleted, the request stays in progress', async (table) => {
      const t = await openRequest();
      t.tables.other[table] = [{ id: nextId(), candidate_id: alice }];
      const res = await t.run();
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'undeletable_records_present', holds: [], message: expect.stringMatching(/Nothing was deleted/) });
      expect(res.body.error.message).toContain(LISTED_NOTE);
      expect(t.left()).toEqual(WHOLE);
      expect(t.dsar()).toMatchObject({ request_status: 'in_progress' });
      expect(t.failures()).toEqual([expect.objectContaining({
        details: { dsar_id: t.dsarId, stage: 'undeletable_records', code: 'undeletable_records_present', do_not_call: 'added', tables: [table] },
      })]);
    });

  it.each<[string, 'callSessions' | 'resumes', string, Record<string, unknown>]>([
    ['call recording', 'callSessions', session, { recording_object_key: 'recordings/session-001.webm' }],
    ['uploaded resume', 'resumes', resume, { file_path: 'uploads/cv.pdf' }],
  ])('a stored %s: 409 with a clear answer, nothing deleted, the pointer to the file stays', async (_name, table, id, file) => {
    const t = await openRequest();
    const row = t.tables[table].find(r => r.id === id)!;
    Object.assign(row, file);
    const res = await t.run();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'stored_files_present', message: expect.stringMatching(/must be removed first/) });
    expect(res.body.error.message).toContain(LISTED_NOTE);
    expect(t.left()).toEqual(WHOLE);
    expect(row).toMatchObject(file);
    expect(t.dsar()).toMatchObject({ request_status: 'in_progress' });
  });

  it.each([
    ['two holds on the candidate', [['candidate', alice], ['candidate', alice]]],
    ['two holds on a session', [['session', session], ['session', session]]],
    ['a hold on the transcript', [['transcript', session]]],
    ['a hold on the recording', [['recording', session]]],
    ['a hold on the resume', [['resume', resume]]],
  ])('%s: 409 with every hold, nothing deleted', async (_name, holds) => {
    const t = await openRequest();
    t.tables.legalHolds.push(...holds.map(([type, id]) => hold(type!, id!)));
    const res = await t.run();
    expect(res.status).toBe(409);
    expect(res.body.error.holds).toHaveLength(holds.length);
    expect(res.body.error.message).toBe(`Deletion blocked by active legal hold(s).${LISTED_NOTE}`);
    expect(t.left()).toEqual(WHOLE);
    expect(t.dsar()).toMatchObject({ request_status: 'pending', legal_hold_blocked: true });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['already on it', { ...LISTED, already_suppressed: true }, LISTED_NOTE],
    ['no number', { status: 'phone_absent' }, NO_NUMBER_NOTE],
  ])('the do-not-call list, %s: every refusal says so, and never more than that', async (_name, answer, note) => {
    doNotCallAnswer = answer;
    try {
      const refusals: Array<[(t: Awaited<ReturnType<typeof openRequest>>) => unknown, string]> = [
        [t => { t.tables.other.phone_engagements = [{ id: nextId(), candidate_id: alice }]; }, 'stays in progress.'],
        [t => { t.tables.resumes.find(r => r.id === resume)!.file_path = 'uploads/cv.pdf'; }, 'stays in progress.'],
        [t => { t.tables.legalHolds.push(hold('candidate', alice)); }, 'active legal hold(s).'],
      ];
      for (const [arrange, before] of refusals) {
        const t = await openRequest();
        arrange(t);
        const res = await t.run();
        expect(res.status).toBe(409);
        expect(res.body.error.message.endsWith(`${before}${note}`)).toBe(true);
      }
    } finally { doNotCallAnswer = LISTED; }
  });

  it.each(['rejected', 'cancelled'])('a %s request puts nobody on the do-not-call list and says nothing about calls', async (status) => {
    const t = await openRequest();
    Object.assign(t.dsar(), { request_status: status, rejection_reason: 'withdrawn' });
    const res = await t.run();
    expect(res.status).toBe(409);
    expect(res.body.error.message).not.toMatch(/call/i);
    expect(t.queryLog.some(e => e.method === 'suppress_candidate_phone')).toBe(false);
  });

  it('a rejected request deletes nothing and stays rejected', async () => {
    const t = await openRequest();
    Object.assign(t.dsar(), { request_status: 'rejected', rejection_reason: 'not the person' });
    const res = await t.run();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('request_closed');
    expect(t.left()).toEqual(WHOLE);
    expect(t.dsar()).toMatchObject({ request_status: 'rejected' });
  });

  it('the hold status route says two holds are a hold, and never says "no hold" when it cannot read them', async () => {
    const { app, tables } = createGovApp(makeAdmin());
    const check = () => request(app).get(`/api/dsar/legal-holds/check?entity_type=candidate&entity_id=${alice}`).set('Authorization', VALID_TOKEN);
    for (const fail of [{ table: 'legal_holds', op: 'select' as const }, { table: 'erasure_exceptions', op: 'select' as const }]) {
      failNext = fail;
      const res = await check();
      expect(res.status).toBe(503);
      expect(res.body.data).toBeUndefined();
    }
    tables.legalHolds.push(hold('candidate', alice), hold('candidate', alice));
    const held = await check();
    expect(held.status).toBe(200);
    expect(held.body.data).toMatchObject({ under_legal_hold: true, erasure_blocked: true });
    expect(held.body.data.active_holds).toHaveLength(2);
  });
});

describe('GOV-05: DSAR Correct (Rectification)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should apply corrections to candidate data', async () => {
    const { app, tables } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'correct',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const correctRes = await request(app)
      .post(`/api/dsar/${dsarId}/correct`)
      .set('Authorization', VALID_TOKEN)
      .send({ corrections: [
        { field: 'name', value: 'Alice A. Applicant' },
        { field: 'skills', value: ['JavaScript', 'Python', 'Go'] },
      ] });
    expect(correctRes.status).toBe(200);
    expect(correctRes.body.data.success).toBe(true);
    expect(correctRes.body.data.corrections.length).toBe(2);

    const alice = tables.candidates.find((c: any) => c.id === '11111111-1111-4111-8111-111111111111');
    expect(alice?.name).toBe('Alice A. Applicant');
  });

  it('should reject corrections to governance/audit fields', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'correct',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;

    const correctRes = await request(app)
      .post(`/api/dsar/${dsarId}/correct`)
      .set('Authorization', VALID_TOKEN)
      .send({ corrections: [
        { field: 'id', value: 'new-id' },
        { field: 'created_at', value: '2020-01-01' },
        { field: 'consent_source', value: 'forged_consent' },
        { field: 'name', value: 'Valid Name' },
      ] });
    expect(correctRes.status).toBe(200);
    expect(correctRes.body.data.corrections.length).toBe(1);
    expect(correctRes.body.data.corrections[0].field).toBe('name');
  });
});

describe('GOV-10: Governance Audit Trail', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should record audit entries for governance actions', async () => {
    const { app, auditEntries } = createGovApp(makeAdmin());
    await request(app).post('/api/dsar/legal-holds').set('Authorization', VALID_TOKEN).send({
      entity_type: 'candidate', entity_id: '11111111-1111-4111-8111-111111111111',
      hold_reason: 'Audit test', hold_source: 'court_order',
    });
    const entries = auditEntries();
    const govAudit = entries.filter((e: any) => e.event === 'resource.create' && e.metadata?.hold_id);
    expect(govAudit.length).toBeGreaterThanOrEqual(1);
  });

  it('should track DSAR lifecycle in audit', async () => {
    const { app, auditEntries } = createGovApp(makeInterviewer());
    const createRes = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(createRes.status).toBe(201);
    const entries = auditEntries();
    const dsarAudit = entries.filter((e: any) => e.event === 'resource.create' && e.metadata?.dsar_id);
    expect(dsarAudit.length).toBeGreaterThanOrEqual(1);
  });
});

describe('D-009: Retain-default does NOT mean no erasure', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should allow erasure even when retention policy is indefinite', async () => {
    const { app, tables } = createGovApp(makeInterviewer());
    const candidatePolicy = tables.retentionPolicies.find((p: any) => p.data_category === 'candidate');
    expect(candidatePolicy?.retention_days).toBe(-1);

    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '33333333-3333-4333-8333-333333333333', request_type: 'delete',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;
    const deleteRes = await request(app).post(`/api/dsar/${dsarId}/delete`).set('Authorization', VALID_TOKEN);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.data.success).toBe(true);
  });
});

describe('Negative: job_application consent', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('canAccessRecordingData returns false for job_application consent', async () => {
    const { canAccessRecordingData } = await import('../lib/dsar.js');
    expect(canAccessRecordingData('job_application')).toBe(false);
    expect(canAccessRecordingData(null)).toBe(false);
    expect(canAccessRecordingData('')).toBe(false);
  });

  it('canAccessRecordingData returns true for explicit recording consent', async () => {
    const { canAccessRecordingData } = await import('../lib/dsar.js');
    expect(canAccessRecordingData('recording_consent')).toBe(true);
    expect(canAccessRecordingData('explicit_recording')).toBe(true);
  });
});

describe('Interviewer ownership scoping', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should allow interviewer to create DSAR for owned candidate', async () => {
    const { app } = createGovApp(makeInterviewer());
    const res = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(res.status).toBe(201);
  });

  it('should reject interviewer DSAR for unowned candidate', async () => {
    const { app, tables } = createGovApp(makeInterviewer());
    const bob = tables.candidates.find((c: any) => c.id === '33333333-3333-4333-8333-333333333333');
    if (bob) bob.owner_id = 'other-interviewer-id';

    const res = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '33333333-3333-4333-8333-333333333333', request_type: 'export',
    });
    expect(res.status).toBe(403);
  });
});

describe('Schema validation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setRateLimitStore(new MemoryRateLimitStore());
    setAuditSink(async () => {});
  });

  it('should reject DSAR create with invalid request_type', async () => {
    const { app } = createGovApp(makeInterviewer());
    const res = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'invalid_type',
    });
    expect(res.status).toBe(400);
  });

  it('should reject DSAR fulfill without rejection_reason when rejected', async () => {
    const { app } = createGovApp(makeInterviewer());
    const crate = await request(app).post('/api/dsar').set('Authorization', VALID_TOKEN).send({
      candidate_id: '11111111-1111-4111-8111-111111111111', request_type: 'export',
    });
    expect(crate.status).toBe(201);
    const dsarId = crate.body.data.id;
    const res = await request(app).post(`/api/dsar/${dsarId}/fulfill`).set('Authorization', VALID_TOKEN).send({ status: 'rejected' });
    expect(res.status).toBe(400);
  });

  it('should reject legal hold check without query params', async () => {
    const { app } = createGovApp(makeViewer());
    const res = await request(app).get('/api/dsar/legal-holds/check').set('Authorization', VALID_TOKEN);
    expect(res.status).toBe(400);
  });
});
