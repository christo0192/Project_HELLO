/**
 * M039 — the shared candidate scorecard view (routes/shared-view.ts,
 * lib/shared-viewer.ts, lib/shared-projection.ts), driven through the REAL app.
 *
 * The database is the in-memory PostgREST double (support/scale-db.ts): every
 * read runs its real filters against full, "rich" rows that hold every secret a
 * candidate row, an assessment and an R1 review can hold, so the tests prove the
 * projection's allowlist rather than a hand-trimmed fixture. The global
 * service-role client is replaced by a tripwire: the shared routes must use
 * only the database they are given.
 *
 * All fixtures are synthetic. No network, no real provider.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { Request, Response } from 'express';
import { createApp } from '../app.js';
import { auditTarget, type AuditEntry } from '../lib/audit.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import type { AccessResolution, TokenVerifier } from '../lib/auth.js';
import { createRequireSharedViewer, type SharedAccessResolver } from '../lib/shared-viewer.js';
import { selectPhoneAssessment, projectPhoneScorecard } from '../lib/shared-projection.js';
import { STAFF_LOCALE } from '../lib/r1/review.js';
import { createScaleDb, type Row } from './support/scale-db.js';
import { parseYamlDocument, validateNamed } from './support/openapi-schema.js';

// The app's own service-role client: a tripwire. The shared routes must read only the
// database they are given (sharedViewDeps.db), and the staff paths used here read nothing.
const globalClientCalls: string[] = [];
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => { globalClientCalls.push(`from:${table}`); throw new Error('global client used'); },
    rpc: (fn: string) => { globalClientCalls.push(`rpc:${fn}`); return Promise.resolve({ data: null, error: { message: 'global client used' } }); },
    storage: { from: () => { globalClientCalls.push('storage'); throw new Error('global client used'); } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

const spec = parseYamlDocument(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi/openapi.yaml'), 'utf8'),
);

// ════════════════════════════════════════════════════════════════════
//  Identities and tokens (synthetic)
// ════════════════════════════════════════════════════════════════════

const VIEWER_ID = '1a1a1a1a-1111-4111-8111-111111111111';
const VIEWER_SESSION = '5e5e5e5e-1111-4111-8111-111111111111';
const STAFF_ID = '2b2b2b2b-2222-4222-8222-222222222222';
const STAFF_SESSION = '5e5e5e5e-2222-4222-8222-222222222222';
const VIEWER_EMAIL = 'shared.viewer@dexity.com';

function jwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(claims)}.c2lnbmF0dXJlLXRlc3Q`;
}

const VIEWER_TOKEN = jwt({ sub: VIEWER_ID, session_id: VIEWER_SESSION, aal: 'aal1' });
const STAFF_TOKEN = jwt({ sub: STAFF_ID, session_id: STAFF_SESSION, aal: 'aal1' });

interface FakeUser { id: string; email: string | null; confirmed: boolean }
const users = new Map<string, FakeUser>();

/** Supabase Auth `getUser` double: a token it knows verifies, anything else is invalid. */
const getUser: TokenVerifier = async (token) => {
  const user = users.get(token);
  if (!user) return { data: { user: null }, error: { message: 'invalid token' } };
  return {
    data: {
      user: {
        id: user.id,
        email: user.email,
        email_confirmed_at: user.confirmed ? '2026-12-01T00:00:00Z' : null,
        app_metadata: {},
      },
    },
    error: null,
  };
};

/** Staff access: only the staff login has an allowlist entry. */
const resolveAccess = async (userId: string): Promise<AccessResolution> =>
  (userId === STAFF_ID ? { ok: true, role: 'admin', active: true } : { ok: false, status: 403 });

// ════════════════════════════════════════════════════════════════════
//  The database double and the rich fixture
// ════════════════════════════════════════════════════════════════════

const db = createScaleDb();
const selects: Array<{ table: string; columns: string }> = [];
/** The double's client, with every `select` column list recorded. */
const recordingDb = {
  from(table: string) {
    const builder = db.client.from(table) as Record<string, unknown>;
    const select = builder.select as (columns?: string, opts?: unknown) => unknown;
    return new Proxy(builder, {
      get(target, prop) {
        if (prop === 'select') {
          return (columns?: string, opts?: unknown) => {
            selects.push({ table, columns: columns ?? '' });
            return select(columns, opts);
          };
        }
        return (target as Record<string | symbol, unknown>)[prop];
      },
    });
  },
  rpc: (name: string, args?: Record<string, unknown>) => db.client.rpc(name, args),
};

const NOW = Date.parse('2026-12-04T10:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const HOUR = 3_600_000;

const CAND = 'c0c0c0c0-0000-4000-8000-000000000001';
const ROLE = 'a0a0a0a0-0000-4000-8000-000000000001';
const OWNER = 'b0b0b0b0-0000-4000-8000-000000000001';
const PHONE_SESSION = 'd0d0d0d0-0000-4000-8000-000000000001';
const R1_SESSION = 'd0d0d0d0-0000-4000-8000-000000000002';
const ROUND = 'e0e0e0e0-0000-4000-8000-000000000001';
const DRY_ROUND = 'e0e0e0e0-0000-4000-8000-000000000002';
const DRY_SESSION = 'd0d0d0d0-0000-4000-8000-000000000003';
const PHONE_ASSESSMENT = 'f0f0f0f0-0000-4000-8000-000000000001';
const R1_ASSESSMENT = 'f0f0f0f0-0000-4000-8000-000000000002';
const DRY_ASSESSMENT = 'f0f0f0f0-0000-4000-8000-000000000003';
const METRIC_A = '90909090-0000-4000-8000-000000000001';
const METRIC_B = '90909090-0000-4000-8000-000000000002';
const SCORECARD_VERSION = '80808080-0000-4000-8000-000000000001';

/** Every secret the rich fixture holds; none may appear in a shared answer. */
const SECRETS = {
  email: 'priya.fixture@example.invalid',
  phone: '+919800000001',
  phoneDigits: '9800000001',
  resume: 'RESUME-SECRET-TEXT',
  transcript: 'TRANSCRIPT-SECRET-TEXT',
  phoneQuote: 'EVIDENCE-PHONE-QUOTE-SECRET',
  r1Quote: 'EVIDENCE-R1-QUOTE-SECRET',
  instruction: 'INSTRUCTION-SECRET',
  rubric: 'RUBRIC-SECRET',
  provenance: 'PROVENANCE-SECRET',
  notes: 'DIMENSION-NOTES-SECRET',
  ashby: 'ASHBY-SECRET',
  runs: 'MODEL-RUN-SECRET',
};

const phoneMetric = (id: string, name: string, order: number, score: number, rationale: string) => ({
  configMetricId: id,
  score,
  evidenceStatus: 'scored',
  rationale,
  evidenceRefs: [`T3: ${SECRETS.phoneQuote}`],
  metric: {
    id, libraryMetricId: id, key: name.toLowerCase(), name,
    instruction: `${SECRETS.instruction} for ${name}`,
    rubric: { 1: SECRETS.rubric, 2: SECRETS.rubric, 3: SECRETS.rubric, 4: SECRETS.rubric },
    weightBps: 5000, displayOrder: order,
  },
});

function seedRich(): void {
  db.tables.shared_view_settings = [{ singleton: true, enabled: true, daily_candidate_cap: 200, updated_at: iso(0) }];
  db.tables.roles = [{ id: ROLE, title: 'Account Executive', jd: SECRETS.resume, owner_id: OWNER }];
  db.tables.candidates = [{
    id: CAND, name: 'Priya Fixture', email: SECRETS.email, phone_raw: SECRETS.phone, phone_e164: SECRETS.phone,
    role_id: ROLE, owner_id: OWNER, status: 'screened', decision_use_blocked_at: null,
    parsed: { summary: SECRETS.resume, phone: SECRETS.phone, email: SECRETS.email },
    ashby_candidate_id: SECRETS.ashby, resume_id: OWNER, created_at: iso(48 * HOUR),
  }];
  db.tables.call_sessions = [
    { id: PHONE_SESSION, candidate_id: CAND, interview_round_id: null, status: 'completed', owner_id: OWNER,
      recording_url: 'https://recordings.example/' + SECRETS.provenance, started_at: iso(40 * HOUR), ended_at: iso(39 * HOUR), created_at: iso(40 * HOUR) },
    { id: R1_SESSION, candidate_id: CAND, interview_round_id: ROUND, status: 'completed', owner_id: OWNER,
      started_at: iso(10 * HOUR), ended_at: iso(9 * HOUR), created_at: iso(10 * HOUR) },
    { id: DRY_SESSION, candidate_id: CAND, interview_round_id: DRY_ROUND, status: 'completed', owner_id: OWNER,
      started_at: iso(5 * HOUR), ended_at: iso(5 * HOUR), created_at: iso(5 * HOUR) },
  ];
  db.tables.transcript_turns = [
    { session_id: PHONE_SESSION, turn_index: 3, speaker: 'candidate', text: SECRETS.transcript, is_gate: false },
    { session_id: R1_SESSION, turn_index: 2, speaker: 'candidate', text: SECRETS.transcript, is_gate: false, turn_started_at_ms: 1 },
  ];
  db.tables.assessments = [
    {
      id: PHONE_ASSESSMENT, session_id: PHONE_SESSION, candidate_id: CAND, source: 'phone', created_at: iso(39 * HOUR),
      schema_version: 2, revision: 1, scorecard_version_id: SCORECARD_VERSION,
      recommendation: null, overall_score: 62, score_scale_max: 4, weighted_score_5: 2.5,
      scoring_status: 'complete', evidence_grade: 'decision', evidence_reason: 'complete_call', partial: false,
      metric_results: [
        phoneMetric(METRIC_B, 'Motivation', 2, 2, 'Some interest in the role.'),
        phoneMetric(METRIC_A, 'Communication', 1, 3, 'Clear and structured answers.'),
      ],
      raw: { recommendation: 'human_review', metricResults: [], runs: [SECRETS.runs], scorecardVersionId: SCORECARD_VERSION },
      provenance: { model: SECRETS.provenance }, summary: SECRETS.transcript,
      role_fit: { score: 7, notes: SECRETS.notes }, resume_conflicts: [{ note: SECRETS.resume }],
    },
    {
      id: R1_ASSESSMENT, session_id: R1_SESSION, candidate_id: CAND, source: 'r1', created_at: iso(9 * HOUR),
      schema_version: 2, revision: 1, recommendation: 'advance', overall_score: 72, score_scale_max: 4,
      scoring_status: 'complete',
      metric_results: [{
        configMetricId: 'needs_discovery', score: 3, evidenceStatus: 'scored', rationale: 'Asked about the learner\'s goals.',
        evidence: [{ turn_index: 2, quote: SECRETS.r1Quote }], evidenceRefs: [`T2: ${SECRETS.r1Quote}`],
        metric: { name: 'Needs discovery', weightBps: 3000, instruction: SECRETS.instruction, rubric: { 1: SECRETS.rubric } },
      }],
      raw: { recommendation: 'advance', runs: [SECRETS.runs], r1: { outcome: 'scored', valid: true, scored_recommendation: 'advance', gate: { failures: [] }, agreement: { runs_agree: true } } },
      provenance: { model: SECRETS.provenance },
    },
    {
      id: DRY_ASSESSMENT, session_id: DRY_SESSION, candidate_id: CAND, source: 'r1', created_at: iso(5 * HOUR),
      schema_version: 2, recommendation: 'reject', overall_score: 10, metric_results: [], raw: { r1: { outcome: 'scored' } },
    },
  ];
  db.tables.interview_rounds = [
    { id: ROUND, candidate_id: CAND, role_id: ROLE, status: 'completed', channel: 'browser', consent_locale: 'en-IN-2026-10-16.1',
      assessment_id: R1_ASSESSMENT, recommendation: 'advance', overall: 72, status_write: 'applied',
      pending_reject_until: null, created_at: iso(12 * HOUR), created_by: OWNER, expires_at: iso(-60 * HOUR),
      attempts_allowed: 2, attempts_counted: 1, link_token_digest: SECRETS.provenance },
    { id: DRY_ROUND, candidate_id: CAND, role_id: ROLE, status: 'completed', channel: 'browser', consent_locale: STAFF_LOCALE,
      assessment_id: DRY_ASSESSMENT, recommendation: 'reject', overall: 10, created_at: iso(6 * HOUR), created_by: OWNER },
  ];
  db.tables.interview_round_attempts = [
    { round_id: ROUND, session_id: R1_SESSION, attempt_number: 1, persona_id: 'p1', counted: true, outcome: 'completed', created_at: iso(10 * HOUR) },
    { round_id: DRY_ROUND, session_id: DRY_SESSION, attempt_number: 1, persona_id: 'p1', counted: true, outcome: 'completed', created_at: iso(5 * HOUR) },
  ];
  db.tables.interview_round_consents = [];
  db.tables.audit_events = [];
}

/** The 0157 RPCs as the double answers them: the access decision and the distinct-candidate count. */
let rpcCalls: Array<{ name: string; args: unknown }> = [];
let distinctCount: number | (() => { data: unknown; error: unknown }) = 0;
/** What the resolver RPC says about staff (`has_role`). */
let rpcHasRole = false;
function installRpc(): void {
  db.rpc = (name, args) => {
    rpcCalls.push({ name, args });
    if (name === 'shared_view_distinct_candidates') {
      return typeof distinctCount === 'function' ? distinctCount() : { data: distinctCount, error: null };
    }
    if (name === 'resolve_shared_viewer_access') return { data: { status: 'ok', has_role: rpcHasRole }, error: null };
    return { data: null, error: { message: `unexpected rpc ${name}` } };
  };
}

// ════════════════════════════════════════════════════════════════════
//  App
// ════════════════════════════════════════════════════════════════════

let audit: AuditEntry[] = [];
let auditFails = false;

function appWith(options: { resolveShared?: SharedAccessResolver; useDefaultResolver?: boolean } = {}) {
  const resolveShared: SharedAccessResolver | undefined = options.useDefaultResolver
    ? undefined
    : options.resolveShared ?? (async () => OK);
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser, resolveAccess },
    auditSinkOverride: async () => {},
    sharedViewDeps: {
      getUser,
      resolveShared,
      db: recordingDb,
      now: () => NOW,
      auditSink: async (entry) => {
        if (auditFails) throw new Error('audit sink down');
        audit.push(entry);
      },
    },
  });
}

const OK = { status: 'ok', hasRole: false } as const;
const OK_STAFF = { status: 'ok', hasRole: true } as const;
const DENIED = { status: 'denied' } as const;
const DISABLED = { status: 'disabled' } as const;

const asViewer = (path: string, app = appWith()) => request(app).get(path).set('Authorization', `Bearer ${VIEWER_TOKEN}`);

const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Every key path of a JSON value, arrays as `[]`. */
function keyPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      return [path, ...keyPaths(child, path)];
    });
  }
  return [];
}

const METRIC_KEYS = ['name', 'weight_bps', 'score', 'evidence_status', 'rationale'];
const EXPECTED_RICH_PATHS = [...new Set([
  'candidate', 'candidate.display_name', 'candidate.role_title', 'withheld',
  'phone', 'phone.scorecard',
  ...['scored_at', 'kind', 'recommendation', 'overall_score', 'score_scale_max', 'weighted_score', 'status',
    'held', 'held_reason', 'partial', 'metrics', 'dimensions'].map((k) => `phone.scorecard.${k}`),
  ...METRIC_KEYS.map((k) => `phone.scorecard.metrics[].${k}`),
  'r1', 'r1.rounds',
  ...['sent_at', 'status', 'channel', 'result', 'scorecard'].map((k) => `r1.rounds[].${k}`),
  ...['state', 'recommendation', 'overall', 'has_warnings'].map((k) => `r1.rounds[].result.${k}`),
  'r1.rounds[].scorecard.scored_at', 'r1.rounds[].scorecard.metrics',
  ...METRIC_KEYS.map((k) => `r1.rounds[].scorecard.metrics[].${k}`),
])].sort();

beforeAll(() => {
  process.env.RATE_LIMIT_IP = '100000';
  process.env.RATE_LIMIT_DEFAULT = '100000';
});

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  db.reset();
  selects.length = 0;
  globalClientCalls.length = 0;
  rpcCalls = [];
  rpcHasRole = false;
  distinctCount = 0;
  audit = [];
  auditFails = false;
  users.clear();
  users.set(VIEWER_TOKEN, { id: VIEWER_ID, email: VIEWER_EMAIL, confirmed: true });
  users.set(STAFF_TOKEN, { id: STAFF_ID, email: 'staff.person@dexity.com', confirmed: true });
  seedRich();
  installRpc();
});

// ════════════════════════════════════════════════════════════════════
//  The gate
// ════════════════════════════════════════════════════════════════════

describe('the shared viewer gate', () => {
  it('GET /api/shared/me answers exactly { principal: shared_viewer }, no-store, documented', async () => {
    const res = await asViewer('/api/shared/me');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ principal: 'shared_viewer' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(validateNamed(res.body, 'SharedViewerMeResponse', spec)).toEqual([]);
  });

  it('401 with no token and with an invalid token, the uniform body, no-store', async () => {
    const app = appWith();
    for (const auth of [undefined, 'Bearer not-a-real.token.value-xyz', 'Basic abc']) {
      const req = request(app).get('/api/shared/me');
      const res = auth ? await req.set('Authorization', auth) : await req;
      expect(res.status, String(auth)).toBe(401);
      expect(res.body).toEqual({ error: { type: 'authentication_error', message: 'Authentication required' } });
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('403 for an unconfirmed email, an outside domain or a non-company address, the resolver never asked', async () => {
    const resolver = vi.fn<SharedAccessResolver>(async () => OK);
    const app = appWith({ resolveShared: resolver });
    const cases: FakeUser[] = [
      { id: VIEWER_ID, email: VIEWER_EMAIL, confirmed: false },
      { id: VIEWER_ID, email: 'someone@gmail.com', confirmed: true },
      { id: VIEWER_ID, email: 'someone@dexity.com.evil.test', confirmed: true },
      { id: VIEWER_ID, email: 'someone@mail.dexity.com', confirmed: true },
      { id: VIEWER_ID, email: null, confirmed: true },
    ];
    for (const user of cases) {
      users.set(VIEWER_TOKEN, user);
      const res = await request(app).get('/api/shared/me').set('Authorization', `Bearer ${VIEWER_TOKEN}`);
      expect(res.status, JSON.stringify(user)).toBe(403);
      expect(res.body).toEqual({ error: { type: 'authorization_error', message: 'Insufficient permissions' } });
    }
    expect(resolver).not.toHaveBeenCalled();
  });

  it('403 when the verified token carries no canonical session_id, or a sub that is not the user (resolver never asked)', async () => {
    const resolver = vi.fn<SharedAccessResolver>(async () => OK);
    const app = appWith({ resolveShared: resolver });
    const tokens = [
      jwt({ sub: VIEWER_ID, aal: 'aal1' }),
      jwt({ sub: VIEWER_ID, session_id: 'not-a-uuid' }),
      jwt({ sub: VIEWER_ID, session_id: VIEWER_SESSION.toUpperCase() }),
      jwt({ sub: VIEWER_ID, session_id: 42 }),
      jwt({ sub: STAFF_ID, session_id: VIEWER_SESSION }),
    ];
    for (const token of tokens) {
      users.set(token, { id: VIEWER_ID, email: VIEWER_EMAIL, confirmed: true });
      const res = await request(app).get('/api/shared/me').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
    }
    expect(resolver).not.toHaveBeenCalled();
  });

  it('asks the database with the user id and the session id from the verified token', async () => {
    const res = await asViewer('/api/shared/me', appWith({ useDefaultResolver: true }));
    expect(res.status).toBe(200);
    expect(rpcCalls).toEqual([
      { name: 'resolve_shared_viewer_access', args: { p_user_id: VIEWER_ID, p_session_id: VIEWER_SESSION } },
    ]);
  });

  it('denied, switched off, an RPC error, a throw and a malformed answer all give the SAME 403', async () => {
    const bodies: string[] = [];
    const answers: Array<() => { data: unknown; error: unknown }> = [
      () => ({ data: { status: 'denied' }, error: null }),
      () => ({ data: { status: 'disabled' }, error: null }),
      () => ({ data: null, error: { message: 'boom' } }),
      () => { throw new Error('boom'); },
      () => ({ data: 'ok', error: null }),
      () => ({ data: { status: 'OK' }, error: null }),
      // ok without a boolean has_role is malformed: never guess whether the login is staff.
      () => ({ data: { status: 'ok' }, error: null }),
      () => ({ data: { status: 'ok', has_role: 'false' }, error: null }),
    ];
    for (const answer of answers) {
      db.rpc = (name) => (name === 'resolve_shared_viewer_access' ? answer() : { data: 0, error: null });
      const res = await asViewer('/api/shared/me', appWith({ useDefaultResolver: true }));
      expect(res.status).toBe(403);
      expect(res.headers['cache-control']).toBe('no-store');
      bodies.push(JSON.stringify(res.body));
    }
    for (const resolver of [async () => DENIED, async () => DISABLED, async () => { throw new Error('x'); }]) {
      const res = await asViewer('/api/shared/me', appWith({ resolveShared: resolver as SharedAccessResolver }));
      expect(res.status).toBe(403);
      bodies.push(JSON.stringify(res.body));
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it('a denial writes nothing (no audit row, no database write), on /me and on the candidate routes', async () => {
    const app = appWith({ resolveShared: async () => DENIED });
    for (const path of ['/api/shared/me', `/api/shared/candidates/${CAND}`, `/api/shared/interview-rounds/${ROUND}`]) {
      const res = await asViewer(path, app);
      expect(res.status, path).toBe(403);
    }
    const unverified = await request(app).get('/api/shared/me').set('Authorization', 'Bearer not-a-real.token.value-xyz');
    expect(unverified.status).toBe(401);
    expect(audit).toEqual([]);
    expect(db.queries).toEqual([]);
    expect(globalClientCalls).toEqual([]);
  });

  it('F3: a staff login (has_role) is never told it is a shared viewer: /me answers 503, the candidate routes still serve it', async () => {
    rpcHasRole = true;
    const app = appWith({ useDefaultResolver: true });
    const me = await asViewer('/api/shared/me', app);
    expect(me.status).toBe(503);
    expect(me.body).toEqual({ error: 'service_unavailable' });
    expect(me.headers['cache-control']).toBe('no-store');
    expect((await asViewer(`/api/shared/candidates/${CAND}`, app)).status).toBe(200);
    expect((await asViewer(`/api/shared/interview-rounds/${ROUND}`, app)).status).toBe(200);

    const injected = appWith({ resolveShared: async () => OK_STAFF });
    expect((await asViewer('/api/shared/me', injected)).status).toBe(503);
    expect((await asViewer(`/api/shared/candidates/${CAND}`, injected)).status).toBe(200);

    rpcHasRole = false;
    const viewer = await asViewer('/api/shared/me', app);
    expect(viewer.status).toBe(200);
    expect(viewer.body).toEqual({ principal: 'shared_viewer' });
  });

  it('the middleware sets req.sharedViewer and NEVER req.authUser', async () => {
    const middleware = createRequireSharedViewer({ getUser, resolveShared: async () => OK });
    const req = { headers: { authorization: `Bearer ${VIEWER_TOKEN}` }, method: 'GET', path: '/me', baseUrl: '/api/shared', ip: '127.0.0.1' } as unknown as Request;
    const next = vi.fn();
    await new Promise<void>((done) => {
      middleware(req, { status: () => { throw new Error('no response expected'); } } as unknown as Response, () => { next(); done(); });
    });
    expect(next).toHaveBeenCalledOnce();
    expect(req.sharedViewer).toEqual({ id: VIEWER_ID, hasRole: false });
    expect(req.authUser).toBeUndefined();
  });

  it('a staff token keeps working exactly as before on GET /api/me', async () => {
    const res = await request(appWith()).get('/api/me').set('Authorization', `Bearer ${STAFF_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: STAFF_ID, email: 'staff.person@dexity.com', role: 'admin', active: true });
  });

  it('a shared viewer\'s token is refused by GET /api/me (403), as an outside account is today', async () => {
    const res = await asViewer('/api/me');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: { type: 'authorization_error', message: 'Insufficient permissions' } });
  });

  it('HEAD and every other method on the shared paths fall through to staff authentication (403)', async () => {
    const app = appWith();
    for (const path of ['/api/shared/me', `/api/shared/candidates/${CAND}`, `/api/shared/interview-rounds/${ROUND}`]) {
      for (const method of ['head', 'post', 'put', 'patch', 'delete'] as const) {
        const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path)
          .set('Authorization', `Bearer ${VIEWER_TOKEN}`);
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    }
    expect(audit).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════
//  The answer
// ════════════════════════════════════════════════════════════════════

describe('GET /api/shared/candidates/:id', () => {
  it('answers the rich fixture with exactly the allowed keys, documented, no id, no secret', async () => {
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(validateNamed(res.body, 'SharedCandidateView', spec)).toEqual([]);
    expect([...new Set(keyPaths(res.body))].sort()).toEqual(EXPECTED_RICH_PATHS);

    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(UUID_ANYWHERE);
    for (const [name, secret] of Object.entries(SECRETS)) {
      expect(text.includes(secret), `the answer carries the fixture's ${name}`).toBe(false);
    }
    expect(keyPaths(res.body).filter((path) => /(^|\.)\w*id$/.test(path))).toEqual([]);
  });

  it('projects the values: name and role title, the phone v2 scorecard in display order, the R1 shown verdict', async () => {
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.body).toEqual({
      candidate: { display_name: 'Priya Fixture', role_title: 'Account Executive' },
      withheld: false,
      phone: {
        scorecard: {
          scored_at: iso(39 * HOUR),
          kind: 'v2',
          recommendation: 'human_review',
          overall_score: 62,
          score_scale_max: 4,
          weighted_score: 2.5,
          status: 'complete',
          held: false,
          held_reason: null,
          partial: false,
          metrics: [
            { name: 'Communication', weight_bps: 5000, score: 3, evidence_status: 'scored', rationale: 'Clear and structured answers.' },
            { name: 'Motivation', weight_bps: 5000, score: 2, evidence_status: 'scored', rationale: 'Some interest in the role.' },
          ],
          dimensions: null,
        },
      },
      r1: {
        rounds: [{
          sent_at: iso(12 * HOUR),
          status: 'completed',
          channel: 'browser',
          result: { state: 'verdict', recommendation: 'advance', overall: 72, has_warnings: false },
          scorecard: {
            scored_at: iso(9 * HOUR),
            metrics: [{ name: 'Needs discovery', weight_bps: 3000, score: 3, evidence_status: 'scored', rationale: 'Asked about the learner\'s goals.' }],
          },
        }],
      },
    });
  });

  it('reads named columns only (never *), writes nothing, and never touches the global client', async () => {
    await asViewer(`/api/shared/candidates/${CAND}`);
    expect(selects.length).toBeGreaterThan(5);
    expect(selects.filter((s) => s.columns.trim() === '*' || s.columns.trim() === '')).toEqual([]);
    expect(db.queries.filter((q) => q.op !== 'select')).toEqual([]);
    expect(globalClientCalls).toEqual([]);
    // The candidate read names exactly the four columns the answer needs.
    expect(selects.find((s) => s.table === 'candidates')?.columns).toBe('id,name,role_id,decision_use_blocked_at');
  });

  it('F1: reads no transcript, log, recording, Meet video or R1 session, and never an assessment\'s whole raw', async () => {
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.body.r1.rounds[0].result).toMatchObject({ state: 'verdict', recommendation: 'advance' });
    const tables = new Set(db.queries.map((q) => q.table));
    for (const table of ['transcript_turns', 'r1_admin_log', 'interview_round_recordings', 'interview_round_meet_videos']) {
      expect(tables.has(table), table).toBe(false);
    }
    // call_sessions is read once, by candidate (the phone/R1 split), never by round.
    const sessionReads = db.queries.filter((q) => q.table === 'call_sessions');
    expect(sessionReads.map((q) => q.eqs)).toEqual([[['candidate_id', CAND]]]);
    // Exactly the reads the shared view needs, and per round only its attempts, its consents and its one assessment.
    expect([...tables].sort()).toEqual([
      'assessments', 'call_sessions', 'candidates', 'interview_round_attempts', 'interview_round_consents',
      'interview_rounds', 'roles', 'shared_view_settings',
    ]);
    const assessmentSelects = selects.filter((s) => s.table === 'assessments').map((s) => s.columns);
    expect(assessmentSelects).toHaveLength(2);
    for (const columns of assessmentSelects) {
      expect(columns.split(','), columns).not.toContain('raw');
      expect(columns).toContain('raw_r1:raw->r1');
      expect(columns).toContain('raw_recommendation:raw->>recommendation');
    }
    expect(selects.find((s) => s.table === 'interview_round_attempts')?.columns).toBe('session_id,created_at');
  });

  it('F1: rows shaped as the narrow read returns them (raw parts by JSON path, no raw) give the same answer', async () => {
    const full = await asViewer(`/api/shared/candidates/${CAND}`);
    for (const row of db.tables.assessments) {
      const raw = (row.raw ?? {}) as Row;
      row.raw_r1 = raw.r1 ?? null;
      row.raw_recommendation = typeof raw.recommendation === 'string' ? raw.recommendation : null;
      delete row.raw;
    }
    const narrow = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(narrow.status).toBe(200);
    expect(narrow.body).toEqual(full.body);
    // The phone row's raw.metricResults fallback is not read, but its metric_results column is.
    expect(narrow.body.phone.scorecard.recommendation).toBe('human_review');
    expect(narrow.body.r1.rounds[0].result).toEqual({ state: 'verdict', recommendation: 'advance', overall: 72, has_warnings: false });
  });

  it('M5: an R1 result is never the phone scorecard, by source, by session or by stamp', async () => {
    const r1BySource = { id: 'x1', session_id: null, source: 'r1', raw: null, schema_version: 2 };
    const r1BySession = { id: 'x2', session_id: R1_SESSION, source: 'browser', raw: null, schema_version: 2 };
    const r1ByStamp = { id: 'x3', session_id: null, source: 'browser', raw: { r1: { outcome: 'scored' } }, schema_version: 2 };
    const phone = { id: 'x4', session_id: PHONE_SESSION, source: 'phone', raw: {}, schema_version: 2 };
    const sessions = db.tables.call_sessions;
    expect(selectPhoneAssessment(sessions, [r1BySource, r1BySession, r1ByStamp, phone])).toBe(phone);
    expect(selectPhoneAssessment(sessions, [r1BySource, r1BySession, r1ByStamp])).toBeNull();
    // The session match ignores case: Postgres stores one spelling, a caller may send another.
    expect(selectPhoneAssessment(sessions, [{ ...r1BySession, session_id: R1_SESSION.toUpperCase() }])).toBeNull();

    // Through the route: only R1 rows (the newest first) and no phone row → no phone scorecard.
    db.tables.assessments = db.tables.assessments.filter((a) => a.id !== PHONE_ASSESSMENT);
    db.tables.assessments.push({ ...r1BySource, id: 'f0f0f0f0-0000-4000-8000-0000000000aa', candidate_id: CAND, created_at: iso(1 * HOUR) });
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.body.phone).toEqual({ scorecard: null });
    expect(res.body.r1.rounds).toHaveLength(1);
  });

  it('a legacy v1 row shows its dimension scores only, no metrics, no notes', async () => {
    const v1: Row = {
      id: PHONE_ASSESSMENT, session_id: PHONE_SESSION, candidate_id: CAND, created_at: iso(39 * HOUR),
      recommendation: 'hold', overall_score: 55,
      english: { band: 'B2', grammar: 8, notes: SECRETS.notes },
      tone: { clarity: 8, confidence: 7, professionalism: 9, notes: SECRETS.notes },
      communication: { score: 7, notes: SECRETS.notes },
      motivation: { score: 6, notes: SECRETS.notes },
      role_fit: { score: 5, matched_skills: ['x'], notes: SECRETS.notes },
      raw: { summary: SECRETS.transcript },
    };
    expect(projectPhoneScorecard(v1)).toEqual({
      scored_at: iso(39 * HOUR), kind: 'v1', recommendation: 'hold', overall_score: 55, score_scale_max: null,
      weighted_score: null, status: null, held: false, held_reason: null, partial: false, metrics: [],
      dimensions: { english: null, tone: null, communication: 7, motivation: 6, role_fit: 5 },
    });
    db.tables.assessments = [v1];
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.body.phone.scorecard.kind).toBe('v1');
    expect(JSON.stringify(res.body)).not.toContain(SECRETS.notes);
    expect(validateNamed(res.body, 'SharedCandidateView', spec)).toEqual([]);
  });

  it('human_review survives (v2 stores it NULL in the column); a held row says held with its closed reason', async () => {
    const row = db.tables.assessments.find((a) => a.id === PHONE_ASSESSMENT)!;
    Object.assign(row, { evidence_grade: 'insufficient', evidence_reason: 'partial_thin', partial: true, scoring_status: 'incomplete_evidence' });
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.body.phone.scorecard).toMatchObject({
      recommendation: 'human_review', held: true, held_reason: 'partial_thin', partial: true, status: 'incomplete_evidence',
    });
    // A reason outside the closed vocabulary never leaves.
    row.evidence_reason = 'free text from somewhere';
    const odd = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(odd.body.phone.scorecard.held_reason).toBeNull();
  });

  it('withheld (appeal): every score, verdict, rationale and metric list is null, phone and R1, and no scorecard is read', async () => {
    db.tables.candidates[0]!.decision_use_blocked_at = iso(1 * HOUR);
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      candidate: { display_name: 'Priya Fixture', role_title: 'Account Executive' },
      withheld: true,
      phone: { scorecard: null },
      r1: { rounds: [{ sent_at: iso(12 * HOUR), status: 'completed', channel: 'browser', result: null, scorecard: null }] },
    });
    expect(db.queries.filter((q) => q.table === 'assessments')).toEqual([]);
    expect(validateNamed(res.body, 'SharedCandidateView', spec)).toEqual([]);
  });

  it('after a consent withdrawal the R1 rationales are null (the review read model\'s rule)', async () => {
    db.tables.interview_round_consents = [
      { round_id: ROUND, withdrawn_at: iso(8 * HOUR), proof: { decision: 'withdrawn' } },
    ];
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    const metrics = res.body.r1.rounds[0].scorecard.metrics;
    expect(metrics).toHaveLength(1);
    expect(metrics[0].rationale).toBeNull();
    expect(res.body.r1.rounds[0].result).toMatchObject({ state: 'verdict', recommendation: 'advance' });
  });

  it('a staff dry run is never listed, and a round with no result yet shows its status only', async () => {
    db.tables.interview_rounds.push({
      id: 'e0e0e0e0-0000-4000-8000-000000000009', candidate_id: CAND, status: 'invited', channel: 'meet',
      consent_locale: null, assessment_id: null, created_at: iso(1 * HOUR), created_by: OWNER,
    });
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.body.r1.rounds).toEqual([
      { sent_at: iso(1 * HOUR), status: 'invited', channel: 'meet', result: null, scorecard: null },
      expect.objectContaining({ sent_at: iso(12 * HOUR), status: 'completed' }),
    ]);
    expect(JSON.stringify(res.body)).not.toContain('"reject"');
  });

  it('no phone scorecard and no R1 round yet', async () => {
    db.tables.assessments = [];
    db.tables.interview_rounds = [];
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.body.phone).toEqual({ scorecard: null });
    expect(res.body.r1).toEqual({ rounds: [] });
  });

  it('404 with ONE body for a malformed id and an unknown id; nothing audited', async () => {
    const malformed = await asViewer('/api/shared/candidates/not-a-uuid');
    const unknown = await asViewer('/api/shared/candidates/c0c0c0c0-0000-4000-8000-0000000000ff');
    expect(malformed.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(malformed.body).toEqual({ error: 'not_found' });
    expect(unknown.body).toEqual(malformed.body);
    expect(malformed.headers['cache-control']).toBe('no-store');
    expect(audit).toEqual([]);
  });

  it('503 with no scorecard data when a required read fails; the role title alone may degrade to null', async () => {
    for (const table of ['candidates', 'call_sessions', 'assessments', 'interview_rounds', 'interview_round_attempts', 'interview_round_consents']) {
      db.failWhen = (q) => q.table === table;
      audit = [];
      const res = await asViewer(`/api/shared/candidates/${CAND}`);
      expect(res.status, table).toBe(503);
      expect(res.body, table).toEqual({ error: 'service_unavailable' });
      expect(audit, table).toEqual([]);
    }
    db.failWhen = (q) => q.table === 'roles';
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
    expect(res.body.candidate).toEqual({ display_name: 'Priya Fixture', role_title: null });
  });

  it('a throwing database answers 503, never a partial body', async () => {
    db.throwWhen = (q) => q.table === 'interview_rounds';
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });
});

describe('GET /api/shared/interview-rounds/:roundId (D2)', () => {
  it('answers exactly the candidate view for the round\'s candidate, and audits the CANDIDATE', async () => {
    const byCandidate = await asViewer(`/api/shared/candidates/${CAND}`);
    audit = [];
    const byRound = await asViewer(`/api/shared/interview-rounds/${ROUND}`);
    expect(byRound.status).toBe(200);
    expect(byRound.headers['cache-control']).toBe('no-store');
    expect(byRound.body).toEqual(byCandidate.body);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toEqual({ resource: 'shared_scorecard', candidate_id: CAND, via: 'interview_round' });
    expect(auditTarget(audit[0]!)).toEqual({ type: 'shared_scorecard', id: CAND });
  });

  it('404, one body, for a malformed id, an unknown round and a staff dry run', async () => {
    const bodies = [];
    for (const id of ['nope', 'e0e0e0e0-0000-4000-8000-0000000000ff', DRY_ROUND]) {
      const res = await asViewer(`/api/shared/interview-rounds/${id}`);
      expect(res.status, id).toBe(404);
      bodies.push(res.body);
    }
    expect(bodies).toEqual([{ error: 'not_found' }, { error: 'not_found' }, { error: 'not_found' }]);
    expect(audit).toEqual([]);
  });

  it('503 when the round read fails', async () => {
    db.failWhen = (q) => q.table === 'interview_rounds';
    const res = await asViewer(`/api/shared/interview-rounds/${ROUND}`);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });
});

// ════════════════════════════════════════════════════════════════════
//  Audit and limits
// ════════════════════════════════════════════════════════════════════

describe('audit (M9) and fail-closed (M10)', () => {
  it('one row per success: resource.read as shared_viewer, exactly one *_id key (the candidate), no personal data', async () => {
    await asViewer(`/api/shared/candidates/${CAND}`);
    expect(audit).toHaveLength(1);
    const entry = audit[0]!;
    expect(entry).toMatchObject({
      event: 'resource.read', userId: VIEWER_ID, userRole: 'shared_viewer', method: 'GET', statusCode: 200,
      path: `/api/shared/candidates/${CAND}`,
    });
    expect(entry.metadata).toEqual({ resource: 'shared_scorecard', candidate_id: CAND, via: 'candidate' });
    expect(Object.keys(entry.metadata!).filter((key) => key.endsWith('_id'))).toEqual(['candidate_id']);
    expect(auditTarget(entry)).toEqual({ type: 'shared_scorecard', id: CAND });
    const text = JSON.stringify(entry);
    for (const value of ['Priya', SECRETS.email, VIEWER_EMAIL, 'Account Executive', 'Communication']) {
      expect(text.includes(value), value).toBe(false);
    }
  });

  it('a failing audit sink answers 503 with no scorecard data', async () => {
    auditFails = true;
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(JSON.stringify(res.body)).not.toContain('Priya');
  });
});

describe('limits (D9)', () => {
  it('the 31st request in a minute from one viewer is 429 with the limiter body', async () => {
    const app = appWith();
    for (let i = 0; i < 30; i += 1) {
      const ok = await asViewer('/api/shared/me', app);
      expect(ok.status, `request ${i + 1}`).toBe(200);
    }
    const over = await asViewer('/api/shared/me', app);
    expect(over.status).toBe(429);
    expect(over.body.error.type).toBe('rate_limit_exceeded');
    expect(over.headers['retry-after']).toBeDefined();
    expect(over.headers['cache-control']).toBe('no-store');
  });

  it('over the daily cap of distinct candidates: 429 shared_view_daily_limit, before any scorecard read, not audited', async () => {
    db.tables.shared_view_settings[0]!.daily_candidate_cap = 2;
    distinctCount = 2;
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'shared_view_daily_limit' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(db.queries.map((q) => q.table).filter((t) => ['assessments', 'call_sessions', 'interview_rounds', 'transcript_turns'].includes(t))).toEqual([]);
    expect(audit).toEqual([]);
    const count = rpcCalls.find((c) => c.name === 'shared_view_distinct_candidates');
    expect(count?.args).toEqual({ p_user_id: VIEWER_ID, p_since: new Date(NOW - 24 * HOUR).toISOString() });
  });

  it('at the cap, re-opening a candidate already counted in the window is allowed', async () => {
    db.tables.shared_view_settings[0]!.daily_candidate_cap = 2;
    distinctCount = 2;
    db.tables.audit_events = [
      { actor_id: VIEWER_ID, action: 'resource_read', target_type: 'shared_scorecard', target_id: CAND, created_at: iso(2 * HOUR) },
    ];
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(200);
  });

  it('at the cap, a view older than 24 hours or by someone else does not count as already seen', async () => {
    db.tables.shared_view_settings[0]!.daily_candidate_cap = 2;
    distinctCount = 2;
    db.tables.audit_events = [
      { actor_id: VIEWER_ID, action: 'resource_read', target_type: 'shared_scorecard', target_id: CAND, created_at: iso(25 * HOUR) },
      { actor_id: STAFF_ID, action: 'resource_read', target_type: 'shared_scorecard', target_id: CAND, created_at: iso(1 * HOUR) },
      { actor_id: VIEWER_ID, action: 'resource_read', target_type: 'r1_review', target_id: CAND, created_at: iso(1 * HOUR) },
    ];
    const res = await asViewer(`/api/shared/candidates/${CAND}`);
    expect(res.status).toBe(429);
  });

  it('a failed cap read (settings, count or seen check) is 503, never an open door', async () => {
    db.failWhen = (q) => q.table === 'shared_view_settings';
    expect((await asViewer(`/api/shared/candidates/${CAND}`)).status).toBe(503);
    db.failWhen = null;
    db.tables.shared_view_settings = [];
    expect((await asViewer(`/api/shared/candidates/${CAND}`)).status).toBe(503);
    seedRich();
    distinctCount = () => ({ data: null, error: { message: 'boom' } });
    expect((await asViewer(`/api/shared/candidates/${CAND}`)).status).toBe(503);
    distinctCount = () => ({ data: 'many', error: null });
    expect((await asViewer(`/api/shared/candidates/${CAND}`)).status).toBe(503);
    db.tables.shared_view_settings[0]!.daily_candidate_cap = 1;
    distinctCount = 1;
    db.failWhen = (q) => q.table === 'audit_events';
    expect((await asViewer(`/api/shared/candidates/${CAND}`)).status).toBe(503);
    expect(audit).toEqual([]);
  });
});
