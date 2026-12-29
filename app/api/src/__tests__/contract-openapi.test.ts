/**
 * TST-02 — OpenAPI ⇄ live-handler contract test (Phase 6 lane L2).
 *
 * This test does NOT merely parse the spec text. It:
 *   1. Loads app/api/openapi/openapi.yaml with a small dependency-free YAML
 *      subset parser (no new deps, offline — the package may not add any).
 *   2. Drives the REAL Express app (createApp) — with only Supabase/LiveKit/
 *      Claude side effects mocked — through every documented 2xx route and
 *      validates the live response body against the documented schema
 *      (required keys, types, enums, uuid/date-time formats, nested objects,
 *      arrays, and additionalProperties:false exactness for handler-built
 *      envelopes).
 *   3. Asserts the reverse direction too: every route the app actually
 *      registers is documented, and every documented route is registered
 *      (Express router-stack introspection vs the spec's paths).
 *   4. Asserts the auth boundary from the spec's security model: every
 *      non-public route rejects unauthenticated requests with the
 *      middleware 401 contract, and public routes are reachable without
 *      bearer auth.
 *   5. Runs the required negative control in-process: mutating a documented
 *      response field (spec) makes the live-handler validation go red; the
 *      mutation is restored and never left in the file.
 *
 * Auth/RBAC/RLS assertions are only ever strengthened (never weakened): the
 * existing auth-rbac-rate-audit, validation, recordings and invites suites
 * remain untouched and green.
 *
 * No network, no real provider calls, no secrets, no real candidate data —
 * all fixtures are synthetic and the LiveKit SDK is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import express from 'express';
import { createApp } from '../app.js';
import { createPhoneApiRouter } from '../routes/phone.js';
import { createPhoneWorkerRouter } from '../routes/phone-worker.js';
import { getAuditSink, setAuditSink } from '../lib/audit.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { injectAssessmentRunner } from '../services/assessment.js';
import { ASHBY_PROFILE_OUTCOMES } from '../integrations/ashby/candidate-workflow.js';
import { starterDraft } from '../lib/r1/structured/script.js';
import type { Assessment, TranscriptTurn } from '../lib/types.js';
import {
  parseYamlDocument,
  validateNamed,
  validateResponseBody,
  validateSchema,
  type YMap,
  type YValue,
} from './support/openapi-schema.js';

// ════════════════════════════════════════════════════════════════════
//  Environment (before any app construction)
// ════════════════════════════════════════════════════════════════════

process.env.RATE_LIMIT_DEFAULT = '100000';
process.env.RATE_LIMIT_IP = '100000';
process.env.WORKER_CONTEXT_SECRET = 'contract-test-worker-secret-0123456789abcdef';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SPEC_PATH = resolve(__dirname, '../../openapi/openapi.yaml');

// ════════════════════════════════════════════════════════════════════
//  Spec loading + route inventory helpers
// ════════════════════════════════════════════════════════════════════

const specText = readFileSync(SPEC_PATH, 'utf8');
const spec = parseYamlDocument(specText);

// ════════════════════════════════════════════════════════════════════
//  $ref-sibling sweep
//
//  The document declares OpenAPI 3.0.3 (line 1). In 3.0.x a `$ref` REPLACES
//  the object that contains it, so every sibling key of a `$ref` is ignored
//  by every conforming parser, generator and validator. Writing
//
//      last_due:
//        nullable: true
//        $ref: '#/components/schemas/PhoneRuntimeDueSummary'
//
//  therefore documents a REQUIRED, NON-NULLABLE object — while the handler
//  returns null. The 3.0 idiom that actually works is to demote the $ref into
//  a single-member `allOf` so the qualifier has an object of its own to sit on:
//
//      last_due:
//        nullable: true
//        allOf:
//          - $ref: '#/components/schemas/PhoneRuntimeDueSummary'
//
//  This is a general rule over the WHOLE document, not a guard for one schema:
//  `description`, `example`, `default` and `readOnly` are lost in exactly the
//  same silent way. The walker below is what the rule is enforced with, and it
//  is proved to work on fixtures (see the CONTROL tests) before it is trusted
//  against the real spec.
// ════════════════════════════════════════════════════════════════════

interface RefSiblingSweep {
  /** Every object carrying a `$ref` together with at least one other key. */
  violations: Array<{ path: string; siblings: string[] }>;
  /** How many `$ref`-bearing objects the walk actually visited (non-vacuity). */
  refCount: number;
}

function sweepRefSiblings(root: unknown): RefSiblingSweep {
  const violations: RefSiblingSweep['violations'] = [];
  let refCount = 0;
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, i) => walk(entry, `${path}[${i}]`));
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.includes('$ref')) {
      refCount += 1;
      if (keys.length !== 1) {
        violations.push({ path, siblings: keys.filter((k) => k !== '$ref').sort() });
      }
    }
    for (const key of keys) walk(obj[key], `${path}.${key}`);
  };
  walk(root, '$');
  return { violations, refCount };
}

/** { "GET /api/roles": true, ... } — every documented operation. */
function documentedOperations(): Map<string, string> {
  const ops = new Map<string, string>(); // key -> schemaRef of primary 2xx
  const paths = spec.paths as YMap;
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    const item = pathItem as YMap;
    for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
      const op = item[method] as YMap | undefined;
      if (!op || typeof op !== 'object') continue;
      const responses = op.responses as YMap;
      const statuses = Object.keys(responses).filter((k) => k === '200' || k === '201' || k === '204');
      let schemaRef = '';
      if (statuses.length > 0) {
        const status = statuses[0];
        const content = (responses[status] as YMap)?.content as YMap | undefined;
        schemaRef = (content?.['application/json'] as YMap)?.schema as unknown as string ?? '';
      }
      ops.set(`${method.toUpperCase()} ${pathKey}`, schemaRef);
    }
  }
  return ops;
}

/** Introspect the real Express app's router stack.
 *
 * Express 4 router layers do not carry a `path` property, so the mount
 * path is recovered from the layer regexp source (e.g. ^\/api\/dsar\/?(?=\/|$)
 * => /api/dsar). Route paths with :params are normalized to {params} so
 * they can be compared 1:1 with the OpenAPI paths keys. */
function collectExpressRoutes(app: ReturnType<typeof createApp>): Set<string> {
  const routes = new Set<string>();
  function normalizePath(p: string): string {
    const braced = p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    return braced.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  }
  function mountPathFromRegexp(source: string): string {
    let s = source.startsWith('^') ? source.slice(1) : source;
    // Express appends the optional-trailing-slash lookahead \/?(?=\/|$) to
    // mounted-router paths; strip it as a literal suffix.
    const marker = String.raw`\/?(?=\/|$)`;
    if (s.endsWith(marker)) s = s.slice(0, -marker.length);
    s = s.replace(/\$\s*$/, '');
    return s.replace(/\\\//g, '/');
  }
  function walk(stack: unknown[], base: string): void {
    for (const layer of stack as Array<Record<string, any>>) {
      if (!layer) continue;
      if (layer.route) {
        const methods = Object.keys(layer.route.methods).filter((m) => m !== '_all');
        for (const m of methods) {
          const p = normalizePath(base + layer.route.path);
          routes.add(`${m.toUpperCase()} ${p}`);
        }
      } else if (layer.name === 'router' && layer.handle && Array.isArray(layer.handle.stack)) {
        const mount = mountPathFromRegexp(layer.regexp?.source ?? '');
        walk(layer.handle.stack, base + mount);
      }
    }
  }
  walk((app as any)._router?.stack ?? [], '');
  return routes;
}

// ════════════════════════════════════════════════════════════════════
//  Test doubles
// ════════════════════════════════════════════════════════════════════

const mockFrom = vi.fn();
const mockStorageFrom = vi.fn();
const mockRpc = vi.fn();

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
    storage: {
      from: (...args: unknown[]) => mockStorageFrom(...args),
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

vi.mock('../lib/claude.js', () => ({
  runClaudeJSON: vi.fn().mockResolvedValue({ message: 'Hello from mocked brain', done: false }),
  runClaudeJSONWithProvenance: vi.fn().mockResolvedValue({
    data: { message: 'Hello from mocked brain', done: false },
    requestedModel: 'haiku',
  }),
}));

vi.mock('../lib/resume-parser.js', () => ({
  parseResume: vi.fn().mockResolvedValue({
    text: 'Alice Example, +91 98765 43210 — Senior Software Engineer with 8 years of TypeScript and Go experience.',
    totalLength: 103,
    truncated: false,
  }),
  ParserError: class ParserError extends Error {},
  ParserTimeoutError: class ParserTimeoutError extends Error {},
  ParserOutputExceededError: class ParserOutputExceededError extends Error {},
}));

vi.mock('livekit-server-sdk', () => {
  class FakeRoomServiceClient {
    createRoom = vi.fn().mockResolvedValue({ name: 'screening-room' });
    updateRoomMetadata = vi.fn().mockResolvedValue({});
    deleteRoom = vi.fn().mockResolvedValue({});
  }
  class FakeAccessToken {
    addGrant = vi.fn();
    toJwt = vi.fn().mockResolvedValue('fake-livekit-jwt-token');
  }
  return {
    RoomServiceClient: FakeRoomServiceClient,
    AccessToken: FakeAccessToken,
  };
});

/** Chainable, awaitable Supabase query-builder mock. */
function chain(value: unknown) {
  const c: Record<string, unknown> = {};
  const methods = [
    'select', 'insert', 'update', 'upsert', 'delete',
    'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'not',
    'order', 'or', 'limit', 'range', 'single', 'maybeSingle', 'execute',
  ];
  for (const m of methods) c[m] = (..._args: unknown[]) => chain(value);
  c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(value).then(resolve);
  c.catch = (reject: (e: unknown) => unknown) => Promise.resolve(value).catch(reject);
  return c;
}

/** Configure per-table resolved values (function form receives 0-based call index). */
function configureTables(config: Record<string, unknown | ((callIndex: number) => unknown)>): void {
  const counters: Record<string, number> = {};
  mockFrom.mockImplementation((table: string) => {
    const entry = config[table];
    if (entry === undefined) return chain({ data: null, error: null });
    const n = counters[table] ?? 0;
    counters[table] = n + 1;
    const value = typeof entry === 'function' ? (entry as (c: number) => unknown)(n) : entry;
    return chain(value);
  });
}

/** Record every `select` on `table`, over what configureTables set: `chain` ignores its arguments. */
function recordSelects(table: string): string[] {
  const selects: string[] = [];
  const configured = mockFrom.getMockImplementation() as (name: string) => Record<string, unknown>;
  mockFrom.mockImplementation((name: string) => {
    const builder = configured(name);
    if (name !== table) return builder;
    const select = builder.select as (columns: string) => unknown;
    return {
      ...builder,
      select: (columns: string) => {
        selects.push(columns);
        return select(columns);
      },
    };
  });
  return selects;
}

function configureStorage(options: { upload?: unknown; createSignedUrl?: unknown; download?: unknown } = {}): void {
  mockStorageFrom.mockReturnValue({
    upload: vi.fn().mockResolvedValue(options.upload ?? { data: { path: '2026/01/fake.txt' }, error: null }),
    createSignedUrl: vi.fn().mockResolvedValue(
      options.createSignedUrl ?? { data: { signedUrl: 'https://storage.example/signed' }, error: null },
    ),
    remove: vi.fn().mockResolvedValue({ data: null, error: null }),
    download: vi.fn().mockResolvedValue(
      options.download ?? { data: null, error: { message: 'no object' } },
    ),
  });
}

function ok(value: unknown) {
  return { data: value, error: null };
}

/** What PostgREST answers when a named column is not on the table (a database without 0136). */
const TURNS_READ_FAILED = {
  data: null,
  error: { code: '42703', message: 'column transcript_turns.turn_ended_at_ms does not exist' },
};

// ════════════════════════════════════════════════════════════════════
//  Fixtures (synthetic; no real data)
// ════════════════════════════════════════════════════════════════════

const UUID_1 = '00000000-0000-4000-8000-000000000001';
const UUID_2 = '00000000-0000-4000-8000-000000000002';
const UUID_3 = '00000000-0000-4000-8000-000000000003';
const UUID_4 = '00000000-0000-4000-8000-000000000004';
const ROOM_NAME = `screening-${UUID_1}`;
const T_2026 = '2026-01-01T00:00:00.000Z';
const GRANT_TOKEN = 'a'.repeat(64);

const mockRole = {
  id: UUID_1,
  title: 'Software Engineer',
  jd: 'Build things',
  required_skills: ['TypeScript'],
  screening_template: [{ id: 'q1', question: 'Tell me about a hard problem', weight: 1, follow_up_hint: 'dig deeper', mandatory: false }],
  is_active: true,
  owner_id: null,
  created_at: T_2026,
  updated_at: T_2026,
};

const mockCandidateRow = {
  id: UUID_2,
  role_id: UUID_1,
  resume_id: UUID_3,
  name: 'Alice Example',
  email: 'alice@example.com',
  phone_raw: '+919876543210',
  phone_e164: '+919876543210',
  phone_valid: true,
  skills: ['TypeScript', 'Go'],
  experience_years: 8,
  parsed: { summary: 'Senior engineer', current_role: 'Staff Engineer' },
  status: 'new',
  consent_source: 'job_application',
  consent_at: T_2026,
  owner_id: null,
  ats_external_id: null,
  ats_source: null,
  created_at: T_2026,
  updated_at: T_2026,
};

const mockCandidateListItem = {
  id: UUID_2,
  name: 'Alice Example',
  email: 'alice@example.com',
  phone_e164: '+919876543210',
  phone_valid: true,
  skills: ['TypeScript'],
  experience_years: 8,
  status: 'new',
  role_id: UUID_1,
  created_at: T_2026,
};

const mockSessionRow = {
  id: UUID_1,
  candidate_id: UUID_2,
  role_id: UUID_1,
  mode: 'simulation',
  provider: 'simulation',
  external_call_id: null,
  status: 'in_progress',
  recording_url: null,
  recording_object_key: null,
  current_question_index: 0,
  owner_id: null,
  provenance: { schema_version: 1, provider: 'test', requestedModel: 'haiku', workload: 'screening', prompt_template_version: 'v1', timestamp: T_2026 },
  waiting_at: null,
  terminal_reason: null,
  started_at: T_2026,
  ended_at: null,
  duration_sec: null,
  created_at: T_2026,
  updated_at: T_2026,
};

const mockTranscriptTurns: TranscriptTurn[] = [
  { speaker: 'bot', text: 'Hello, thanks for joining.', start_offset_sec: 0.0 },
  { speaker: 'candidate', text: 'Hi, happy to be here.', start_offset_sec: 2.5 },
  { speaker: 'bot', text: 'Tell me about your experience.', start_offset_sec: null },
];

const mockAssessmentRecord = {
  id: UUID_3,
  session_id: UUID_1,
  candidate_id: UUID_2,
  english: null,
  tone: { clarity: 8, confidence: 7, professionalism: 9, sentiment: 'positive', notes: 'warm' },
  communication: { score: 8, clarity: 8, structure: 7, listening: 8, rapport: 8, notes: 'clear' },
  motivation: { score: 8, notes: 'interested' },
  role_fit: { score: 8, matched_skills: ['TS'], gaps: [], red_flags: [], notes: 'good' },
  resume_conflicts: [],
  overall_score: 82,
  recommendation: 'advance',
  summary: 'Strong communicator with the required skills.',
  raw: null,
  provenance: { schema_version: 1, provider: 'test', requestedModel: 'sonnet', workload: 'scoring', prompt_template_version: 'v1', timestamp: T_2026 },
  created_at: T_2026,
  updated_at: T_2026,
};

const mockAssessmentCamel: Assessment & { id: string } = {
  id: UUID_3,
  english: {
    band: 'B2',
    grammar: 8,
    vocabulary: 7,
    fluency: 8,
    coherence: 8,
    notes: 'Confident and mostly fluent.',
  },
  tone: { clarity: 8, confidence: 7, professionalism: 9, sentiment: 'positive', notes: 'warm' },
  communication: {
    score: 8,
    clarity: 8,
    structure: 7,
    listening: 8,
    rapport: 8,
    english_proficiency: {
      band: 'B2', grammar: 8, vocabulary: 7, fluency: 8, coherence: 8, notes: 'Confident.',
    },
    filler_usage: { level: 'low', examples: [], impact_score: 8, notes: 'minimal fillers' },
    native_language_usage: { level: 'low', examples: [], impact_score: 8, notes: 'rare' },
    notes: 'clear',
  },
  motivation: { score: 8, notes: 'interested' },
  role_fit: { score: 8, matched_skills: ['TS'], gaps: [], red_flags: [], notes: 'good' },
  overall_score: 82,
  recommendation: 'advance',
  summary: 'Strong communicator with the required skills.',
  resume_conflicts: [
    { topic: 'Years of experience', resume_says: '8 years', candidate_said: '8 years', resolved: true, note: 'consistent' },
  ],
};

const mockResumeRow = {
  id: UUID_3,
  file_path: '2026/01/fake.txt',
  file_name: 'resume.txt',
  mime_type: 'text/plain',
  text_extracted: 'Alice Example ...',
  parsed: { name: 'Alice Example', email: 'alice@example.com', phone: null, skills: ['TS'], experience_years: 8, current_role: 'Engineer', summary: 'x' },
  created_at: T_2026,
  updated_at: T_2026,
};

const mockDsarRow = {
  id: UUID_3,
  candidate_id: UUID_2,
  request_type: 'export',
  request_status: 'pending',
  requested_by: 'user-admin-0000-0000-000000000001',
  requested_at: T_2026,
  reviewed_by: null,
  reviewed_at: null,
  fulfilled_at: null,
  rejection_reason: null,
  legal_hold_blocked: false,
  notes: null,
  metadata: null,
  created_at: T_2026,
  updated_at: T_2026,
};

const mockHoldRow = {
  id: UUID_3,
  entity_type: 'candidate',
  entity_id: UUID_2,
  hold_reason: 'Pending litigation',
  hold_source: 'litigation_hold',
  placed_by: 'user-admin-0000-0000-000000000001',
  placed_at: T_2026,
  released_at: null,
  released_by: null,
  release_reason: null,
  expires_at: null,
  metadata: null,
};

const mockConsentRecordRow = {
  id: UUID_3,
  candidate_id: UUID_2,
  status: 'granted',
  consents: ['ai_interview', 'recording'],
  version: '1.0',
  created_at: T_2026,
  updated_at: T_2026,
  expires_at: null,
};

const mockTemplateRow = {
  id: UUID_3,
  version: '1.0',
  locale: 'en',
  title: 'Screening privacy notice',
  body_md: '# Privacy notice',
  required_consents: ['ai_interview', 'recording'],
  is_active: true,
};

// ════════════════════════════════════════════════════════════════════
//  Auth + app helpers
// ════════════════════════════════════════════════════════════════════

const JWT_ADMIN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH_HEADER = 'Bearer ' + JWT_ADMIN;

const ADMIN: AuthUser = {
  id: 'user-admin-0000-0000-000000000001',
  email: 'admin@example.com',
  aal: 'aal2',
  active: true,
  appRole: 'admin',
  orgId: 'org-0000-0000-0000-000000000001',
};

function createContractApp(): ReturnType<typeof createApp> {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(ADMIN, JWT_ADMIN) },
    auditSinkOverride: async () => {},
  });
}

function createUnauthedApp(): ReturnType<typeof createApp> {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setRateLimitStore(new MemoryRateLimitStore());
  injectAssessmentRunner(null);
  configureStorage();
  // Default: every table resolves { data: null, error: null } unless a test
  // overrides it via configureTables.
  configureTables({});
  // Default RPC: finalize_recording_upload → ok, quarantine_recording → quarantined
  mockRpc.mockImplementation((fn: string) => {
    if (fn === 'finalize_recording_upload') {
      return Promise.resolve({ data: { status: 'ok' }, error: null });
    }
    if (fn === 'quarantine_recording') {
      return Promise.resolve({ data: { status: 'quarantined' }, error: null });
    }
    return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
  });
});

afterEach(() => {
  injectAssessmentRunner(null);
  vi.unstubAllEnvs();
});

// ════════════════════════════════════════════════════════════════════
//  Tests
// ════════════════════════════════════════════════════════════════════

describe('OpenAPI document integrity', () => {
  it('parses as a document with info, paths and components', () => {
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.paths).toBeTypeOf('object');
    expect((spec as YMap).components).toBeTypeOf('object');
  });

  it('has the expected route, schema, and security-scheme counts (anti-degradation)', () => {
    // Hard expected counts so a parser mis-parse or inadvertent spec
    // deletion fails loudly instead of silently weakening assertions.
    // These are the verified counts at the time of this commit; if you
    // intentionally add/remove routes or schemas, update these numbers.
    const paths = spec.paths as YMap;
    const schemas = ((spec as YMap).components as YMap).schemas as YMap;
    const securitySchemes = ((spec as YMap).components as YMap).securitySchemes as YMap;
    // 70 + GET /api/recordings/health (0038 convergence surface)
    // + the two candidate-scoped Ashby review read routes
    // + the two read-only Ashby workflow-status reads (candidate-addressed
    //   and application-link-addressed).
    // + POST .../mission-control/ingestions/{applicationLinkId}/retry — the
    //   bounded, audited parse-class ingestion recovery (0039).
    // + POST .../ingestions/{applicationLinkId}/retry-legacy-parse — the
    //   ONE-SHOT release of a legacy stdout-polluted parse_bad_output row
    //   (0041). Deliberately its own route rather than a widening of the
    //   one above, so the ordinary recovery's allowlist keeps refusing
    //   every document verdict.
    // + POST /api/integrations/livekit-phone/webhook — the pre-auth LiveKit
    //   phone ingress (P3).
    // + the eight phone screening operator paths (P6): the calendar range
    //   read, the IST slot grid, the engagement detail, the health surface,
    //   appointment create, the appointment reschedule/cancel pair on one
    //   path, and the two halt controls.
    //
    // + POST /api/internal/phone/attempt/heartbeat — 0045's epoch-fenced
    //   renewal of the attempt CONCURRENCY lease. Nothing renewed that lease,
    //   so it expired mid-call on every answered call and a conducted, SCORED
    //   screening was lost silently; this is the door that renews it. It is a
    //   PATH of its own rather than a widening of the event post because it is
    //   fenced on the epoch alone and, unlike every other worker door, must be
    //   provably incapable of carrying a lease token in either direction.
    //
    // 78 (base) + 1 (P3) + 8 (P6) + 2 (P4) + 3 (P4b) + 1 (0045) = 93.
    // RE-DERIVED from the merged spec, not arrived at by adding the branches'
    // diffs — the whole point of a hard count is that it is checked against
    // the document.
    //
    // P4's two are the INTERNAL phone-worker surface: the event post and the
    // callback booking. P4b adds three more to the SAME internal surface:
    // assessment start, one question boundary, and the completion that awaits
    // scoring and verifies the row. 0045 adds the sixth, the attempt
    // heartbeat. All six are service-authenticated with the existing
    // WORKER_CONTEXT_SECRET rather than a recruiter session, so none of them
    // widens the recruiter-facing surface at all.
    // 0067 adds ONE internal path — /assessment/gate-turns, the pre-consent
    // transcript writer on the same worker-authenticated surface.
    // Answer-first ("bounce") origination adds FOUR: the worker-authenticated
    // GET /attempt/{attemptId}/answered readiness poll, and the three pre-auth
    // Plivo callbacks (/plivo/answer, /plivo/dial-status, /plivo/hangup), all
    // gated behind either the worker secret or the Plivo V3 signature — none
    // widens the recruiter-facing surface.
    // 0070 adds ONE internal path — /assessment/state, the read-only durable-
    // consent probe a re-dispatched leg reads to skip a second consent ask
    // (2026-08-29 replay). It binds and writes nothing and stays on the same
    // worker-authenticated surface, so it widens no recruiter-facing route.
    // 0071 adds ONE internal path — /assessment/item-turn, the per-item
    // transcript writer (X4). Same worker-authenticated surface; widens no
    // recruiter-facing route.
    // PR A adds TWO internal phone-worker paths — /recording/prepare and
    // /recording/complete — the worker-inband recording twin of the egress
    // path, on the SAME worker-authenticated surface (they widen no
    // recruiter-facing route). 112 + 2 = 114.
    // PR B adds ONE internal path — /api/internal/voice-worker/ready — the
    // on-demand voice worker's readiness handshake. Same worker-authenticated
    // surface (WORKER_CONTEXT_SECRET), gated on WORKER_ORCHESTRATION and 404 when
    // off; widens no recruiter-facing route. 114 + 1 = 115.
    // PR B (browser, §2.3b B-i) adds ONE more internal path —
    // /api/internal/voice-worker/ready-machine — the named browser worker's
    // session-less MACHINE-level readiness ping (ready-before-dispatch). Same
    // worker-authenticated surface, same 404-when-off posture. 115 + 1 = 116.
    // Call-quality round 1 adds ONE internal path —
    // /api/internal/phone/recording/failed — the worker's permanent-loss
    // report that latches a never-uploaded recording to `failed` instead of
    // letting the finalizer retry to exhaustion (live 2026-09-03). Same
    // worker-authenticated surface, same 404-when-off posture. 116 + 1 = 117.
    // The model-degraded re-drive (0084) adds ONE admin path —
    // /api/integrations/ashby/mission-control/ingestions/{applicationLinkId}/
    // retry-model-degraded — the audited re-drive of a READY ingestion whose
    // model structuring silently degraded to the deterministic extractor
    // (RCA 2026-09-07). Same admin-gated Mission Control surface as the two
    // existing ingestion retries; widens no candidate-facing route.
    // 117 + 1 = 118.
    // Finding H (Codex review §10) adds ONE internal path —
    // /api/internal/phone/observability — the standalone per-call snapshot
    // writer for non-completed exits (candidate hangup / disconnect /
    // recovery), which used to leave call_sessions.observability empty. Same
    // worker-authenticated surface; widens no recruiter-facing route.
    // 118 + 1 = 119.
    // Phase 4 (scorecard rework) adds ONE recruiter-facing path —
    // POST /api/assess/{sessionId}/rescore — the admin explicit immutable
    // rescore that produces a new superseding assessment revision.
    // 119 + 1 = 120.
    // Phase 4 (scorecard rework, Phase 2 HTTP API) adds the FIVE scorecard
    // path keys (seven operations) on the /api/scorecards router: the metric
    // library collection /metrics (GET list + POST create), the metric item
    // /metrics/{id} (PATCH), its /metrics/{id}/archive (POST), the per-role
    // /roles/{roleId}/scorecard (GET active version + PUT new version), and its
    // /roles/{roleId}/scorecard/redistribute (POST preview). All response
    // envelopes are documented INLINE, so the schema-count guard below is
    // unchanged; only the path-count guard moves. 120 + 5 = 125.
    // Funnel observability (0090 / PR2) adds FOUR admin paths — funnel
    // summary/failures/candidates reads plus the on-demand rollup refresh —
    // all with INLINE (opaque object) response bodies, so the schema-count
    // guard below is again unchanged. 125 + 4 = 129.
    // #275 adds ONE admin read — the scorecard binding preview
    // (/mappings/{id}/scorecard-binding) — with four documented schemas
    // (counted below). 129 + 1 = 130.
    // 0094 adds ONE path, /api/phone/suppressions/{candidateId}, carrying all
    // THREE suppression verbs (GET/POST/DELETE) — the do-not-call write path
    // `phone_suppressions` never had. Paths are counted by URL, not by verb,
    // so three routes move this guard by one. 130 + 1 = 131.
    // The recruiter dashboard adds ONE read — GET /api/funnel/summary, the
    // interviewer-and-above twin of the admin funnel summary, served from the
    // same implementation at a lower privilege with the per-day latency
    // percentiles stripped. Its response body is INLINE (opaque object), like
    // its admin twin, so the schema count below is unchanged. 131 + 1 = 132.
    // "Ask Hiku" adds THREE paths: POST /api/roles/draft starts a job that
    // drafts a role's JD, skills and questions from its job title, GET
    // /api/roles/draft/{id} polls it, POST /api/roles/draft/{id}/cancel stops
    // it. THREE rather than one because the model takes 133-206s a call and
    // retries up to three times: tying that to a single response meant nothing
    // survived a refresh, a proxy idle timeout reaped it mid-draft, and Cancel
    // stopped the reading while the generation carried on billing. It WRITES
    // NO ROLE — the draft goes to a human, and the existing save path
    // re-validates it. 132 + 3 = 135.
    // The resume fix adds a FOURTH OPERATION but no fourth path: GET
    // /api/roles/draft returns the caller's live job and shares the URL the
    // POST already occupies. Paths are counted by URL, not by verb, so this
    // number is deliberately unchanged at 135. (Writing it as a separate key
    // is how the first attempt broke — two `/api/roles/draft:` blocks in the
    // YAML, and the duplicate silently ate the POST.)
    // Ask Hiku's per-question Rephrase adds ONE recruiter-facing path —
    // POST /api/roles/questions/rephrase. It is its own URL rather than a verb
    // on /api/roles/draft because it is synchronous and question-scoped, where
    // every /draft route is job-scoped. 135 + 1 = 136.
    // 0106 adds distinct admin-only preview and confirmation URLs for the
    // explicit mapping backlog import. 136 + 2 = 138.
    // 0107 adds candidate attempt-history and attempt-download URLs: 140.
    // The Add-mapping picker adds ONE admin read — GET .../mission-control/jobs,
    // the read-only Ashby job directory (job.list; id/title/status/openedAt
    // only, confidential jobs withheld). 140 + 1 = 141.
    // 0109 adds ONE admin action — POST .../mission-control/mappings/{id}/
    // archive, Mission Control's "Delete", which archives a paused mapping
    // and keeps its history. 141 + 1 = 142.
    // Ask Hiku on the Scorebar adds ONE admin path — POST
    // /api/scorecards/metrics/draft, which drafts a metric's scoring
    // instruction and 1-4 rubric from its name and description and writes
    // nothing. Its bodies are documented inline, so the schema count below is
    // unchanged. 142 + 1 = 143.
    // 0114 (C8) adds ONE recruiter action — POST /api/candidates/{id}/phone/
    // release-duplicate-hold, which lifts a same-role duplicate-application
    // hold. Its bodies are documented inline, so the schema count below is
    // unchanged. 143 + 1 = 144.
    // PR-2 adds eight R1 path keys: candidate round list/send; cancel,
    // reissue and retake; settings; and the three worker-only R1 endpoints.
    // Main's 155 (152 + PR-7's two HR keys + PR-5's cancel-pending-reject) plus PR-3's
    // eight INLINE-body keys: the seven candidate-facing /api/r1 paths and the worker-only
    // /api/internal/r1/attempt-outcome. 155 + 8 = 163.
    // The stakeholder HTML report adds ONE path: POST /api/export/{candidateId}/
    // report-audit (inline body, no new schema). 163 + 1 = 164.
    // R1-Q adds ONE candidate path: POST /api/r1/ready, the "I'm ready" button's server relay
    // (inline bodies, no new schema). 164 + 1 = 165.
    // R1-REC adds FOUR worker-only paths under /api/internal/r1/recording/ — prepare, part-url,
    // object-url and complete (inline bodies, no new schema). 165 + 4 = 169.
    // R1-REC adds TWO staff paths: GET /api/interview-rounds/{id}/recording (the playback mint) and
    // GET /api/admin/r1/recording-health (inline bodies, no new schema). 169 + 2 = 171.
    // 0133 adds ONE admin path: POST /api/admin/allowlist/{id}/handover (records handover
    // for a person who returns on the new company domain as a new login). 171 + 1 = 172.
    // The R1 review page adds ONE staff path: GET /api/interview-rounds/{id}/review (inline bodies,
    // no new schema). 172 + 1 = 173.
    // The R1 queue adds ONE staff path: GET /api/interview-rounds (inline bodies, no new schema).
    // Notes tied to a moment add ONE staff path: GET /api/notes/rounds/{roundId} (NoteListResponse,
    // no new schema). 173 + 2 = 175.
    // The queue's search adds ONE staff path: POST /api/interview-rounds/search (a name goes in no
    // URL; inline bodies, no new schema). 175 + 1 = 176.
    // M031 S1 adds ONE admin read: GET .../mission-control/access-check, which reports which Ashby
    // permissions the key holds (states, counts and stage types only; reads only). 176 + 1 = 177.
    // M031 S2 adds THREE admin paths for the Ashby stage catalogue: GET .../stage-catalog (the
    // enabled plans' stages and their milestones), POST .../stage-catalog/refresh (re-read the
    // plans from Ashby; never deletes) and PATCH .../stage-catalog/{stageId} (label one stage).
    // 177 + 3 = 180.
    // M031 S3 adds TWO admin paths for the Ashby progress worker: GET .../progress/status (the
    // switch and counts only) and POST .../progress/backfill (a dry run's counts, or every link
    // marked due for the worker; the route itself never calls Ashby). 180 + 2 = 182.
    // M031 S5 adds FOUR business-impact paths: GET /api/impact/summary (the page's aggregates,
    // interviewer+), GET /api/impact/candidates (the applications behind one figure, scoped like
    // the candidate page), GET /api/impact/exclusions and PUT /api/impact/exclusions/{mappingId}
    // (the admin's per-mapping switch). 182 + 4 = 186.
    // M034 S03 adds TWO pre-auth Recall webhook paths (bot status and real-time participant events;
    // inline bodies, no new schema). 186 + 2 = 188.
    // M034 S05 adds ONE public candidate path: POST /api/r1/meet/exchange (inline bodies, no new
    // schema). 188 + 1 = 189.
    // M034 S05 adds TWO staff reads: GET /api/interview-rounds/meet-bookings and GET
    // /api/interview-rounds/meet-bookings/{id} (viewer+, inline bodies, no new schema). 189 + 2 = 191.
    // M035 S06 adds SEVEN public paths for Lexy's booking link (routes/r1-book.ts, dark behind
    // R1_MEET_PUBLIC_BOOKING_ENABLED): GET /api/r1/book/consent-template, GET /api/r1/book/slots,
    // POST /api/r1/book, POST /api/r1/book/manage, POST /api/r1/book/manage/move, POST
    // /api/r1/book/manage/cancel and POST /api/r1/book/manage/consent. One verb per path, inline
    // bodies, no new schema. 191 + 7 = 198.
    // 0152 adds POST /api/integrations/ashby/mission-control/mappings/interview (AI Interview
    // mappings; inline bodies, no new schema). 198 + 1 = 199.
    // The Meet tile health report adds ONE public candidate path: POST /api/r1/meet/tile-report
    // (inline bodies, no new schema). 199 + 1 = 200.
    // The Candidates page job filter adds ONE viewer read: GET /api/candidates/ashby-jobs (the
    // non-archived Ashby job mappings, four fields each). 200 + 1 = 201.
    // The auto question parts add ONE viewer read: GET /api/roles/{id}/question-parts (the parts
    //   the phone bot listens for under each question; read-only, fail-soft). 201 + 1 = 202.
    // The Ashby partner API (M042 part A, dark) adds THREE POSTs Ashby calls with a partner key:
    //   assessment.list, assessment.start and assessment.cancel (inline bodies, no new schema). 202 + 3 = 205.
    // 0169 (phone bot types) adds TWO agent actions: POST /api/roles/{id}/duplicate and
    //   POST /api/roles/{id}/archive (inline bodies, no new schema). 205 + 2 = 207.
    // 0171 (review marks) adds THREE paths: GET /api/notes/sessions/{sessionId} (a phone screening's notes,
    //   NoteListResponse), and PUT + DELETE on /api/review-marks/phone/{sessionId} and on
    //   /api/review-marks/r1/{roundId} (inline bodies, no new schema). 207 + 3 = 210.
    // 0172 (M044 S01, dark) adds ONE admin write: PUT /api/interview-rounds/meet-bookings/{id}/staff-trial
    //   (the staff-trial marker; inline bodies, no new schema). 210 + 1 = 211.
    // 0173 (M044 S02, dark) adds TEN internal paths under /api/internal/r1/integrity/v1: nine for the
    //   integrity watcher (bind, candidate-map, flags, flags/end, flags/after-check, flags/still-url,
    //   flags/still-done, health, live) and the voice worker's intervention (inline bodies, no new
    //   schema). 211 + 10 = 221.
    // M044 S03 (dark) adds THREE staff paths under /api/interview-rounds/{id}/integrity: the read, one
    //   evidence still and the review decision (inline bodies, no new schema). 221 + 3 = 224.
    // M045 S5a adds ONE interviewer read: GET /api/phone/halt-state (the halt switch only, from
    //   phone_due_gate, unaudited; PhoneHaltStateResponse). 224 + 1 = 225.
    // M045 S10 (dark, 404 unless CANDIDATE_LIST_MODE=server) adds SIX reads: GET /api/candidates/page,
    //   /facets, /review-next and /pick, GET /api/dashboard/summary and GET
    //   /api/interview-rounds/review-next (inline bodies, no new schema). 225 + 6 = 231.
    // M047 (R68 follow-up) adds ONE read: GET /api/candidates/scored (who Christy scored on IST days,
    //   counts and rows from one set; CandidatesScored). 231 + 1 = 232.
    // Request 2A adds ONE admin write: POST /api/integrations/ashby/mission-control/scorecards/thin-backfill
    //   (the thin-call scorecard backfill over the 0204 list; inline bodies, no new schema). 232 + 1 = 233.
    // 0205/0206 (Calibration, dark) add FIVE reads: GET /api/calibration/rows, /facets and
    //   /applications/{linkId}, GET /api/candidates/{id}/ta-feedback and the admin
    //   GET /api/integrations/ashby/mission-control/ta-feedback/status. 233 + 5 = 238.
    // 0208 (Calling rules) adds SIX: GET /routing, POST /routing/switch, POST /mappings/{id}/lanes,
    //   POST /routing/tests, POST /routing/tests/{id}/check and /end under
    //   /api/integrations/ashby/mission-control. 238 + 6 = 244.
    // 0212 adds ONE admin write: POST /api/integrations/ashby/mission-control/tags/new-application-backfill
    //   (the Christy tag backfill for people waiting on a newer application; inline bodies, no new
    //   schema). 244 + 1 = 245.
    // "Shorten with Ask Hiku" adds ONE recruiter path: POST /api/roles/jd/shorten, which rewrites a
    //   job description to at most 1,500 characters and writes nothing (inline bodies, no new
    //   schema). 245 + 1 = 246.
    // 0216 (M050 WhatsApp, dark) adds TWO: GET /api/candidates/{id}/whatsapp (the candidate page panel)
    //   and /api/integrations/whatsapp/webhook (GET handshake + POST deliveries; inline bodies, no new
    //   schema). 246 + 2 = 248.
    // Slice 1 (Lexy camera truth, dark) adds ONE internal watcher path:
    //   POST /api/internal/r1/integrity/v1/presence (relayed to the room's agent, never stored; inline
    //   bodies, no new schema). 248 + 1 = 249.
    // Lexy vision (0219, dark) adds ONE internal worker path: POST
    //   /api/internal/r1/integrity-utterances/v1/utterances (inline bodies, no new schema). 249 + 1 = 250.
    // Lexy vision PR 3 (dark) adds TWO internal watcher paths: POST
    //   /api/internal/r1/integrity/v1/presence/still-url and .../presence/still-done (one presence still
    //   per absence episode; inline bodies, no new schema). 250 + 2 = 252.
    // 0222 (M052 WhatsApp page, Christy and Lexy, dark) adds FIFTEEN under /api/whatsapp: overview,
    //   switches, conversations (list, one, done), questions (list, dismiss), answers (list and add,
    //   edit, archive), Lexy invites (invite, eligible, again) and Lexy test numbers (add, clear).
    //   Inline bodies, no new schema. 252 + 15 = 267.
    // Lexy vision bundle "she sees" (0221, dark) adds FIVE internal paths: POST
    //   /api/internal/r1/integrity/v1/scene/note (watcher; relayed to the room's agent, never stored),
    //   .../scene/look and .../scene/keep (worker; forwarded to the watcher machine), .../scene/still-url
    //   and .../scene/still-done (watcher; the kept note's frame and its one row). Inline bodies, no new
    //   schema. 267 + 5 = 272.
    // Candidate buckets (0225) add TEN: /api/buckets, /api/buckets/{id}, .../members, .../move, .../shares,
    //   .../shares/{shareId}, .../candidates/{candidateId}/messages, /api/buckets/for-candidate/{candidateId},
    //   /api/bucket-notifications and /api/bucket-notifications/seen. Inline bodies, no new schema. 272 + 10 = 282.
    // Hiku's review on the candidate page (M047) adds ONE admin read: GET /api/candidates/{id}/hiku-review
    //   (inline body, no new schema). 282 + 1 = 283.
    // M054 (0231, TA replies to WhatsApp chats, dark) adds FIVE under /api/whatsapp:
    //   conversations/{threadId}/reply-state, .../reply, .../handback, staff-reply/settings and
    //   staff-reply/switch. Inline bodies, no new schema. 283 + 5 = 288.
    // The LiveKit Cloud usage warning (0232) adds ONE admin read: GET /api/admin/livekit-usage
    //   (inline body, no new schema). 288 + 1 = 289.
    // Structured Lexy bots, slice S4 (design v3 3.2), add NINETEEN: eighteen builder paths under /api/r1-bots
    //   (the list and create, suggest, job-options, jobs/{externalJobId}/booked, {id}, and under {id}: draft,
    //   publish, discard, status, archive, duplicate, generate/question, generate/levels, jobs (read and
    //   attach), jobs/{externalJobId}, history, calibration and calibration/preview) and the worker's
    //   POST /api/internal/r1/structured/ledger: the design's 21 operations on 19 paths. 289 + 19 = 308.
    // M057 Bot knowledge (0238, on by default, admin only until ta_access) adds FOURTEEN under
    //   /api/bot-knowledge: overview, items (list and add), items/{id}, .../live, .../archive, .../restore,
    //   .../history, history, check, questions, questions/{id}/words, .../dismiss, settings and try. Inline
    //   bodies, no new schema. 308 + 14 = 322.
    // M059 TA-pending assistant adds FOUR under /api/ta-pending-agent: the summary, runs, runs/{id} and
    //   runs/{id}/cancel. Inline bodies, no new schema. 322 + 4 = 326.
    // M064 call-back line (dark) adds THREE public Plivo callbacks under
    //   /api/integrations/plivo-callback/{key}: answer, digits and hangup. Inline bodies, no new
    //   schema (the 503 reuses PhoneWorkerError). 326 + 3 = 329.
    // 0256 (a candidate calls in) adds ONE worker path: POST
    //   /api/internal/phone/attempt/{attemptId}/inbound-unbridged (inline bodies, no new schema). 329 + 1 = 330.
    // M065 adds the end of the bridge of an inbound call:
    //   /api/integrations/plivo-callback/{key}/inbound-dial-result (inline bodies, no new schema). 330 + 1 = 331.
    // + POST /api/internal/phone/inbound-server: the worker of the inbound call server (M065). 331 + 1 = 332.
    // M067 Sources (dark) adds THIRTEEN under /api/bot-knowledge/sources: the list, one source, link, file,
    //   read, sections/{sid}, live, edit, dismiss, job, archive, restore and switch. 332 + 13 = 345.
    // M065 ringing first: /api/integrations/plivo-callback/{key}/inbound-go (inline bodies, no new schema). 345 + 1 = 346.
    // The yes or no of the Ashby import line adds ONE read:
    //   GET /api/integrations/ashby/mission-control/intake. 346 + 1 = 347.
    expect(Object.keys(paths).length).toBe(347);
    // 149 + RoomUnavailableError + MaintenanceBlockedBody (discriminated
    // 503 bodies on exchangeInvite) + RecordingFinalizeHealth (0038)
    // + the five read-only feedback-form discovery schemas
    // + the three candidate-scoped Ashby workflow-card schemas.
    // + PhoneWebhookAck and PhoneWebhookError (P3).
    // + the thirty-one phone screening operator schemas (P6).
    // + the five internal phone-worker schemas (P4): the shared error body,
    //   the event request/response pair, and the appointment request/response
    //   pair.
    // + the seven internal phone-assessment schemas (P4b): the start request,
    //   the plan-question and turn-entry element types, the shared state
    //   response, the boundary request/response pair, and the complete
    //   request/response pair — eight names, of which PhoneAssessmentStateResponse
    //   serves both start and its refusals.
    // P5 adds exactly THREE: PhoneRuntimeState plus the two objects it
    //   nests, PhoneRuntimeLoopState and PhoneRuntimeDueSummary. They hang off
    //   PhoneHealthResponse.runtime; P5 adds no new PATH, because the runtime
    //   is observed through the health surface that already exists rather than
    //   through an endpoint of its own.
    // 0045 adds exactly THREE: PhoneAttemptHeartbeatRequest,
    //   PhoneAttemptHeartbeatResponse and PhoneAttemptHeartbeatError. The
    //   first two are the strict request/response pair of the attempt-lease
    //   renewal. Both carry additionalProperties:false, and that is
    //   load-bearing on the REQUEST rather than cosmetic: the epoch is the
    //   only fence this door has, and a schema that tolerated an unknown key
    //   would let a lease_token start riding on the route the second RPC was
    //   added to avoid. The response documents no token and no absolute expiry
    //   for the same reason.
    //
    //   The THIRD is M-10's repair and is a schema rather than a reuse.
    //   400/500 used to $ref PhoneAttemptHeartbeatResponse, whose status is
    //   enum [ok, lease_lost] under additionalProperties:false, while the
    //   route answers invalid_request and phone_heartbeat_error — so every
    //   consumer generated from this spec rejected every 400 and 500 the
    //   route emits. PhoneWorkerError could not take the job either: it is
    //   {ok, error} and this route answers {ok, status}. Widening the 200's
    //   enum was the other way out and is the wrong one — lease_lost is the
    //   single answer that terminates a live call, and the retryable codes
    //   must stay outside the pair a worker reads as a verdict.
    // 160 (base) + 2 (P3) + 31 (P6) + 5 (P4) + 8 (P4b) + 3 (P5) + 3 (0045)
    //   = 212, re-derived.
    // 0067 adds TWO: PhoneGateTurnsRequest and PhoneGateTurnsResponse, the
    //   strict request/response pair of the pre-consent transcript writer. Both
    //   carry additionalProperties:false; the response deliberately documents
    //   only {ok, status} and never the turn text.
    // Answer-first ("bounce") adds ONE: PhoneAnsweredStateResponse, the two-
    //   boolean readiness answer of the worker poll (no PII). The three Plivo
    //   callbacks document their bodies inline (XML strings / a bare ok) and
    //   reuse PhoneWorkerError, so they add no named schema.
    // 0070 adds ONE: PhoneAssessmentStateRequest, the strict session-only
    // request of the read-only /assessment/state probe (additionalProperties:
    // false — it must not carry an attempt id or any write-triggering key). The
    // response reuses PhoneAssessmentStateResponse, now carrying gate_recorded.
    // 0071 adds TWO: PhoneItemTurnRequest and PhoneItemTurnResponse, the
    // per-item transcript writer's strict body and its {ok, status, duplicate}
    // answer (X4). Neither ever carries the turn text back.
    // PR A adds FOUR: PhoneRecordingPrepareRequest/Response and
    // PhoneRecordingCompleteRequest/Response, the strict request/response pairs
    // of the two worker-inband recording endpoints. All carry
    // additionalProperties:false, and the responses never document upload_url on
    // a refusal. 226 + 4 = 230.
    // PR B adds TWO: VoiceWorkerReadyRequest and VoiceWorkerReadyResponse, the
    // strict request/response pair of the on-demand worker readiness ping. Both
    // carry additionalProperties:false; the response documents only {ok, status}
    // and never a session id or token. 230 + 2 = 232.
    // PR B (browser, §2.3b B-i) adds ONE: VoiceWorkerReadyMachineRequest, the
    // strict {app, machine_id} body of the session-less machine-level readiness
    // ping. additionalProperties:false, no session/epoch (the worker does not yet
    // know its session); the response reuses VoiceWorkerReadyResponse. 232 + 1 = 233.
    // Call-quality round 1 adds the /recording/failed request/response pair
    // (PhoneRecordingFailedRequest + PhoneRecordingFailedResponse). 233 + 2 = 235.
    // Finding H adds the /observability request/response pair
    // (PhoneObservabilityWriteRequest + PhoneObservabilityWriteResponse). The
    // request's metrics object is deliberately permissive-partial (the 0082
    // snapshot shape) so a best-effort write never 400s across worker
    // versions; the envelope stays additionalProperties:false. 235 + 2 = 237.
    // #275 adds FOUR for the scorecard binding preview: the response envelope,
    // the preview body, one fixed-field check row and one metric row. All are
    // additionalProperties:false and carry form STRUCTURE plus metric names
    // only — no feedback content. 237 + 4 = 241.
    // 0094 adds FOUR for the do-not-call surface: the create body and the
    // three response envelopes (state read, create, delete). All are
    // additionalProperties:false, and every one of them carries a candidate
    // id, a boolean and closed-vocabulary strings — never a number and never
    // a suppression digest, which the phone operator boundary refuses to
    // emit. 241 + 4 = 245.
    // + FunnelSummaryBody and FunnelMeta. The funnel summary's 200 body was
    //   documented as a bare `type: object`, which said nothing about `meta` —
    //   the four stated facts the dashboard renders INSTEAD of inferring. An
    //   undocumented contract that both sides must agree on exactly is the one
    //   most worth writing down. 245 + 2 = 247.
    // + RoleDraftJob, the Ask Hiku job as the poll returns it. ONE schema for
    //   three paths: start and poll both answer with the whole job, and cancel
    //   answers {cancelled} inline. It is worth naming rather than leaving
    //   `type: object` because `phase` is the contract that makes a ten-minute
    //   wait legible — a client that guessed at it would report a spinner.
    //   247 + 1 = 248.
    // 0106 adds the bounded preview, confirmation, and response envelope
    // schemas for the explicit Ashby mapping backlog action. 248 + 3 = 251.
    // 0107 adds the candidate-attempt response and three nested projections.
    // 251 + 4 = 255.
    // The job directory adds TWO: AshbyJob (the four copied fields) and its
    // AshbyJobDirectoryResponse envelope, both additionalProperties:false.
    // 255 + 2 = 257.
    // 0109's archive action adds ONE: AshbyMcArchiveResponse, {ok,
    // already_archived}, additionalProperties:false. It is not a reuse of
    // AshbyMcActionResponse because that one requires a `status` this route
    // has no honest value for. 257 + 1 = 258.
    // M008 adds ONE: RoleListItem, the Role plus the list-only
    // has_ashby_mapping flag the role filters read. 258 + 1 = 259.
    // M011 adds FOUR: the phone-progress fields shared by CandidateListItem
    // and Candidate (CandidateDialCount, CandidatePhoneState,
    // CandidatePhoneStateReason, CandidateLastDialedAt), defined once so the
    // list and the detail cannot drift. 259 + 4 = 263.
    // 0133 adds TWO: AdminAllowlistHandoverRequest and AdminAllowlistHandoverResponse,
    //   both additionalProperties:false (the response's per-table counts too). 263 + 2 = 265.
    // M031 S1 adds EIGHT for the Ashby access check: the two closed vocabularies
    //   (AshbyAccessState, AshbyAccessErrorCode), the per-permission outcome, the
    //   per-operation tally, the stage-type count, the history counts, the sample,
    //   and the response envelope. Every object one is additionalProperties:false,
    //   and none can carry an id. 265 + 8 = 273.
    // M031 S2 adds SEVEN for the stage catalogue: the milestone vocabulary (AshbyStageMilestone),
    //   one catalogue row, the list response, one refresh failure, the refresh response, and the
    //   label request and response. Every object one is additionalProperties:false, and none can
    //   carry a staff id or candidate data. 273 + 7 = 280.
    // M031 S3 adds SEVEN for the progress worker: the worker's switch and pace, a count by code,
    //   one run, the open backfill, the status response, and the backfill request and response.
    //   Every one is additionalProperties:false, and none can carry an id or a name. 280 + 7 = 287.
    // M031 S5 adds NINE for the business-impact contract: the error body, the shares, one pipeline
    //   step, the summary, one candidate row, the list, the switch list, and the switch request and
    //   response. Every one is additionalProperties:false, and a candidate row carries the contract's
    //   eleven fields and no email, phone or Ashby id. 287 + 9 = 296.
    // The Candidates page job filter adds TWO: one job (CandidateAshbyJob: id, name, status,
    //   role_id, and nothing else - no Ashby external id, stage id or owner) and the list
    //   (CandidateAshbyJobList). Both additionalProperties:false. 296 + 2 = 298.
    // The auto question parts (M036 S27) add TWO to the worker's plan question: the optional
    //   parts block (PhoneAssessmentQuestionParts: v, items) and one part
    //   (PhoneAssessmentQuestionPart: label, kind, when). Both additionalProperties:false; a label
    //   is a grounded description of the question, never candidate data. 298 + 2 = 300.
    // The editor's read of them adds TWO: RoleQuestionPartsResponse (questions) and
    //   RoleQuestionPartsEntry (id, status, parts). Both additionalProperties:false. 300 + 2 = 302.
    // The rubric filter (0183) adds TWO: one job metric (CandidateRubricMetric: key, name, weight_pct,
    //   retired - never instructions or rubric text) and one list row's ratings (CandidateRubric:
    //   role_id, scores). Both additionalProperties:false. 302 + 2 = 304.
    // M045 S5a adds ONE: PhoneHaltStateResponse (ok, enabled, admission), additionalProperties:false.
    //   304 + 1 = 305.
    // M045 S10b (0194): + CandidateListRubricGroup, the Rubric group of /api/candidates/facets
    //   (role_id, rated_total, earlier_version, metrics), and CandidateListRubricGroupSkipped, its
    //   rubric_group=0 form (role_id, skipped), both additionalProperties:false. 305 + 2 = 307.
    // M047: GET /api/candidates/scored adds THREE: CandidatesScored, CandidatesScoredCounts and
    //   CandidatesScoredRow, all additionalProperties:false. 307 + 3 = 310.
    // 0205/0206 (Calibration, dark) add FOURTEEN: CalibrationError, CalibrationStage,
    //   CalibrationReadState, CalibrationRow, CalibrationRowsResponse, CalibrationFacetsResponse,
    //   CalibrationAnswer, CalibrationCard, CalibrationNote, CalibrationDetail,
    //   CalibrationDetailResponse, CandidateTaFeedbackResponse, AshbyTaFeedbackCodeCount and
    //   AshbyTaFeedbackStatusResponse. 310 + 14 = 324.
    // 0208 (Calling rules) adds FIVE: PhoneRoutingOverview, PhoneRoutingWriteResponse,
    //   PhoneRoutingRefusal, PhoneRoutingTestResponse, PhoneRoutingCheckResponse. 324 + 5 = 329.
    // Structured Lexy bots, slice S4 (design v3 2.3, 3.2 to 3.5, 6.6) add FIFTY-NINE: the builder's error,
    //   issue, version, estimate, list (R1BotListItem, R1BotRoleplay, R1BotListResponse), settings, the
    //   script and scorecard contracts (R1BotLevels, R1BotScriptQuestion, R1BotScriptTopic,
    //   R1BotScriptSection, R1BotScript, R1BotScorecard), R1BotDraft and R1Bot, the request and answer of
    //   every builder route (create, draft save, publish, revision, status, empty, archive, duplicate, the
    //   two generations, jobs, attach, detach, booked, job options, history (R1BotVersionChanges, version,
    //   event, answer), calibration and its preview,
    //   suggest), the worker ledger (R1StructuredLedgerTopic, R1StructuredLedger and its request and
    //   answer), and for the later slices the structured worker context (R1StructuredTopic,
    //   R1StructuredAnswerLine, R1StructuredContext; S6) and the review's structured block
    //   (R1StructuredReview; S7). 329 + 59 = 388.
    // + PhoneInboundServerAnswer (M065).
    // M067 Sources adds FOUR: WhatsappSourceSwitches, WhatsappSourceVersion, WhatsappSource and
    //   WhatsappSourceError, each used by most of its thirteen paths. 389 + 4 = 393.
    // The yes or no of the Ashby import line adds ONE: AshbyIntakeDelayResponse. 393 + 1 = 394.
    expect(Object.keys(schemas).length).toBe(394);
    expect(Object.keys(securitySchemes).length).toBe(3);
    // At least 70 of the schemas must carry additionalProperties:false —
    // the few with true are intentionally extensible envelope/record types.
    // A parser mis-parse that silently drops additionalProperties would
    // reduce this count and fail loudly.
    let apFalseCount = 0;
    for (const [name, s] of Object.entries(schemas)) {
      if (s && typeof s === 'object' && (s as YMap).type === 'object' && (s as YMap).additionalProperties === false) {
        apFalseCount += 1;
      }
    }
    expect(apFalseCount).toBeGreaterThanOrEqual(80);
  });

  it('references only component schemas that exist', () => {
    const schemas = ((spec as YMap).components as YMap).schemas as YMap;
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node && typeof node === 'object') {
        const obj = node as YMap;
        if (typeof obj.$ref === 'string') {
          expect(schemas[obj.$ref.slice('#/components/schemas/'.length)], `missing schema for $ref ${obj.$ref}`).toBeDefined();
        }
        Object.values(obj).forEach(walk);
      }
    };
    walk(spec);
  });

  it('CONTROL: the $ref-sibling walker detects a sibling, and descends into nested schemas and arrays', () => {
    // A sibling buried three levels down, inside an array, inside a property
    // map — i.e. exactly where the real ones live. If the walker only looked
    // at the top level (or only at components.schemas), this stays empty and
    // the CONTROL fails, which is the point of having it.
    const planted = {
      components: {
        schemas: {
          Outer: {
            type: 'object',
            properties: {
              inner: {
                type: 'array',
                items: [
                  { $ref: '#/components/schemas/Inner', nullable: true, description: 'nope' },
                ],
              },
            },
          },
        },
      },
    };
    const bad = sweepRefSiblings(planted);
    expect(bad.refCount).toBe(1);
    expect(bad.violations).toEqual([
      {
        path: '$.components.schemas.Outer.properties.inner.items[0]',
        siblings: ['description', 'nullable'],
      },
    ]);

    // And the CONTROL's own control: the SAME shape, written the 3.0 way,
    // is clean — so the rule is not simply "anything nested fails".
    const fixed = {
      components: {
        schemas: {
          Outer: {
            type: 'object',
            properties: {
              inner: {
                type: 'array',
                items: [
                  {
                    nullable: true,
                    description: 'fine',
                    allOf: [{ $ref: '#/components/schemas/Inner' }],
                  },
                ],
              },
            },
          },
        },
      },
    };
    const good = sweepRefSiblings(fixed);
    expect(good.refCount).toBe(1);
    expect(good.violations).toEqual([]);
  });

  it('no $ref in the document has a sibling key (3.0.x ignores them)', () => {
    const sweep = sweepRefSiblings(spec);
    // Non-vacuity: the walk must actually reach the document's $refs. A
    // walker that visited nothing would report zero violations too.
    expect(sweep.refCount).toBeGreaterThan(400);
    expect(
      sweep.violations,
      'a $ref with siblings: in OpenAPI 3.0.x the siblings are IGNORED. ' +
        'Use `nullable: true` (or description/example) alongside ' +
        '`allOf: [ { $ref: … } ]` instead of alongside the $ref itself.',
    ).toEqual([]);
  });

  it('PhoneRuntimeState.last_due accepts the shipped default (null) and still enforces the summary shape', () => {
    // The concrete bug this rule was written for. Both switches ship false,
    // so `last_due: null` is what EVERY default deployment returns from
    // GET /api/phone/health until a due pass completes; a spec that made it
    // non-nullable broke every generated client on the first call.
    const base = {
      enabled: false,
      running: false,
      loops: [],
      last_due: null as unknown,
      config: {},
      dial_jobs: {},
      last_reclaimed: null,
      last_expired: null,
      last_reconciled: null,
      // 0045's three. All REQUIRED, and all present in the disabled shape the
      // registry returns when no runtime is registered — which is what every
      // default deployment answers — so a spec that made them optional would
      // stop catching a handler that dropped one. `start_failed` in
      // particular is the whole point: it is the ONLY field that separates a
      // process nobody armed from one whose arming threw, and on the shipped
      // default it is `false` alongside `enabled: false`.
      last_rolled: null,
      last_stranded: null,
      // 0071 / X5b: required and present in the disabled default shape too.
      last_rec_stranded: null,
      // 0096: same — the orphan-session count is on every branch, because a
      // non-zero value there is the phone pool being given back and an
      // operator watching a multi-call run needs to see it.
      last_orphan_expired: null,
      start_failed: false,
      sweeps_not_ok: [],
    };
    expect(validateNamed(base, 'PhoneRuntimeState', spec)).toEqual([]);

    // …and each of the three is genuinely REQUIRED, not merely documented: a
    // body missing one must be rejected. Without this the `required` list
    // could be dropped and every assertion above would still pass.
    for (const key of ['start_failed', 'last_rolled', 'last_stranded'] as const) {
      const { [key]: _omitted, ...missing } = base;
      expect(
        validateNamed(missing, 'PhoneRuntimeState', spec).length,
        `${key} must be required on PhoneRuntimeState`,
      ).toBeGreaterThan(0);
    }

    // …and the allOf wrapper must NOT have switched the check off: a non-null
    // last_due is still validated against PhoneRuntimeDueSummary.
    const summarySchema = ((spec.components as YMap).schemas as YMap).PhoneRuntimeDueSummary as YMap;
    const summaryKeys = Object.keys(summarySchema.properties as YMap);
    expect(summaryKeys.length).toBeGreaterThan(0);
    expect(
      validateNamed({ ...base, last_due: { not_a_documented_key: 1 } }, 'PhoneRuntimeState', spec).length,
      'allOf must not weaken validation of a non-null last_due',
    ).toBeGreaterThan(0);
  });

  it('CandidatePhoneAttempt requires abandon_reason and allows only infra_deferred or null', () => {
    const base = {
      id: '00000000-0000-4000-8000-000000000111',
      attempt_seq: 1,
      admitted_at: '2026-09-25T13:00:00.000Z',
      answered_at: '2026-09-25T13:00:01.000Z',
      ended_at: '2026-09-25T13:00:09.000Z',
      state: 'abandoned',
      abandon_reason: null as unknown,
      outcome_class: null,
      duration_sec: 8,
      recording: { state: 'unavailable', reason: 'no_recording' },
      transcript: null,
    };
    // Lease reclaim (null) and infra defer are both documented shapes.
    expect(validateNamed(base, 'CandidatePhoneAttempt', spec)).toEqual([]);
    expect(validateNamed({ ...base, abandon_reason: 'infra_deferred' }, 'CandidatePhoneAttempt', spec)).toEqual([]);
    // Nothing outside the 0083 CHECK may be documented as a valid value.
    expect(validateNamed({ ...base, abandon_reason: 'lease_reclaimed' }, 'CandidatePhoneAttempt', spec).length)
      .toBeGreaterThan(0);
    // Required, not merely documented: the label split depends on it.
    const { abandon_reason: _omitted, ...missing } = base;
    expect(validateNamed(missing, 'CandidatePhoneAttempt', spec).length).toBeGreaterThan(0);
  });

  it('CandidatePhoneAttempt documents consent_stage and the deleted/quarantined recording reasons', () => {
    const base = {
      id: '00000000-0000-4000-8000-000000000111',
      attempt_seq: 1,
      admitted_at: '2026-09-25T13:00:00.000Z',
      answered_at: '2026-09-25T13:00:01.000Z',
      ended_at: '2026-09-25T13:00:09.000Z',
      state: 'ended',
      abandon_reason: null,
      outcome_class: 'abandoned_pre_disclosure',
      duration_sec: 8,
      recording: { state: 'ready' },
      transcript: null,
    };
    for (const stage of ['before_consent', 'after_consent', 'consent_withdrawn', 'deferred_after_consent', null]) {
      expect(validateNamed({ ...base, consent_stage: stage }, 'CandidatePhoneAttempt', spec)).toEqual([]);
    }
    expect(validateNamed({ ...base, consent_stage: 'maybe' }, 'CandidatePhoneAttempt', spec).length)
      .toBeGreaterThan(0);
    for (const reason of ['access_unavailable', 'no_recording', 'recording_failed', 'quarantined', 'deleted']) {
      expect(validateNamed({ state: 'unavailable', reason }, 'CandidatePhoneAttemptRecording', spec)).toEqual([]);
    }
    expect(validateNamed({ state: 'unavailable', reason: 'purged' }, 'CandidatePhoneAttemptRecording', spec).length)
      .toBeGreaterThan(0);
    // The list never carries a signed URL or a storage key.
    expect(validateNamed({ state: 'ready', url: 'https://x.invalid/a' }, 'CandidatePhoneAttemptRecording', spec).length)
      .toBeGreaterThan(0);
  });

  it('CandidatePhoneAttempt documents the M013 S02 per-leg facts and CallSession the header facts', () => {
    const attempt = {
      id: '00000000-0000-4000-8000-000000000111',
      attempt_seq: 9,
      admitted_at: '2026-10-06T03:34:30.000Z',
      answered_at: '2026-10-06T03:34:49.612Z',
      ended_at: '2026-10-06T03:40:57.456Z',
      state: 'abandoned',
      abandon_reason: null,
      outcome_class: null,
      duration_sec: null,
      connected_from: '2026-10-06T03:34:49.612Z',
      connected_to: '2026-10-06T03:40:57.456Z',
      connected_to_source: 'unobserved',
      connected_sec: null,
      recorded_sec: 17.6,
      recorded_sec_estimated: true,
      recording_started_at_ms: null,
      tail_may_be_missing: true,
      session_ref: '00000000-0000-4000-8000-000000000103',
      recording: { state: 'ready' },
      consent_stage: 'consent_withdrawn',
      transcript: null,
    };
    expect(validateNamed(attempt, 'CandidatePhoneAttempt', spec)).toEqual([]);
    for (const source of ['observed', 'ledger', 'unobserved', null]) {
      expect(validateNamed({ ...attempt, connected_to_source: source }, 'CandidatePhoneAttempt', spec)).toEqual([]);
    }
    // `reclaimed` is the research's word; the contract's is `unobserved`.
    expect(validateNamed({ ...attempt, connected_to_source: 'reclaimed' }, 'CandidatePhoneAttempt', spec).length)
      .toBeGreaterThan(0);
    // additionalProperties: false still holds — no storage/provider field.
    expect(validateNamed({ ...attempt, egress_id: 'EG_worker_x' }, 'CandidatePhoneAttempt', spec).length)
      .toBeGreaterThan(0);

    const session = {
      id: '00000000-0000-4000-8000-000000000103',
      candidate_id: '00000000-0000-4000-8000-000000000101',
      role_id: null,
      mode: 'live',
      provider: 'livekit',
      status: 'completed',
      started_at: '2026-10-06T03:30:00.000Z',
      duration_sec: 75,
      duration_unobserved_legs: 1,
      recorded_total_sec: 70.8,
      recorded_legs: 2,
      connected_complete: false,
      connected_total_sec: null,
      connected_unobserved_legs: 1,
      connected_detected_legs: 1,
      connected_open_legs: 0,
    };
    expect(validateNamed(session, 'CallSession', spec)).toEqual([]);
    expect(validateNamed({ ...session, connected_complete: 'no' }, 'CallSession', spec).length).toBeGreaterThan(0);
    expect(validateNamed({ ...session, connected_open_legs: '1' }, 'CallSession', spec).length).toBeGreaterThan(0);
    expect(validateNamed({ ...session, recorded_legs: '2' }, 'CallSession', spec).length).toBeGreaterThan(0);

    // The session filter on the history route is documented.
    const params = (((spec.paths as YMap)['/api/candidates/{id}/phone-attempts'] as YMap).parameters as YMap[])
      .map((p) => p.name);
    expect(params).toContain('session_id');
  });

  it('documents every route the app registers and nothing else', () => {
    const app = createContractApp();
    const documented = [...documentedOperations().keys()];
    const actual = [...collectExpressRoutes(app)].sort();

    expect(actual.length).toBeGreaterThan(0);
    // Every app route is documented (no undocumented surface).
    for (const route of actual) {
      expect(documented, `app route ${route} is not documented in openapi.yaml`).toContain(route);
    }
    // Every documented route is actually mounted.
    for (const route of documented) {
      expect(actual, `documented route ${route} is not mounted in the app`).toContain(route);
    }
    // Exact bijection — keeps the spec from silently drifting.
    expect(actual.length).toBe(documented.length);
  });
});

describe('auth boundary vs spec security model', () => {
  const publicRoutes = new Set([
    'GET /api/health',
    'POST /api/csp-report',
    'POST /api/livekit/exchange',
    'POST /api/livekit/preflight',
    'POST /api/livekit/worker-context',
    'POST /api/internal/assess/{sessionId}',
    // R1 worker routes are mounted before recruiter auth and carry their own
    // bearer/session fence, so their unauthenticated response is not the
    // recruiter middleware envelope checked below.
    'POST /api/internal/r1/context',
    'POST /api/internal/r1/usage',
    'POST /api/internal/r1/admin-log',
    'POST /api/internal/r1/attempt-outcome',
    // R1-REC worker recording routes: same pre-auth worker-bearer boundary as the R1 routes above.
    'POST /api/internal/r1/recording/prepare',
    'POST /api/internal/r1/recording/part-url',
    'POST /api/internal/r1/recording/object-url',
    'POST /api/internal/r1/recording/complete',
    // M044 S02: the integrity routes carry their own bearers (the watcher's, and the worker's for
    // /intervention) and answer 404 while R1_MEET_INTEGRITY is off, so their unauthenticated answer is
    // not the recruiter envelope.
    'POST /api/internal/r1/integrity/v1/bind',
    'POST /api/internal/r1/integrity/v1/candidate-map',
    'POST /api/internal/r1/integrity/v1/flags',
    'POST /api/internal/r1/integrity/v1/flags/end',
    'POST /api/internal/r1/integrity/v1/flags/after-check',
    'POST /api/internal/r1/integrity/v1/flags/still-url',
    'POST /api/internal/r1/integrity/v1/flags/still-done',
    'POST /api/internal/r1/integrity/v1/health',
    'GET /api/internal/r1/integrity/v1/live',
    'POST /api/internal/r1/integrity/v1/intervention',
    // Slice 1: same watcher bearer, and 404 while R1_LEXY_CAMERA_TRUTH or R1_MEET_INTEGRITY is off.
    'POST /api/internal/r1/integrity/v1/presence',
    // Lexy vision PR 3: same watcher bearer; 404 while R1_LEXY_CAMERA_TRUTH or R1_LEXY_FACE_EVERY_TIME is off.
    'POST /api/internal/r1/integrity/v1/presence/still-url',
    'POST /api/internal/r1/integrity/v1/presence/still-done',
    // Lexy vision bundle: the watcher bearer (note, still-url, still-done) or the worker bearer (look,
    // keep); 404 before authentication while R1_LEXY_VISION or R1_LEXY_CAMERA_TRUTH is off.
    'POST /api/internal/r1/integrity/v1/scene/note',
    'POST /api/internal/r1/integrity/v1/scene/look',
    'POST /api/internal/r1/integrity/v1/scene/keep',
    'POST /api/internal/r1/integrity/v1/scene/still-url',
    'POST /api/internal/r1/integrity/v1/scene/still-done',
    // Lexy vision (0219): the worker's utterance report, same worker bearer as /intervention, 404
    // while R1_MEET_INTEGRITY is off; its own prefix, so never the recruiter envelope either.
    'POST /api/internal/r1/integrity-utterances/v1/utterances',
    // Structured Lexy bots (S4): the worker's ledger post, same worker bearer as /context, mounted pre-auth.
    'POST /api/internal/r1/structured/ledger',
    // P4 internal phone-worker surface. Mounted pre-auth for exactly the same
    // reason as the scoring callback beside it: the trust boundary is the
    // constant-time WORKER_CONTEXT_SECRET comparison, not a recruiter session.
    // Both answer 401 `authentication_required` (the worker contract) rather
    // than the recruiter middleware's `authentication_error`, which is why
    // they belong here rather than in the general sweep.
    'POST /api/internal/phone/events',
    'POST /api/internal/phone/appointments',
    'POST /api/internal/phone/callbacks/propose',
    'POST /api/internal/phone/callbacks/confirm',
    // P4b, same surface and same boundary: the durable half of a screening.
    'POST /api/internal/phone/assessment/probe',
    'POST /api/internal/phone/assessment/consent-start',
    'POST /api/internal/phone/assessment/start',
    // 0070, same surface and same boundary: the read-only durable-consent probe.
    'POST /api/internal/phone/assessment/state',
    'POST /api/internal/phone/assessment/turn',
    // 0071, same surface and same boundary: the per-item transcript writer (X4).
    'POST /api/internal/phone/assessment/item-turn',
    // 0067, same surface and same boundary: the pre-consent (gate) transcript.
    'POST /api/internal/phone/assessment/gate-turns',
    'POST /api/internal/phone/assessment/complete',
    // 0045, same surface and same boundary: the attempt-lease renewal. Behind
    // the worker secret, not a recruiter session, so it answers the worker's
    // 401 `authentication_required` rather than the middleware's
    // `authentication_error`.
    'POST /api/internal/phone/attempt/heartbeat',
    // PR A, same surface and same boundary: the worker-inband recording twin of
    // the egress path. Both are mounted pre-auth behind WORKER_CONTEXT_SECRET,
    // so they answer the worker's 401 `authentication_required` rather than the
    // recruiter middleware's `authentication_error` — the property this
    // allowlist records. (On the default egress provider they 404, but the
    // auth middleware sits BEFORE the provider check, so an unauthenticated
    // request is refused 401 regardless of provider.)
    'POST /api/internal/phone/recording/prepare',
    'POST /api/internal/phone/recording/complete',
    // Same surface and same boundary: the worker's permanent-loss report that
    // latches a never-uploaded recording to failed (live 2026-09-03).
    'POST /api/internal/phone/recording/failed',
    // Finding H, same surface and same boundary: the standalone per-call
    // observability snapshot writer for non-completed exits.
    'POST /api/internal/phone/observability',
    // M065: the inbound call server's worker, the same worker bearer.
    'POST /api/internal/phone/inbound-server',
    // Answer-first ("bounce") readiness poll, same surface and same boundary:
    // the worker GETs it behind WORKER_CONTEXT_SECRET, answering the worker's
    // 401 `authentication_required` rather than the recruiter middleware's
    // `authentication_error`.
    'GET /api/internal/phone/attempt/{attemptId}/answered',
    // 0256, same boundary: the worker ends an inbound attempt that never became a conversation.
    'POST /api/internal/phone/attempt/{attemptId}/inbound-unbridged',
    // PR B, same surface and same boundary: the on-demand voice worker's
    // readiness ping. Mounted pre-auth behind WORKER_CONTEXT_SECRET, so it
    // answers the worker's 401 `authentication_required` rather than the
    // recruiter middleware's `authentication_error`. (When WORKER_ORCHESTRATION
    // is off it 404s, but the auth middleware sits BEFORE the flag check, so an
    // unauthenticated request is refused 401 regardless.)
    'POST /api/internal/voice-worker/ready',
    // PR B (browser, §2.3b B-i): the session-less machine-level readiness ping,
    // same worker-authenticated surface, same 401/404 boundary as /ready.
    'POST /api/internal/voice-worker/ready-machine',
    // Ashby webhook: HMAC-gated (not recruiter-authenticated), mounted pre-auth.
    'POST /api/integrations/ashby/webhook',
    // M034 S03 Recall webhooks: Svix-signature-gated (not recruiter-authenticated), mounted pre-auth;
    // they answer 200 `disabled` while R1 over Meet is dark, never the recruiter 401.
    'POST /api/integrations/recall/webhook',
    'POST /api/integrations/recall/realtime',
    // M050 (dark): the WhatsApp webhook. Mounted pre-auth; its trust boundary is Meta's
    // X-Hub-Signature-256 over the raw body (POST) and the verify token (GET). Dark it answers
    // 200 disabled (POST, no body read) or an empty 404 (GET), never the recruiter 401.
    'GET /api/integrations/whatsapp/webhook',
    'POST /api/integrations/whatsapp/webhook',
    // M042 part A (dark): the Ashby partner API. Mounted pre-auth; its trust boundary is the partner
    // key Ashby sends as Basic auth, and while ASHBY_PARTNER_ENABLED is off it answers an empty 404
    // having read nothing, never the recruiter 401: the router answers every path under its prefix.
    'POST /api/integrations/ashby-partner/assessment.list',
    'POST /api/integrations/ashby-partner/assessment.start',
    'POST /api/integrations/ashby-partner/assessment.cancel',
    // LiveKit phone webhook: JWT-gated (not recruiter-authenticated), mounted
    // pre-auth. Public at this EXACT method+path only; every other method or
    // path under the prefix falls through to the auth middleware.
    'POST /api/integrations/livekit-phone/webhook',
    // Plivo answer-first ("bounce") callbacks: Plivo-V3-signature-gated (not
    // recruiter-authenticated), mounted pre-auth. Disabled by default, so they
    // answer 503 `plivo_webhook_disabled` here rather than a recruiter 401 —
    // they never fall through to the recruiter middleware, which is exactly the
    // property this allowlist records.
    'POST /api/integrations/plivo/answer',
    'POST /api/integrations/plivo/dial-status',
    'POST /api/integrations/plivo/hangup',
    // M064 call-back line (dark): mounted pre-auth; its trust boundary is the secret path key
    // (constant-time over sha256 digests) plus, once a Plivo auth token is set, the V3 signature.
    // Disabled it answers 503 `plivo_callback_disabled`, and its own catch-all answers every other
    // path under the prefix with an empty 404, so it never falls through to the recruiter 401.
    'POST /api/integrations/plivo-callback/{key}/answer',
    'POST /api/integrations/plivo-callback/{key}/digits',
    'POST /api/integrations/plivo-callback/{key}/hangup',
    'POST /api/integrations/plivo-callback/{key}/inbound-dial-result',
    'POST /api/integrations/plivo-callback/{key}/inbound-go',
    'POST /api/livekit/grant/recording',
    // Phase 9 L4 exact public allowlist (method+path precise).
    'GET /api/status',
    'GET /api/candidate-consent/template',
    'POST /api/candidate-consent/status',
    'POST /api/candidate-consent/submit',
    'POST /api/appeals',
    // R1 candidate routes: public by exact method+path in lib/auth.ts, each
    // authenticating inline with the link token (or attempt token + nonce)
    // before any dependent read or write.
    'POST /api/r1/status',
    'POST /api/r1/consent-template',
    'POST /api/r1/consent',
    'POST /api/r1/consent/withdraw',
    'POST /api/r1/preflight',
    'POST /api/r1/attempts',
    'POST /api/r1/exchange',
    'POST /api/r1/ready',
    // M034 S05 (dark): the Meet bridge exchange authenticates inline with its single-use ticket.
    'POST /api/r1/meet/exchange',
    // The Meet tile health report authenticates inline with the same ticket (claimed only).
    'POST /api/r1/meet/tile-report',
    // M035 S06 (dark): Lexy's one public booking link. Public by exact method+path in lib/auth.ts;
    // no bearer or link token (the manage token rides in the body). While the public flag is off
    // the early boundary answers 503 booking_disabled before authentication, never the 401.
    'GET /api/r1/book/consent-template',
    'GET /api/r1/book/slots',
    'POST /api/r1/book',
    'POST /api/r1/book/manage',
    'POST /api/r1/book/manage/move',
    'POST /api/r1/book/manage/cancel',
    'POST /api/r1/book/manage/consent',
  ]);
  const grantAuthenticatedPattern = /^POST \/api\/livekit\/\{sessionId\}\/(recording|complete)$/;

  it('rejects unauthenticated requests on every non-public route with the middleware 401 contract', async () => {
    const app = createUnauthedApp();
    const routes = collectExpressRoutes(app);
    const failures: string[] = [];
    for (const route of routes) {
      if (publicRoutes.has(route)) continue;
      if (grantAuthenticatedPattern.test(route)) continue; // grant-authenticated inside route
      const [method, rawPath] = route.split(' ');
      const path = rawPath.replace(/\{[^}]+\}/g, UUID_1);
      let res: request.Response;
      if (method === 'GET') res = await request(app).get(path);
      else if (method === 'POST') res = await request(app).post(path).send({});
      else if (method === 'PUT') res = await request(app).put(path).send({});
      else res = await request(app).patch(path).send({});
      if (res.status !== 401 || res.body?.error?.type !== 'authentication_error') {
        failures.push(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('public routes are reachable without bearer auth', async () => {
    const app = createUnauthedApp();
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);

    const csp = await request(app)
      .post('/api/csp-report')
      .send({ 'csp-report': { 'document-uri': 'https://app.example/', 'violated-directive': 'script-src' } });
    expect(csp.status).toBe(204);

    // Phase 9 L4 public routes are reachable without bearer auth.
    const status = await request(app).get('/api/status');
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('ok');
    expect(status.body).not.toHaveProperty('model');
    expect(status.body).not.toHaveProperty('provider');

    const consentStatus = await request(app)
      .post('/api/candidate-consent/status')
      .send({ invite_token: 'a'.repeat(64) });
    expect(consentStatus.status).toBe(404); // unknown invite → stable fail, route reachable
    expect(consentStatus.body.error).toBe('invite_token_invalid_or_expired');

    const appealsSubmit = await request(app)
      .post('/api/appeals')
      .send({ appeal_grant_token: 'b'.repeat(64), category: 'scoring', description: 'x' });
    expect(appealsSubmit.status).toBe(404); // unknown grant → stable fail, route reachable
    expect(appealsSubmit.body.error).toBe('appeal_grant_invalid_or_expired');

    const exchange = await request(app)
      .post('/api/livekit/exchange')
      .send({ token: 'not-a-valid-token' });
    expect(exchange.status).toBe(400);

    const workerCtx = await request(app)
      .post('/api/livekit/worker-context')
      .set('Authorization', `Bearer ${process.env.WORKER_CONTEXT_SECRET}`)
      .send({ session_id: UUID_1, room_name: ROOM_NAME });
    expect(workerCtx.status).toBe(404); // session not found — proves public path + validation ran
  });

  it('does not weaken the RBAC assertion on admin-only screening routes', async () => {
    const app = createContractApp();
    // Screening router requires admin; a viewer must be denied.
    const viewerApp = createApp({
      nodeEnv: 'test',
      webOrigin: 'http://localhost:5173',
      authDeps: {
        getUser: mockAuthGetUser(
          { ...ADMIN, appRole: 'viewer', id: 'user-view-0000-0000-000000000002' },
          JWT_ADMIN,
        ),
      },
      auditSinkOverride: async () => {},
    });
    const res = await request(viewerApp)
      .post('/api/screening/start')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2 });
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe('authorization_error');
  });

  // Phase 9 L4 negative control: the public allowlist is exact method+path.
  // Near misses (same path, different method; same method, adjacent path)
  // must stay behind auth — 401 without a token, never silently public.
  it('near-miss methods/paths stay protected (exact allowlist, not prefix)', async () => {
    const app = createUnauthedApp();
    const nearMisses: Array<[string, string, unknown]> = [
      ['get', '/api/candidate-consent/status', undefined], // GET vs POST
      ['get', '/api/candidate-consent/submit', undefined],
      ['post', '/api/candidate-consent/template', {}], // POST vs GET
      ['post', '/api/candidate-consent/status/sub', {}], // prefix suffix
      ['get', '/api/status/sub', undefined],
      ['get', '/api/appeals', undefined], // GET list is recruiter
      ['post', '/api/appeals/grants', {}],
      ['post', '/api/appeals/extra', {}],
      ['get', '/api/me', undefined], // never public
      ['get', '/api/me/sub', undefined],
      ['get', '/api/admin/members', undefined],
      ['post', '/api/admin/maintenance', {}],
      ['get', '/api/notes', undefined],
      ['get', '/api/notes/rounds/' + UUID_1, undefined],
      ['get', '/api/notes/sessions/' + UUID_1, undefined],
      ['get', '/api/notifications', undefined],
      ['get', '/api/export/' + UUID_1 + '/csv', undefined],
      ['post', '/api/export/' + UUID_1 + '/report-audit', {}],
      // M035 S06: Lexy's booking link is public as its seven exact method+path pairs only.
      ['post', '/api/r1/book/slots', {}], // POST vs GET
      ['post', '/api/r1/book/consent-template', {}],
      ['get', '/api/r1/book', undefined], // GET vs POST
      ['get', '/api/r1/book/manage', undefined],
      ['get', '/api/r1/book/manage/cancel', undefined],
      ['post', '/api/r1/book/', {}], // trailing slash
      ['get', '/api/r1/book/slots/', undefined],
      ['post', '/api/r1/book/manage/move/extra', {}], // suffix
      ['post', '/api/r1/booking', {}],
      ['post', '/api/r1/BOOK', {}], // letter case
    ];
    const failures: string[] = [];
    for (const [method, path, body] of nearMisses) {
      let res: request.Response;
      if (method === 'get') res = await (request(app) as any).get(path);
      else res = await (request(app) as any).post(path).send(body ?? {});
      if (res.status !== 401 || res.body?.error?.type !== 'authentication_error') {
        failures.push(`${method.toUpperCase()} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('live handler shapes match documented schemas', () => {
  it('GET /api/health', async () => {
    const app = createUnauthedApp();
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'HealthResponse', spec)).toEqual([]);
  });

  it('GET /api/roles → RoleListItem[] (Role + has_ashby_mapping)', async () => {
    configureTables({
      roles: ok([mockRole]),
      ashby_job_mappings: ok([{ role_id: mockRole.id, status: 'enabled' }]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/roles').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].has_ashby_mapping).toBe(true);
    expect(validateNamed(res.body[0], 'RoleListItem', spec)).toEqual([]);
    // The flag is REQUIRED on the list item: a row without it must not validate.
    const { has_ashby_mapping: _flag, ...withoutFlag } = res.body[0];
    expect(validateNamed(withoutFlag, 'RoleListItem', spec)).not.toEqual([]);
    expect(res.body[0].ashby_mapping_statuses).toEqual(['enabled']);
    const { ashby_mapping_statuses: _statuses, ...withoutStatuses } = res.body[0];
    expect(validateNamed(withoutStatuses, 'RoleListItem', spec)).not.toEqual([]);
  });

  it('GET /api/roles/{id} → Role', async () => {
    configureTables({ roles: ok(mockRole) });
    const app = createContractApp();
    const res = await request(app).get(`/api/roles/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'Role', spec)).toEqual([]);
  });

  it('POST /api/roles → 201 Role', async () => {
    configureTables({ roles: ok(mockRole) });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/roles')
      .set('Authorization', AUTH_HEADER)
      .send({ title: 'Software Engineer', required_skills: ['TS'] });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'Role', spec)).toEqual([]);
  });

  it('PUT /api/roles/{id} → Role', async () => {
    configureTables({ roles: ok({ ...mockRole, title: 'Updated' }) });
    const app = createContractApp();
    const res = await request(app)
      .put(`/api/roles/${UUID_1}`)
      .set('Authorization', AUTH_HEADER)
      .send({ title: 'Updated' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'Role', spec)).toEqual([]);
  });

  it('GET /api/candidates → CandidateListItem[]', async () => {
    configureTables({ candidates: ok([mockCandidateListItem]) });
    const app = createContractApp();
    const res = await request(app).get('/api/candidates').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(validateNamed(res.body[0], 'CandidateListItem', spec)).toEqual([]);
    // ashby_job_status is OPTIONAL (omitted when the status could not be computed) and nullable.
    expect(res.body[0].ashby_job_status).toBeNull();
    const { ashby_job_status: _status, ...withoutStatus } = res.body[0];
    expect(validateNamed(withoutStatus, 'CandidateListItem', spec)).toEqual([]);
    expect(validateNamed({ ...res.body[0], ashby_job_status: 'paused' }, 'CandidateListItem', spec)).toEqual([]);
    expect(validateNamed({ ...res.body[0], ashby_job_status: 'bogus' }, 'CandidateListItem', spec)).not.toEqual([]);
    // ashby_job_id rides with it: nullable, optional, a uuid.
    expect(res.body[0].ashby_job_id).toBeNull();
    const { ashby_job_status: _s, ashby_job_id: _j, ...withoutJob } = res.body[0];
    expect(validateNamed(withoutJob, 'CandidateListItem', spec)).toEqual([]);
    expect(validateNamed({ ...res.body[0], ashby_job_status: 'paused', ashby_job_id: UUID_1 }, 'CandidateListItem', spec)).toEqual([]);
    expect(validateNamed({ ...res.body[0], ashby_job_id: 7 }, 'CandidateListItem', spec)).not.toEqual([]);
  });

  it('GET /api/bot-knowledge/overview → armed false when WHATSAPP_KNOWLEDGE_ENABLED is "false" (M057)', async () => {
    const before = process.env.WHATSAPP_KNOWLEDGE_ENABLED;
    process.env.WHATSAPP_KNOWLEDGE_ENABLED = 'false';
    try {
      const app = createContractApp();
      const res = await request(app).get('/api/bot-knowledge/overview').set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ armed: false });
      const op = ((spec.paths as YMap)['/api/bot-knowledge/overview'] as YMap).get as YMap;
      const schema = ((((op.responses as YMap)['200'] as YMap).content as YMap)['application/json'] as YMap).schema as YMap;
      expect(validateSchema(res.body, schema, spec)).toEqual([]);
      // additionalProperties:false: anything else in the answer is a contract break.
      expect(validateSchema({ armed: false, items: [] }, schema, spec)).not.toEqual([]);
      // Every other route of the area is closed while the arm is off.
      const closed = await request(app).get('/api/bot-knowledge/items').set('Authorization', AUTH_HEADER);
      expect([closed.status, closed.body]).toEqual([503, { error: 'not_armed' }]);
    } finally {
      if (before === undefined) delete process.env.WHATSAPP_KNOWLEDGE_ENABLED;
      else process.env.WHATSAPP_KNOWLEDGE_ENABLED = before;
    }
  });

  it('GET /api/candidates/ashby-jobs → CandidateAshbyJobList (four fields, nothing else)', async () => {
    configureTables({
      ashby_job_mappings: ok([
        { id: UUID_1, label: '  Program Advisor - Example  ', status: 'paused', role_id: mockRole.id },
        { id: UUID_2, label: null, status: 'enabled', role_id: null },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/candidates/ashby-jobs').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateNamed(res.body, 'CandidateAshbyJobList', spec)).toEqual([]);
    expect(res.body.jobs).toEqual([
      { id: UUID_1, name: 'Program Advisor - Example', status: 'paused', role_id: mockRole.id },
      { id: UUID_2, name: null, status: 'enabled', role_id: null },
    ]);
    // additionalProperties:false: an extra field (an Ashby external id, an owner) is a contract break.
    expect(validateNamed({ jobs: [{ ...res.body.jobs[0], external_job_id: 'x' }] }, 'CandidateAshbyJobList', spec)).not.toEqual([]);
    expect(validateNamed({ jobs: [{ ...res.body.jobs[0], status: 'archived' }] }, 'CandidateAshbyJobList', spec)).not.toEqual([]);
  });

  it('0183 rubric filter: CandidateAshbyJob.rubric_metrics and CandidateListItem.rubric are documented exactly', () => {
    const def = (n: number) => n.toString(16).padStart(12, '0');
    const metric = { key: 'communication', name: 'Communication', weight_pct: 50, retired: false, def: def(1) };
    const job = { id: UUID_1, name: 'Program Advisor - Example', status: 'enabled', role_id: mockRole.id, rubric_metrics: [metric] };
    expect(validateNamed({ jobs: [job, { ...job, id: UUID_2, role_id: null, rubric_metrics: [] }] }, 'CandidateAshbyJobList', spec)).toEqual([]);
    // Metric facts only: an instruction or rubric text is a contract break.
    expect(validateNamed({ jobs: [{ ...job, rubric_metrics: [{ ...metric, instruction: 'x' }] }] }, 'CandidateAshbyJobList', spec)).not.toEqual([]);
    expect(validateNamed({ jobs: [{ ...job, rubric_metrics: [{ ...metric, retired: 'no' }] }] }, 'CandidateAshbyJobList', spec)).not.toEqual([]);
    const { def: _d, ...withoutDef } = metric;
    expect(validateNamed({ jobs: [{ ...job, rubric_metrics: [withoutDef] }] }, 'CandidateAshbyJobList', spec)).not.toEqual([]);
    const rubric = { role_id: mockRole.id, ratings: { communication: [4, def(1)], stability: [null, def(2)] } };
    expect(validateNamed(rubric, 'CandidateRubric', spec)).toEqual([]);
    expect(validateNamed({ ...rubric, role_id: 'not-a-uuid' }, 'CandidateRubric', spec)).not.toEqual([]);
    expect(validateNamed({ ...rubric, extra: 1 }, 'CandidateRubric', spec)).not.toEqual([]);
    expect(validateNamed({ role_id: mockRole.id }, 'CandidateRubric', spec)).not.toEqual([]);
  });

  it('0198 TA decision: CandidateListItem.ta_decision is documented exactly', () => {
    const row = { ...mockCandidateListItem, resume_review: null, dial_count: 0, phone_state: null, phone_state_reason: null, last_dialed_at: null };
    for (const ta of ['accepted', 'rejected', 'pending', null]) {
      expect(validateNamed({ ...row, ta_decision: ta }, 'CandidateListItem', spec), String(ta)).toEqual([]);
    }
    // Absent is valid too (switch off, or the decisions could not be read).
    expect(validateNamed(row, 'CandidateListItem', spec)).toEqual([]);
    // A value outside the three is a contract break (an archive reason, a stage name, free text).
    expect(validateNamed({ ...row, ta_decision: 'archived' }, 'CandidateListItem', spec)).not.toEqual([]);
    expect(validateNamed({ ...row, ta_decision: 'untracked' }, 'CandidateListItem', spec)).not.toEqual([]);
  });

  it('0198 TA decision: the facets answer\'s ta_decision group is documented exactly (GET and POST)', () => {
    const counts = { accepted: 2, rejected: 1, pending: 3, untracked: 1 };
    const zero = { accepted: 0, rejected: 0, pending: 0, untracked: 0 };
    const group = { advance: counts, hold: zero, reject: { ...counts, untracked: 0 } };
    for (const method of ['get', 'post']) {
      const op = ((spec.paths as YMap)['/api/candidates/facets'] as YMap)[method] as YMap;
      const schema = ((((op.responses as YMap)['200'] as YMap).content as YMap)['application/json'] as YMap).schema as YMap;
      // The shape itself: three recommendation keys, each an object of the four counts. A mis-indented
      // block (keys repeated in one map, the last one winning) fails here even where it parses.
      const ta = (schema.properties as YMap).ta_decision as YMap;
      expect(Object.keys(ta.properties as YMap), method).toEqual(['advance', 'hold', 'reject']);
      for (const rec of ['advance', 'hold', 'reject']) {
        const s = (ta.properties as YMap)[rec] as YMap;
        expect(s.type, `${method} ${rec}`).toBe('object');
        expect(s.additionalProperties, `${method} ${rec}`).toBe(false);
        expect(s.required, `${method} ${rec}`).toEqual(['accepted', 'rejected', 'pending', 'untracked']);
        expect(Object.keys(s.properties as YMap), `${method} ${rec}`).toEqual(['accepted', 'rejected', 'pending', 'untracked']);
      }
      // A facets answer carrying the group validates; anything else in it is a contract break.
      const answer = { total: 7, recommendation: { advance: 7, hold: 0, reject: 4 }, ta_decision: group };
      expect(validateSchema(answer, schema, spec), method).toEqual([]);
      const { untracked: _u, ...three } = counts;
      for (const bad of [
        { ...group, hold: undefined },
        { ...group, maybe: zero },
        { ...group, advance: three },
        { ...group, advance: { ...counts, archived: 1 } },
        { ...group, advance: { ...counts, accepted: '2' } },
        // (`minimum: 0` is documented; this suite's validator checks types, not bounds.)
        { ...group, advance: { ...counts, pending: 1.5 } },
      ]) {
        const g = JSON.parse(JSON.stringify(bad));
        expect(validateSchema({ ...answer, ta_decision: g }, schema, spec), `${method} ${JSON.stringify(g)}`).not.toEqual([]);
      }
    }
  });

  it('GET /api/candidates → CandidateListItem[] with phone progress (dialled, never engaged, unknown)', async () => {
    // Phone progress is read only while phone screening is on.
    vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
    configureTables({
      candidates: ok([
        mockCandidateListItem,
        { ...mockCandidateListItem, id: UUID_1, status: 'queued' },
      ]),
      phone_engagements: ok([
        {
          candidate_id: UUID_2, cycle_number: 1, created_at: T_2026,
          state: 'abandoned_no_answer', state_reason: 'no_answer_budget_exhausted',
          phone_call_attempts: [
            { state: 'ended', abandon_reason: null, outcome_class: 'no_answer', admitted_at: T_2026 },
            { state: 'abandoned', abandon_reason: 'infra_deferred', outcome_class: null, admitted_at: T_2026 },
          ],
        },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/candidates').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ dial_count: 1, phone_state: 'abandoned_no_answer', phone_state_reason: 'no_answer_budget_exhausted' });
    expect(res.body[1]).toMatchObject({ dial_count: 0, phone_state: null, phone_state_reason: null, last_dialed_at: null });
    for (const row of res.body) expect(validateNamed(row, 'CandidateListItem', spec)).toEqual([]);

    // Unknown (read failed): every phone field null, still valid.
    configureTables({
      candidates: ok([{ ...mockCandidateListItem, id: UUID_3 }]),
      phone_engagements: { data: null, error: { message: 'boom' } },
    });
    const failed = await request(app).get('/api/candidates').set('Authorization', AUTH_HEADER);
    expect(failed.status).toBe(200);
    expect(failed.body[0].dial_count).toBeNull();
    expect(validateNamed(failed.body[0], 'CandidateListItem', spec)).toEqual([]);

    // A value outside the documented enums would fail the contract — the
    // route projects state and reason so this can never be emitted.
    expect(validateNamed({ ...res.body[0], phone_state_reason: 'free text' }, 'CandidateListItem', spec)).not.toEqual([]);
    expect(validateNamed({ ...res.body[0], phone_state: 'on_hold' }, 'CandidateListItem', spec)).not.toEqual([]);
    const { dial_count: _omitted, ...withoutDialCount } = res.body[0];
    expect(validateNamed(withoutDialCount, 'CandidateListItem', spec)).not.toEqual([]);
  });

  it('GET /api/candidates/{id} → CandidateDetail with phone progress on the candidate', async () => {
    vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
    configureTables({
      candidates: ok(mockCandidateRow),
      call_sessions: ok([mockSessionRow]),
      assessments: ok([mockAssessmentRecord]),
      phone_engagements: ok([
        {
          candidate_id: mockCandidateRow.id, cycle_number: 2, created_at: T_2026,
          state: 'awaiting_retry', state_reason: 'window_closed',
          phone_call_attempts: [
            { state: 'abandoned', abandon_reason: null, outcome_class: null, admitted_at: T_2026 },
          ],
        },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/candidates/${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.candidate).toMatchObject({ dial_count: 1, phone_state: 'awaiting_retry', phone_state_reason: 'window_closed' });
    expect(validateResponseBody(res.body, 'CandidateDetail', spec)).toEqual([]);
  });

  it('GET /api/candidates/{id} → CandidateDetail', async () => {
    configureTables({
      candidates: ok(mockCandidateRow),
      call_sessions: ok([mockSessionRow]),
      assessments: ok([mockAssessmentRecord]),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/candidates/${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'CandidateDetail', spec)).toEqual([]);
  });

  it('GET /api/candidates/{id}/ashby-workflow → AshbyCandidateWorkflowResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2 }),
      ashby_application_links: ok([
        {
          lifecycle: 'writeback_pending',
          terminal_state: null,
          session_id: UUID_1,
          updated_at: T_2026,
          ashby_resume_ingestions: [{ state: 'ready' }],
          ashby_operations: [
            { operation_type: 'invite_delivery', state: 'succeeded', error_code: null, updated_at: T_2026 },
            { operation_type: 'scorecard_write', state: 'failed', error_code: 'provider_5xx', updated_at: T_2026 },
            // stage_move is filtered out by the projection, never documented.
            { operation_type: 'stage_move', state: 'pending', error_code: null, updated_at: T_2026 },
          ],
        },
      ]),
      call_sessions: ok({ status: 'completed' }),
    });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/candidates/${UUID_2}/ashby-workflow`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AshbyCandidateWorkflowResponse', spec)).toEqual([]);
    expect(res.body.workflow.operations.map((o: { type: string }) => o.type)).toEqual([
      'invite_delivery',
      'scorecard_write',
    ]);
  });

  it('GET /api/candidates/{id}/ashby-workflow → workflow:null for a non-Ashby candidate', async () => {
    configureTables({ candidates: ok({ id: UUID_2 }), ashby_application_links: ok([]) });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/candidates/${UUID_2}/ashby-workflow`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.workflow).toBeNull();
    expect(validateResponseBody(res.body, 'AshbyCandidateWorkflowResponse', spec)).toEqual([]);
  });

  it('GET /api/integrations/ashby/review/{applicationLinkId}/workflow → AshbyCandidateWorkflowResponse', async () => {
    // The link lookup (maybeSingle) and the workflow read (list) hit the same
    // table in that order, so the fixture is call-index driven.
    configureTables({
      ashby_application_links: (call: number) =>
        call === 0
          ? ok({ candidate_id: UUID_2 })
          : ok([
              {
                lifecycle: 'ready',
                terminal_state: null,
                session_id: null,
                updated_at: T_2026,
                ashby_resume_ingestions: [{ state: 'scanning' }],
                ashby_operations: [],
              },
            ]),
      candidates: ok({ id: UUID_2 }),
    });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/integrations/ashby/review/${UUID_1}/workflow`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AshbyCandidateWorkflowResponse', spec)).toEqual([]);
    expect(res.body.workflow.sessionStatus).toBeNull();
  });

  it('POST /api/resumes → 201 ResumeUploadResponse', async () => {
    // The resumes route runs runClaudeJSON as the resume LLM parser; give it
    // a resume-shaped result for this test only (screening tests use the
    // default BotReply shape).
    const { runClaudeJSON } = await import('../lib/claude.js');
    vi.mocked(runClaudeJSON).mockResolvedValue({
      name: 'Alice Example',
      email: 'alice@example.com',
      phone: '+919876543210',
      skills: ['TypeScript'],
      experience_years: 8,
      current_role: 'Staff Engineer',
      summary: 'Senior engineer',
    });
    configureTables({
      resumes: ok(mockResumeRow),
      candidates: ok(mockCandidateRow),
      consent_records: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/resumes')
      .set('Authorization', AUTH_HEADER)
      .field('role_id', UUID_1)
      .attach('file', Buffer.from('Alice Example\nSenior Software Engineer with 8 years of TypeScript experience.'), 'alice-resume.txt');
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'ResumeUploadResponse', spec)).toEqual([]);
    expect(res.body.phone).toMatchObject({ valid: true });
  });

  it('POST /api/screening/start → 201 StartScreeningResponse', async () => {
    configureTables({
      candidates: ok({ ...mockCandidateRow, id: UUID_2, role_id: UUID_1, skills: ['TS'], parsed: { summary: 'x' } }),
      roles: ok(mockRole),
      call_sessions: (n: number) => (n === 0 ? ok(mockSessionRow) : ok([{ id: mockSessionRow.id }])),
      transcript_turns: ok([]),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/screening/start')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2 });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'StartScreeningResponse', spec)).toEqual([]);
  });

  it('POST /api/screening/{id}/turn → ScreeningTurnResponse', async () => {
    // The resumes test above swaps runClaudeJSON to a resume-shaped result;
    // restore the BotReply shape this route depends on.
    const { runClaudeJSON } = await import('../lib/claude.js');
    vi.mocked(runClaudeJSON).mockResolvedValue({ message: 'Hello from mocked brain', done: false });
    configureTables({
      call_sessions: ok({ id: UUID_1, candidate_id: UUID_2, status: 'in_progress' }),
      candidates: ok({ ...mockCandidateRow, id: UUID_2, role_id: UUID_1, skills: ['TS'], parsed: { summary: 'x' } }),
      roles: ok(mockRole),
      transcript_turns: ok([]),
    });
    const selects = recordSelects('transcript_turns');
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/screening/${UUID_1}/turn`)
      .set('Authorization', AUTH_HEADER)
      .send({ text: 'I have led teams before.' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ScreeningTurnResponse', spec)).toEqual([]);
    expect(res.body.done).toBe(false);
    expect(res.body.assessment).toBeNull();
    // 0136: this path feeds the model and keeps its old read, with no R1 column.
    expect(selects).toEqual(['speaker,text,turn_started_at_ms,is_gate']);
  });

  it('POST /api/screening/{id}/turn stops when the turns cannot be read, before it numbers a turn', async () => {
    const { runClaudeJSON } = await import('../lib/claude.js');
    vi.mocked(runClaudeJSON).mockClear();
    const inserted: unknown[] = [];
    configureTables({
      call_sessions: ok({ id: UUID_1, candidate_id: UUID_2, status: 'in_progress' }),
      candidates: ok({ ...mockCandidateRow, id: UUID_2, role_id: UUID_1, skills: ['TS'], parsed: { summary: 'x' } }),
      roles: ok(mockRole),
      // Only the read fails: a later write would succeed, so going on would number the turn 0.
      transcript_turns: (call: number) => {
        if (call > 0) inserted.push(call);
        return call === 0 ? TURNS_READ_FAILED : ok(null);
      },
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/screening/${UUID_1}/turn`)
      .set('Authorization', AUTH_HEADER)
      .send({ text: 'I have led teams before.' });
    expect(res.status).toBe(500);
    expect(inserted).toEqual([]);
    expect(runClaudeJSON).not.toHaveBeenCalled();
  });

  it('GET /api/screening/{id} → ScreeningSessionDetail', async () => {
    configureTables({
      call_sessions: ok(mockSessionRow),
      transcript_turns: ok(mockTranscriptTurns),
      assessments: ok(mockAssessmentRecord),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/screening/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ScreeningSessionDetail', spec)).toEqual([]);
  });

  it('GET /api/screening/{id} carries each turn\'s own start (M013 S02 T08a), validated', async () => {
    // A worker in-band phone session: no session egress anchor, so every
    // start_offset_sec is null, but the turns still carry their own start
    // so the Review tab can place them on a leg's recording.
    configureTables({
      call_sessions: ok({ ...mockSessionRow, recording_egress_started_at_ms: null }),
      transcript_turns: ok([
        { speaker: 'bot', text: 'Hello.', turn_started_at_ms: 1700000005000, is_gate: true },
        { speaker: 'candidate', text: 'Hi.', turn_started_at_ms: '1700000007250', is_gate: false },
        { speaker: 'bot', text: 'Legacy row.', turn_started_at_ms: null, is_gate: false },
        { speaker: 'bot', text: 'Bad row.', turn_started_at_ms: 1.5, is_gate: false },
      ]),
      assessments: ok(mockAssessmentRecord),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/screening/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ScreeningSessionDetail', spec)).toEqual([]);
    expect(res.body.transcript.map((t: { started_at_ms: unknown }) => t.started_at_ms)).toEqual([
      1700000005000,
      1700000007250,
      null,
      null,
    ]);
    expect(res.body.transcript.every((t: { start_offset_sec: unknown }) => t.start_offset_sec === null)).toBe(true);
  });

  it('GET /api/screening/{id} carries the 0136 R1 turn facts a row holds, and only those', async () => {
    configureTables({
      call_sessions: ok({ ...mockSessionRow, recording_egress_started_at_ms: null }),
      transcript_turns: ok([
        {
          speaker: 'bot', text: 'New AI row.', turn_started_at_ms: 1700000005000, is_gate: false,
          turn_ended_at_ms: 1700000007500, ai_voice: 'learner', ai_played_ms: 2300,
        },
        {
          speaker: 'candidate', text: 'New candidate row.', turn_started_at_ms: 1700000008000, is_gate: false,
          turn_ended_at_ms: '1700000009000', ai_voice: null, ai_played_ms: null,
        },
      ]),
      assessments: ok(mockAssessmentRecord),
    });
    const selects = recordSelects('transcript_turns');
    const app = createContractApp();
    const res = await request(app).get(`/api/screening/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ScreeningSessionDetail', spec)).toEqual([]);
    expect(res.body.transcript).toEqual([
      {
        speaker: 'bot', text: 'New AI row.', start_offset_sec: null, is_gate: false,
        started_at_ms: 1700000005000, ended_at_ms: 1700000007500, ai_voice: 'learner', ai_played_ms: 2300,
      },
      {
        speaker: 'candidate', text: 'New candidate row.', start_offset_sec: null, is_gate: false,
        started_at_ms: 1700000008000, ended_at_ms: 1700000009000,
      },
    ]);
    // The fake returns the same rows whatever is selected, so the read itself is pinned here.
    expect(selects).toHaveLength(1);
    expect(selects[0].split(',')).toEqual([
      'speaker', 'text', 'turn_started_at_ms', 'is_gate', 'turn_ended_at_ms', 'ai_voice', 'ai_played_ms',
    ]);
  });

  it('GET /api/screening/{id} reports a failed turns read, never an empty transcript', async () => {
    configureTables({
      call_sessions: ok({ ...mockSessionRow, recording_egress_started_at_ms: null }),
      transcript_turns: TURNS_READ_FAILED,
      assessments: ok(mockAssessmentRecord),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/screening/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(500);
    expect(validateResponseBody(res.body, 'ErrorBody', spec)).toEqual([]);
    expect(res.body).not.toHaveProperty('transcript');
    expect(JSON.stringify(res.body)).not.toContain('turn_ended_at_ms');
  });

  it('GET /api/screening/{id} keeps the exact old shape for a turn with no end: phone, older R1, untimed', async () => {
    const oldShape = {
      speaker: 'bot', text: 'No end.', start_offset_sec: null, is_gate: false, started_at_ms: 1700000005000,
    };
    configureTables({
      call_sessions: ok({ ...mockSessionRow, recording_egress_started_at_ms: null }),
      transcript_turns: ok([
        // A phone row or an older R1 row: the 0136 columns are NULL.
        {
          speaker: 'bot', text: 'No end.', turn_started_at_ms: 1700000005000, is_gate: false,
          turn_ended_at_ms: null, ai_voice: null, ai_played_ms: null,
        },
        // Nothing the columns' CHECKs would refuse is passed on, whatever a row holds.
        {
          speaker: 'bot', text: 'No end.', turn_started_at_ms: 1700000005000, is_gate: false,
          turn_ended_at_ms: 1.5, ai_voice: 'christy', ai_played_ms: -1,
        },
      ]),
      assessments: ok(mockAssessmentRecord),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/screening/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ScreeningSessionDetail', spec)).toEqual([]);
    expect(res.body.transcript).toEqual([oldShape, oldShape]);
  });

  it('POST /api/assess/{sessionId} → Assessment (injected runner)', async () => {
    injectAssessmentRunner(async () => mockAssessmentCamel);
    const app = createContractApp();
    const res = await request(app).post(`/api/assess/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'Assessment', spec)).toEqual([]);
  });

  it('POST /api/internal/assess/{sessionId} requires the worker credential', async () => {
    injectAssessmentRunner(async () => mockAssessmentCamel);
    const app = createContractApp();
    await request(app).post(`/api/internal/assess/${UUID_1}`).expect(401);
    await request(app)
      .post(`/api/internal/assess/${UUID_1}`)
      .set('Authorization', 'Bearer wrong-worker-secret-0123456789abcdef')
      .expect(403);
  });

  it('POST /api/internal/assess/{sessionId} scores with the worker credential', async () => {
    injectAssessmentRunner(async () => mockAssessmentCamel);
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/internal/assess/${UUID_1}`)
      .set('Authorization', `Bearer ${process.env.WORKER_CONTEXT_SECRET}`);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'Assessment', spec)).toEqual([]);
  });

  it('POST /api/livekit/start → 201 LiveKitStartResponse', async () => {
    configureTables({
      candidates: ok({ ...mockCandidateRow, id: UUID_2, role_id: UUID_1, owner_id: null }),
      call_sessions: (n: number) => (n === 0 ? ok(mockSessionRow) : ok([{ id: mockSessionRow.id }])),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/livekit/start')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2 });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'LiveKitStartResponse', spec)).toEqual([]);
    expect(res.body.url).toBeTruthy();
  });

  it('POST /api/livekit/{sessionId}/recording → RecordingUploadResponse (grant-authenticated)', async () => {
    // Synthetic minimal WebM fixture: valid EBML magic bytes only (no real media).
    const webmBytes = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.from('webm-bytes'),
    ]);
    configureTables({
      candidate_access_grants: ok({
        candidate_id: UUID_2,
        session_id: UUID_1,
        room_name: ROOM_NAME,
        expires_at: '2099-01-01T00:00:00.000Z',
        consumed_at: null,
        revoked_at: null,
      }),
      call_sessions: ok([{ id: UUID_1 }]),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/livekit/${UUID_1}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBytes, { filename: 'session.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'RecordingUploadResponse', spec)).toEqual([]);
    expect(res.body.object_key).toContain(UUID_1);
  });

  it('POST /api/livekit/worker-context → WorkerContextResponse', async () => {
    configureTables({
      call_sessions: ok({
        id: UUID_1,
        candidate_id: UUID_2,
        role_id: UUID_1,
        status: 'waiting',
        external_call_id: ROOM_NAME,
      }),
      candidates: ok({ name: 'Alice Example' }),
    });
    const app = createUnauthedApp();
    const res = await request(app)
      .post('/api/livekit/worker-context')
      .set('Authorization', `Bearer ${process.env.WORKER_CONTEXT_SECRET}`)
      .send({ session_id: UUID_1, room_name: ROOM_NAME });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'WorkerContextResponse', spec)).toEqual([]);
  });

  it('POST /api/livekit/invite → 201 InviteCreateResponse', async () => {
    configureTables({
      call_sessions: ok({
        id: UUID_1,
        candidate_id: UUID_2,
        status: 'waiting',
        external_call_id: ROOM_NAME,
        owner_id: ADMIN.id,
      }),
      candidate_invites: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/livekit/invite')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, session_id: UUID_1 });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'InviteCreateResponse', spec)).toEqual([]);
    expect(res.body.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('POST /api/livekit/exchange → InviteExchangeResponse', async () => {
    configureTables({
      candidate_invites: (n: number) =>
        n === 0
          ? ok({
              id: UUID_3,
              candidate_id: UUID_2,
              session_id: UUID_1,
              expires_at: '2099-01-01T00:00:00.000Z',
              consumed_at: null,
              revoked_at: null,
            })
          : ok([{ id: UUID_3 }]),
      // Phase 9 L4 consent gate: system_config (maintenance off), latest
      // consent record (granted, all required types), active template.
      system_config: ok(null),
      consent_records: ok({ status: 'granted', consents: ['ai_interview', 'recording', 'purpose', 'data_processing', 'retention', 'rights'], expires_at: null }),
      consent_templates: ok({ version: '1.0', required_consents: ['ai_interview', 'recording', 'purpose', 'data_processing', 'retention', 'rights'] }),
      call_sessions: ok({ id: UUID_1, external_call_id: ROOM_NAME, status: 'waiting' }),
      candidate_access_grants: ok({ data: null, error: null }),
    });
    const app = createUnauthedApp();
    const res = await request(app)
      .post('/api/livekit/exchange')
      .send({ token: GRANT_TOKEN });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'InviteExchangeResponse', spec)).toEqual([]);
  });

  it('POST /api/livekit/grant/recording → RecordingGrantResponse (route-shadow fixed, C-2)', async () => {
    // C-2: grant is registered before /:sessionId/recording, so the literal
    // "grant" segment is no longer captured by the UUID path-param route.
    // A valid grant bound to a healthy session yields the real 200 {url}.
    configureTables({
      call_sessions: ok({
        id: UUID_1,
        recording_object_key: `${UUID_1}.webm`,
        recording_deleted_at: null,
        recording_quarantined: false,
        recording_revoked_at: null,
      }),
      candidate_access_grants: ok({
        candidate_id: UUID_2,
        session_id: UUID_1,
        room_name: ROOM_NAME,
        expires_at: '2099-01-01T00:00:00.000Z',
        consumed_at: null,
        revoked_at: null,
      }),
    });
    const app = createUnauthedApp();
    const res = await request(app)
      .post('/api/livekit/grant/recording')
      .send({ grant_token: GRANT_TOKEN, session_id: UUID_1 });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'RecordingGrantResponse', spec)).toEqual([]);
    expect(res.body.url).toBeTruthy();
  });

  it('GET /api/recordings/{sessionId}/download → RecordingDownloadResponse', async () => {
    configureTables({
      call_sessions: ok({ owner_id: ADMIN.id, recording_object_key: `${UUID_1}.webm` }),
    });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/recordings/${UUID_1}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'RecordingDownloadResponse', spec)).toEqual([]);
  });

  it('POST /api/recordings/{sessionId}/revoke → RecordingRevokeResponse (admin)', async () => {
    configureTables({
      call_sessions: ok({ id: UUID_1, recording_revoked_at: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/recordings/${UUID_1}/revoke`)
      .set('Authorization', AUTH_HEADER)
      .send({ reason: 'contract shape' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'RecordingRevokeResponse', spec)).toEqual([]);
    expect(res.body).toMatchObject({ ok: true, status: 'revoked' });
  });

  it('POST /api/dsar → 201 DSAREnvelope', async () => {
    configureTables({
      data_subject_requests: ok(mockDsarRow),
      governance_audit: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/dsar')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, request_type: 'export' });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'DSAREnvelope', spec)).toEqual([]);
  });

  it('GET /api/dsar/{dsarId} → DSAREnvelope', async () => {
    configureTables({ data_subject_requests: ok(mockDsarRow) });
    const app = createContractApp();
    const res = await request(app).get(`/api/dsar/${UUID_3}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'DSAREnvelope', spec)).toEqual([]);
  });

  it('GET /api/dsar/candidate/{candidateId} → DSARListEnvelope', async () => {
    configureTables({ data_subject_requests: ok([mockDsarRow]) });
    const app = createContractApp();
    const res = await request(app).get(`/api/dsar/candidate/${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'DSARListEnvelope', spec)).toEqual([]);
  });

  it('POST /api/dsar/{dsarId}/fulfill → DSAREnvelope', async () => {
    configureTables({
      data_subject_requests: ok({ ...mockDsarRow, request_status: 'fulfilled' }),
      governance_audit: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/dsar/${UUID_3}/fulfill`)
      .set('Authorization', AUTH_HEADER)
      .send({ status: 'fulfilled' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'DSAREnvelope', spec)).toEqual([]);
  });

  it('POST /api/dsar/{dsarId}/export → DSARExportEnvelope', async () => {
    configureTables({
      data_subject_requests: ok({ ...mockDsarRow, request_type: 'export', request_status: 'fulfilled' }),
      candidates: ok(mockCandidateRow),
      call_sessions: ok([mockSessionRow]),
      assessments: ok([mockAssessmentRecord]),
      transcript_turns: ok([]),
      resumes: ok([]),
      governance_audit: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/dsar/${UUID_3}/export`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'DSARExportEnvelope', spec)).toEqual([]);
    expect(res.body.data.recordingDataIncluded).toBe(false); // job_application consent boundary
  });

  it('POST /api/dsar/{dsarId}/delete → DSARDeleteEnvelope', async () => {
    configureTables({
      data_subject_requests: ok({ ...mockDsarRow, request_type: 'delete' }),
      legal_holds: ok([]),
      call_sessions: ok([]),
      transcript_turns: ok([]),
      assessments: ok([]),
      candidate_invites: ok([]),
      resumes: ok([]),
      candidates: ok({ resume_id: null }),
      phone_engagements: ok([]),
      phone_number_verifications: ok([]),
      phone_rescreen_requests: ok([]),
      phone_test_gates: ok([]),
      reconciliation_log: ok([]),
      erasure_exceptions: ok([]),
      // R71 (0203): the erasure reads the person's Ashby candidate ids for the Ask Hiku change log.
      ashby_application_links: ok([]),
      governance_audit: ok({ data: null, error: null }),
    });
    // 0140: the erasure lists the person's Ashby links before the candidate row goes (fails closed otherwise);
    // 0203: then blanks the person in the Ask Hiku change log (fails closed too).
    mockRpc.mockImplementation((fn: string) => Promise.resolve(fn === 'mark_ashby_application_links_erased'
      ? { data: { status: 'ok', listed: 0, added: 0 }, error: null }
      // 0094: the do-not-call list, before everything else.
      : fn === 'suppress_candidate_phone' ? { data: { status: 'phone_absent' }, error: null }
      : fn === 'hiku_change_log_erase_candidate' || fn === 'hiku_sessions_erase_all' || fn === 'hiku_pictures_erase_all'
        ? { data: 0, error: null }
        : { data: null, error: { message: 'unknown rpc' } }));
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/dsar/${UUID_3}/delete`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'DSARDeleteEnvelope', spec)).toEqual([]);
    expect(res.body.data.success).toBe(true);
  });

  it('POST /api/dsar/{dsarId}/correct → DSARCorrectEnvelope', async () => {
    configureTables({
      data_subject_requests: ok({ ...mockDsarRow, request_type: 'correct' }),
      candidates: ok({ ...mockCandidateRow, name: 'Alice Old' }),
      governance_audit: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/dsar/${UUID_3}/correct`)
      .set('Authorization', AUTH_HEADER)
      .send({ corrections: [{ field: 'name', value: 'Alice New' }] });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'DSARCorrectEnvelope', spec)).toEqual([]);
    expect(res.body.data.corrections[0].oldValue).toBe('Alice Old');
  });

  it('POST /api/dsar/legal-holds → 201 LegalHoldEnvelope', async () => {
    configureTables({
      legal_holds: ok(mockHoldRow),
      governance_audit: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/dsar/legal-holds')
      .set('Authorization', AUTH_HEADER)
      .send({ entity_type: 'candidate', entity_id: UUID_2, hold_reason: 'Pending litigation', hold_source: 'litigation_hold' });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'LegalHoldEnvelope', spec)).toEqual([]);
  });

  it('POST /api/dsar/legal-holds/{holdId}/release → LegalHoldEnvelope', async () => {
    configureTables({
      legal_holds: ok({ ...mockHoldRow, released_at: T_2026, released_by: ADMIN.id, release_reason: 'resolved' }),
      governance_audit: ok({ data: null, error: null }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/dsar/legal-holds/${UUID_3}/release`)
      .set('Authorization', AUTH_HEADER)
      .send({ release_reason: 'resolved' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'LegalHoldEnvelope', spec)).toEqual([]);
  });

  it('GET /api/dsar/legal-holds/check → LegalHoldCheck', async () => {
    configureTables({
      legal_holds: ok([]),
      erasure_exceptions: ok([]),
    });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/dsar/legal-holds/check?entity_type=candidate&entity_id=${UUID_2}`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'LegalHoldCheck', spec)).toEqual([]);
    expect(res.body.data.under_legal_hold).toBe(false);
  });

  it('GET /api/dsar/legal-holds/check with an unreadable hold status → 503 ErrorBody', async () => {
    configureTables({ legal_holds: { data: null, error: { message: 'down' } }, erasure_exceptions: ok([]) });
    const res = await request(createContractApp())
      .get(`/api/dsar/legal-holds/check?entity_type=candidate&entity_id=${UUID_2}`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(503);
    expect(validateResponseBody(res.body, 'ErrorBody', spec)).toEqual([]);
  });

  it('POST /api/dsar/{dsarId}/delete for a person with phone records → 409 DSARDeleteConflict', async () => {
    configureTables({
      data_subject_requests: ok({ ...mockDsarRow, request_type: 'delete' }),
      legal_holds: ok([]), call_sessions: ok([]), assessments: ok([]), candidates: ok({ resume_id: null }),
      phone_engagements: ok([{ id: UUID_2 }]),
      phone_number_verifications: ok([]), phone_rescreen_requests: ok([]), phone_test_gates: ok([]), reconciliation_log: ok([]), erasure_exceptions: ok([]),
      governance_audit: ok({ data: null, error: null }),
    });
    mockRpc.mockResolvedValue({ data: { status: 'ok', already_suppressed: false, dials_stopped: 1 }, error: null });
    const res = await request(createContractApp()).post(`/api/dsar/${UUID_3}/delete`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(validateResponseBody(res.body, 'DSARDeleteConflict', spec)).toEqual([]);
    expect(res.body.error.code).toBe('undeletable_records_present');
  });

  it('GET /api/dsar/legal-holds/{holdId} → LegalHoldRowEnvelope', async () => {
    configureTables({
      legal_holds: ok({
        id: UUID_3,
        entity_type: 'candidate',
        entity_id: UUID_2,
        hold_reason: 'Pending litigation',
        hold_source: 'litigation_hold',
        placed_by: ADMIN.id,
        placed_at: T_2026,
        released_at: null,
        released_by: null,
        release_reason: null,
        expires_at: null,
        metadata: null,
        created_at: T_2026,
        updated_at: T_2026,
      }),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/dsar/legal-holds/${UUID_3}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'LegalHoldRowEnvelope', spec)).toEqual([]);
  });

  it('POST /api/consent/submit → 201 ConsentSubmitResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2 }),
      consent_records: ok(mockConsentRecordRow),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/consent/submit')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, consents: ['ai_interview', 'recording'], status: 'granted' });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'ConsentSubmitResponse', spec)).toEqual([]);
  });

  it('GET /api/consent/{candidateId}/status → ConsentStatusResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2 }),
      consent_records: ok(mockConsentRecordRow),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/consent/${UUID_2}/status`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ConsentStatusResponse', spec)).toEqual([]);
  });

  it('POST /api/consent/check → ConsentCheckResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2 }),
      consent_records: ok({ ...mockConsentRecordRow, consents: ['ai_interview', 'recording'] }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/consent/check')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, required: ['ai_interview'] });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ConsentCheckResponse', spec)).toEqual([]);
    expect(res.body.ok).toBe(true);
  });

  it('POST /api/consent/withdraw → ConsentWithdrawResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2 }),
      // First call = fetch latest granted record (needs consents);
      // second call = insert the withdrawal record.
      consent_records: (n: number) =>
        n === 0 ? ok({ ...mockConsentRecordRow, consents: ['ai_interview', 'recording'] }) : ok({ id: UUID_3, status: 'withdrawn', updated_at: T_2026 }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/consent/withdraw')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, consent_types: ['recording'] });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'ConsentWithdrawResponse', spec)).toEqual([]);
  });

  it('GET /api/consent/templates → ConsentTemplate[]', async () => {
    configureTables({ consent_templates: ok([mockTemplateRow]) });
    const app = createContractApp();
    const res = await request(app).get('/api/consent/templates').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(validateNamed(res.body[0], 'ConsentTemplate', spec)).toEqual([]);
  });

  // ══════════════════════════════════════════════════════════════════
  //  Phase 9 L4 — live handler shapes for the newly wired routes
  // ══════════════════════════════════════════════════════════════════

  it('GET /api/status → StatusResponse (public, no model/provider leakage)', async () => {
    const app = createUnauthedApp();
    const res = await request(app).get('/api/status');
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'StatusResponse', spec)).toEqual([]);
    expect(res.body).not.toHaveProperty('model');
    expect(res.body).not.toHaveProperty('provider');
  });

  it('GET /api/me → MeResponse (authenticated authoritative)', async () => {
    const app = createContractApp();
    const res = await request(app).get('/api/me').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'MeResponse', spec)).toEqual([]);
    expect(res.body.role).toBe('admin');
  });

  it('GET /api/admin/members → AdminMember[] (opaque, no email)', async () => {
    configureTables({ recruiter_memberships: ok([{ user_id: 'u-admin-1', role: 'admin', active: true }]) });
    const app = createContractApp();
    const res = await request(app).get('/api/admin/members').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateNamed(res.body[0], 'AdminMember', spec)).toEqual([]);
    expect(res.body[0]).not.toHaveProperty('email');
  });

  it('PATCH /api/admin/members/{userId} → AdminMemberUpdateResponse', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok' }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .patch(`/api/admin/members/${UUID_1}`)
      .set('Authorization', AUTH_HEADER)
      .send({ role: 'viewer' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminMemberUpdateResponse', spec)).toEqual([]);
  });

  it('POST /api/admin/maintenance → AdminMaintenanceToggleResponse', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok', enabled: true }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/admin/maintenance')
      .set('Authorization', AUTH_HEADER)
      .send({ enabled: true, reason: 'planned window' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminMaintenanceToggleResponse', spec)).toEqual([]);
  });

  it('POST /api/admin/sessions/{sessionId}/override → AdminSessionOverrideResponse', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok', prior_status: 'in_progress' }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/admin/sessions/${UUID_1}/override`)
      .set('Authorization', AUTH_HEADER)
      .send({ target_status: 'completed', reason: 'call finished off-hook' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminSessionOverrideResponse', spec)).toEqual([]);
  });

  it('GET /api/notes?candidate_id= → NoteListResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null }),
      recruiter_notes: ok([{ id: UUID_3, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'follow up', created_at: T_2026 }]),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/notes?candidate_id=${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'NoteListResponse', spec)).toEqual([]);
  });

  it('POST /api/notes → 201 NoteResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null }),
      recruiter_notes: ok({ id: UUID_3, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'notes', created_at: T_2026 }),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/notes')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, note: 'notes' });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'NoteResponse', spec)).toEqual([]);
  });

  it('GET /api/notes keeps the moment on a note, and allows a note with none', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null }),
      recruiter_notes: ok([
        { id: UUID_3, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'at a moment', created_at: T_2026, round_id: UUID_1, session_id: UUID_4, media_ms: 462000 },
        { id: UUID_4, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'on the candidate', created_at: T_2026, round_id: null, session_id: null, media_ms: null },
      ]),
    });
    const res = await request(createContractApp()).get(`/api/notes?candidate_id=${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'NoteListResponse', spec)).toEqual([]);
  });

  it('POST /api/notes with a moment → 201 NoteResponse', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null }),
      interview_rounds: ok({ id: UUID_1 }),
      interview_round_attempts: ok({ session_id: UUID_4 }),
      recruiter_notes: ok({ id: UUID_3, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'notes', created_at: T_2026, round_id: UUID_1, session_id: UUID_4, media_ms: 0 }),
    });
    const res = await request(createContractApp())
      .post('/api/notes')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, note: 'notes', round_id: UUID_1, session_id: UUID_4, media_ms: 0 });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'NoteResponse', spec)).toEqual([]);
  });

  it('GET /api/notes/rounds/{roundId} → NoteListResponse', async () => {
    configureTables({
      interview_rounds: ok({ id: UUID_1, candidate_id: UUID_2 }),
      candidates: ok({ id: UUID_2, owner_id: null }),
      recruiter_notes: ok([{ id: UUID_3, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'at a moment', created_at: T_2026, round_id: UUID_1, session_id: UUID_4, media_ms: 462000 }]),
    });
    const res = await request(createContractApp()).get(`/api/notes/rounds/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'NoteListResponse', spec)).toEqual([]);
  });

  it('GET /api/notes/sessions/{sessionId} → NoteListResponse (0171)', async () => {
    configureTables({
      call_sessions: ok({ id: UUID_4, candidate_id: UUID_2, interview_round_id: null }),
      candidates: ok({ id: UUID_2, owner_id: null }),
      recruiter_notes: ok([{ id: UUID_3, candidate_id: UUID_2, author_id: 'u-admin-1', note: 'on the screening', created_at: T_2026, round_id: null, session_id: UUID_4, media_ms: 90000 }]),
    });
    const res = await request(createContractApp()).get(`/api/notes/sessions/${UUID_4}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'NoteListResponse', spec)).toEqual([]);
  });

  it('PUT and DELETE /api/review-marks/phone/{sessionId} → the documented bodies (0171)', async () => {
    const mark = { session_id: UUID_4, reviewed_at: T_2026, reviewed_by: 'u-admin-1' };
    configureTables({
      call_sessions: ok({ id: UUID_4, candidate_id: UUID_2, status: 'completed', interview_round_id: null }),
      interview_round_attempts: ok(null),
      candidates: ok({ id: UUID_2, owner_id: null }),
      phone_review_marks: ok([mark]),
    });
    const put = await request(createContractApp()).put(`/api/review-marks/phone/${UUID_4}`).set('Authorization', AUTH_HEADER);
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ review_mark: { reviewed_at: T_2026, reviewed_by: 'u-admin-1' } });
    const del = await request(createContractApp()).delete(`/api/review-marks/phone/${UUID_4}`).set('Authorization', AUTH_HEADER);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ review_mark: null });
  });

  it('PUT and DELETE /api/review-marks/r1/{roundId} → the documented bodies (0171)', async () => {
    configureTables({
      interview_rounds: ok({ id: UUID_1, candidate_id: UUID_2, status: 'completed', attempts_counted: 1, expires_at: T_2026 }),
      candidates: ok({ id: UUID_2, owner_id: null }),
      interview_round_attempts: ok([{ session_id: UUID_4, attempt_number: 1, created_at: T_2026 }]),
      r1_review_marks: ok([{ round_id: UUID_1, attempt_session_id: UUID_4, reviewed_at: T_2026, reviewed_by: 'u-admin-1' }]),
    });
    const put = await request(createContractApp()).put(`/api/review-marks/r1/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ review_mark: { reviewed_at: T_2026, reviewed_by: 'u-admin-1', attempt_session_id: UUID_4, stale: false } });
    const del = await request(createContractApp()).delete(`/api/review-marks/r1/${UUID_1}`).set('Authorization', AUTH_HEADER);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ review_mark: null });
  });

  it('POST /api/notes/{candidateId}/status → StatusTransitionResponse', async () => {
    configureTables({
      candidates: (n: number) =>
        n === 0 ? ok({ id: UUID_2, owner_id: null, status: 'screening', decision_use_blocked_at: null }) : ok([{ id: UUID_2 }]),
      audit_events: ok(null),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/notes/${UUID_2}/status`)
      .set('Authorization', AUTH_HEADER)
      .send({ status: 'screened' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'StatusTransitionResponse', spec)).toEqual([]);
  });

  it('POST /api/candidate-consent/status → CandidateConsentStatusResponse (public)', async () => {
    configureTables({
      candidate_invites: ok({ id: UUID_3, candidate_id: UUID_2, session_id: UUID_1, expires_at: '2999-01-01T00:00:00.000Z', consumed_at: null, revoked_at: null }),
      consent_records: ok({ status: 'granted', consents: ['ai_interview', 'recording'], expires_at: null }),
      consent_templates: ok({ version: '1.0', locale: 'en-IN', required_consents: ['ai_interview', 'recording'] }),
    });
    const app = createUnauthedApp();
    const res = await request(app)
      .post('/api/candidate-consent/status')
      .send({ invite_token: 'a'.repeat(64) });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'CandidateConsentStatusResponse', spec)).toEqual([]);
    expect(res.body).not.toHaveProperty('candidate_id');
    expect(res.body).not.toHaveProperty('token');
  });

  it('GET /api/candidate-consent/template → CandidateConsentTemplateResponse (public)', async () => {
    configureTables({
      consent_templates: ok({ version: '1.0', locale: 'en-IN', title: 'Consent', body_md: 'plain text', required_consents: ['ai_interview'] }),
    });
    const app = createUnauthedApp();
    const res = await request(app).get('/api/candidate-consent/template?locale=en-IN');
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'CandidateConsentTemplateResponse', spec)).toEqual([]);
  });

  it('POST /api/candidate-consent/submit → 201 CandidateConsentSubmitResponse (public, invite never consumed)', async () => {
    configureTables({
      candidate_invites: ok({ id: UUID_3, candidate_id: UUID_2, session_id: UUID_1, expires_at: '2999-01-01T00:00:00.000Z', consumed_at: null, revoked_at: null }),
      consent_templates: ok({ version: '1.0', required_consents: ['ai_interview', 'recording'] }),
      consent_records: ok({ id: UUID_3, status: 'granted', consents: ['ai_interview', 'recording'], version: '1.0', created_at: T_2026 }),
      audit_events: ok(null),
    });
    const app = createUnauthedApp();
    const res = await request(app)
      .post('/api/candidate-consent/submit')
      .send({
        invite_token: 'a'.repeat(64),
        template_version: '1.0',
        locale: 'en-IN',
        consents: ['ai_interview', 'recording'],
        status: 'granted',
      });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'CandidateConsentSubmitResponse', spec)).toEqual([]);
  });

  it('GET /api/notifications → NotificationIntentListResponse (interviewer+)', async () => {
    configureTables({
      notification_intents: ok([{ id: UUID_3, kind: 'assessment_ready', candidate_id: UUID_2, consent_verified: false, created_at: T_2026 }]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/notifications').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'NotificationIntentListResponse', spec)).toEqual([]);
  });

  it('GET /api/export/{candidateId}/csv → text/csv attachment (ownership-scoped)', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null, status: 'screened' }),
      assessments: ok([{ id: UUID_3, english: null, tone: { clarity: 8 }, communication: { score: 8 }, motivation: { score: 8 }, role_fit: { score: 8 }, overall_score: 82, recommendation: 'advance', created_at: T_2026 }]),
      audit_events: ok(null),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/export/${UUID_2}/csv`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.text.startsWith('\uFEFF')).toBe(true);
  });

  it('POST /api/export/{candidateId}/report-audit → 204 (counts only) and rejects extra keys', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null }),
      audit_events: ok(null),
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/export/${UUID_2}/report-audit`)
      .set('Authorization', AUTH_HEADER)
      .send({ format: 'html', planned_recordings: 2, transcript: true });
    expect(res.status).toBe(204);
    const bad = await request(app)
      .post(`/api/export/${UUID_2}/report-audit`)
      .set('Authorization', AUTH_HEADER)
      .send({ format: 'html', planned_recordings: 2, transcript: true, extra: 'x' });
    expect(bad.status).toBe(400);
  });

  it('POST /api/appeals/grants → 201 AppealGrantResponse (digest persisted, plaintext once)', async () => {
    configureTables({
      candidates: ok({ id: UUID_2, owner_id: null }),
      call_sessions: ok({ candidate_id: UUID_2 }),
      appeal_grants: ok(null),
    });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/appeals/grants')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2, session_id: UUID_1, expires_in_hours: 24 });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'AppealGrantResponse', spec)).toEqual([]);
  });

  it('POST /api/appeals → 201 AppealCreateResponse (public, grant-authenticated, minimized snapshot)', async () => {
    configureTables({
      appeal_grants: ok({ id: UUID_3, candidate_id: UUID_2, session_id: UUID_1, expires_at: '2999-01-01T00:00:00.000Z', consumed_at: null, revoked_at: null }),
      assessments: ok({ id: UUID_3, english: null, tone: { clarity: 8 }, communication: { score: 8 }, motivation: { score: 8 }, role_fit: { score: 8 }, overall_score: 82, recommendation: 'advance' }),
    });
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'create_appeal') return { data: { status: 'ok', appeal_id: UUID_3 }, error: null };
      return { data: null, error: { message: 'unknown rpc' } };
    });
    const app = createUnauthedApp();
    const res = await request(app)
      .post('/api/appeals')
      .send({ appeal_grant_token: 'b'.repeat(64), category: 'scoring', description: 'score seems low' });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'AppealCreateResponse', spec)).toEqual([]);
  });

  it('POST /api/appeals/{appealId}/review → AppealReviewResponse (immutable review event via RPC)', async () => {
    configureTables({ appeal_requests: ok({ id: UUID_3, candidate_id: UUID_2 }) });
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'review_appeal') return { data: { status: 'ok' }, error: null };
      return { data: null, error: { message: 'unknown rpc' } };
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/appeals/${UUID_3}/review`)
      .set('Authorization', AUTH_HEADER)
      .send({ to_status: 'under_review', notes: 'checking' });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AppealReviewResponse', spec)).toEqual([]);
  });

  it('GET /api/appeals?candidate_id= → AppealListResponse (recruiter list)', async () => {
    configureTables({
      appeal_requests: ok([{ id: UUID_3, candidate_id: UUID_2, session_id: UUID_1, assessment_id: UUID_3, category: 'scoring', description: 'score seems low', status: 'open', created_at: T_2026, updated_at: T_2026 }]),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/appeals?candidate_id=${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AppealListResponse', spec)).toEqual([]);
  });

  // ══════════════════════════════════════════════════════════════════
  //  Phase 9 review repair — admin audit / sessions / quota views
  // ══════════════════════════════════════════════════════════════════

  it('GET /api/admin/audit → AdminAuditListResponse (redacted, admin only)', async () => {
    configureTables({
      audit_events: ok([
        { id: UUID_3, action: 'admin_maintenance_toggle', actor_type: 'recruiter', actor_id: UUID_1, target_type: 'system', target_id: 'maintenance', result: 'success', created_at: T_2026 },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/admin/audit').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminAuditListResponse', spec)).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain('metadata');
  });

  it('GET /api/admin/sessions → AdminSessionListResponse (opaque, admin only)', async () => {
    configureTables({
      call_sessions: ok([
        { id: UUID_1, candidate_id: UUID_2, role_id: null, status: 'in_progress', created_at: T_2026, started_at: T_2026, ended_at: null },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/admin/sessions').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminSessionListResponse', spec)).toEqual([]);
  });

  it('GET /api/admin/quotas → QuotaPolicyListResponse (abstract units, no price)', async () => {
    configureTables({
      quota_policies: ok([
        { id: UUID_3, scope: 'global', scope_id: null, mode: 'simulation', max_sessions: 10, max_cost_units: null, cost_units_per_session: 5, warning_percentage: null, period_days: 1, enabled: false, created_at: T_2026, updated_at: T_2026 },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/admin/quotas').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'QuotaPolicyListResponse', spec)).toEqual([]);
  });

  it('POST /api/admin/quotas → 201 QuotaPolicyCreateResponse (atomic RPC + audit)', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok', id: UUID_3, created: true }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/admin/quotas')
      .set('Authorization', AUTH_HEADER)
      .send({ scope: 'global', max_sessions: 25, enabled: false });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'QuotaPolicyCreateResponse', spec)).toEqual([]);
  });

  it('PATCH /api/admin/quotas/{id} → QuotaPolicyUpdateResponse', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok', id: UUID_3, created: false }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .patch(`/api/admin/quotas/${UUID_3}`)
      .set('Authorization', AUTH_HEADER)
      .send({ scope: 'global', enabled: true });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'QuotaPolicyUpdateResponse', spec)).toEqual([]);
  });

  // ── HIKU access allowlist (0016): normalized-email access gate ──
  it('GET /api/admin/allowlist → AdminAllowlistListResponse (admin-only, no internal fields)', async () => {
    configureTables({
      email_allowlist: ok([
        {
          id: UUID_3,
          email: 'gopu.nair@interviewkickstart.com',
          role: 'admin',
          active: true,
          linked_user_id: null,
          linked_at: null,
          created_at: T_2026,
          updated_at: T_2026,
          email_normalized: 'should-never-leak',
        },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/admin/allowlist').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminAllowlistListResponse', spec)).toEqual([]);
    expect(res.body.entries).toHaveLength(1);
    expect(res.body.entries[0].email).toBe('gopu.nair@interviewkickstart.com');
    expect(JSON.stringify(res.body)).not.toContain('email_normalized');
    expect(JSON.stringify(res.body)).not.toContain('updated_at');
  });

  it('POST /api/admin/allowlist → 201 AdminAllowlistAddResponse (atomic RPC + audit)', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok', id: UUID_3 }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .post('/api/admin/allowlist')
      .set('Authorization', AUTH_HEADER)
      .send({ email: 'alice@interviewkickstart.com', role: 'interviewer' });
    expect(res.status).toBe(201);
    expect(validateResponseBody(res.body, 'AdminAllowlistAddResponse', spec)).toEqual([]);
    expect(res.body.ok).toBe(true);
  });

  it('PATCH /api/admin/allowlist/{id} → AdminAllowlistUpdateResponse', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'ok' }, error: null });
    const app = createContractApp();
    const res = await request(app)
      .patch(`/api/admin/allowlist/${UUID_3}`)
      .set('Authorization', AUTH_HEADER)
      .send({ active: false });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminAllowlistUpdateResponse', spec)).toEqual([]);
  });

  it('POST /api/admin/allowlist/{id}/handover → AdminAllowlistHandoverResponse (0133, counts only)', async () => {
    mockRpc.mockResolvedValue({
      data: {
        status: 'ok',
        moved: { roles: 1, candidates: 4, call_sessions: 3, ashby_job_mappings: 0, role_drafts: 2, interview_rounds: 1, extra: 'never-echoed' },
      },
      error: null,
    });
    const app = createContractApp();
    const res = await request(app)
      .post(`/api/admin/allowlist/${UUID_3}/handover`)
      .set('Authorization', AUTH_HEADER)
      .send({ to_entry_id: UUID_2 });
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'AdminAllowlistHandoverResponse', spec)).toEqual([]);
    expect(res.body.moved).toEqual({ roles: 1, candidates: 4, call_sessions: 3, ashby_job_mappings: 0, role_drafts: 2, interview_rounds: 1 });
    expect(mockRpc).toHaveBeenCalledWith('handover_allowlist_records', expect.objectContaining({
      p_from_entry_id: UUID_3,
      p_to_entry_id: UUID_2,
    }));
  });

  it('allowlist routes are protected: unauthenticated → 401, non-admin → 403', async () => {
    const unauth = createUnauthedApp();
    const noAuth = await request(unauth).get('/api/admin/allowlist');
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.type).toBe('authentication_error');

    const viewer: AuthUser = {
      id: 'user-view-0000-0000-000000000003',
      email: 'viewer@example.com',
      aal: 'aal1',
      active: true,
      appRole: 'viewer',
      orgId: null,
    };
    const viewerApp = createApp({ authDeps: { getUser: mockAuthGetUser(viewer, JWT_ADMIN) } });
    const forbidden = await request(viewerApp)
      .post('/api/admin/allowlist')
      .set('Authorization', AUTH_HEADER)
      .send({ email: 'alice@interviewkickstart.com' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.type).toBe('authorization_error');
  });
});

describe('negative control: mutating a documented response field turns the contract red', () => {
  function makeScreeningStartApp() {
    configureTables({
      candidates: ok({ ...mockCandidateRow, id: UUID_2, role_id: UUID_1, skills: ['TS'], parsed: { summary: 'x' } }),
      roles: ok(mockRole),
      call_sessions: (n: number) => (n === 0 ? ok(mockSessionRow) : ok([{ id: mockSessionRow.id }])),
      transcript_turns: ok({ data: null, error: null }),
    });
    return createContractApp();
  }

  async function liveScreeningStartBody() {
    const app = makeScreeningStartApp();
    const res = await request(app)
      .post('/api/screening/start')
      .set('Authorization', AUTH_HEADER)
      .send({ candidate_id: UUID_2 });
    expect(res.status).toBe(201);
    return res.body as Record<string, unknown>;
  }

  function deepCloneSpec(): YMap {
    return JSON.parse(JSON.stringify(spec)) as YMap;
  }

  it('baseline: unmutated spec validates the live response', async () => {
    const body = await liveScreeningStartBody();
    expect(validateResponseBody(body, 'StartScreeningResponse', spec)).toEqual([]);
  });

  it('red when a documented required field is removed from the spec (extra-key violation)', async () => {
    const body = await liveScreeningStartBody();
    const mutated = deepCloneSpec();
    const schemas = (mutated.components as YMap).schemas as YMap;
    const startSchema = schemas.StartScreeningResponse as YMap;
    delete (startSchema.properties as YMap).session_id;
    (startSchema.required as YValue[]) = (startSchema.required as YValue[]).filter((r) => r !== 'session_id');
    const errors = validateResponseBody(body, 'StartScreeningResponse', mutated);
    // Handler still returns session_id but the spec no longer documents it.
    expect(errors.some((e) => e.includes('undocumented property'))).toBe(true);
    expect(errors).not.toEqual([]);
  });

  it('red when a required field the handler does not return is added to the spec', async () => {
    const body = await liveScreeningStartBody();
    const mutated = deepCloneSpec();
    const schemas = (mutated.components as YMap).schemas as YMap;
    const startSchema = schemas.StartScreeningResponse as YMap;
    (startSchema.properties as YMap).phantom_field = { type: 'string' };
    ((startSchema.required as YValue[])).push('phantom_field');
    const errors = validateResponseBody(body, 'StartScreeningResponse', mutated);
    expect(errors.some((e) => e.includes('missing required property'))).toBe(true);
    expect(errors).not.toEqual([]);
  });

  it('red when a documented field type is mutated (string → number)', async () => {
    const body = await liveScreeningStartBody();
    const mutated = deepCloneSpec();
    const schemas = (mutated.components as YMap).schemas as YMap;
    const startSchema = schemas.StartScreeningResponse as YMap;
    (startSchema.properties as YMap).done = { type: 'string' };
    const errors = validateResponseBody(body, 'StartScreeningResponse', mutated);
    expect(errors.some((e) => e.includes('done'))).toBe(true);
    expect(errors).not.toEqual([]);
  });

  it('spec file on disk is unmutated after the negative control (no residual mutation)', () => {
    const onDisk = readFileSync(SPEC_PATH, 'utf8');
    expect(onDisk).toBe(specText);
  });
});

describe('documented routes respond to invalid params with the documented 400 contract', () => {
  it('path-param validation is real on parameterized routes', async () => {
    const app = createContractApp();
    const parameterized = [
      ['get', '/api/roles/{id}'],
      ['get', '/api/candidates/{id}'],
      ['post', '/api/screening/{id}/turn'],
      ['get', '/api/screening/{id}'],
      ['post', '/api/assess/{sessionId}'],
      ['post', '/api/livekit/{sessionId}/recording'],
      ['get', '/api/recordings/{sessionId}/download'],
      ['get', '/api/dsar/{dsarId}'],
      ['get', '/api/dsar/candidate/{candidateId}'],
      ['post', '/api/dsar/{dsarId}/fulfill'],
      ['post', '/api/dsar/{dsarId}/export'],
      ['post', '/api/dsar/{dsarId}/delete'],
      ['post', '/api/dsar/{dsarId}/correct'],
      ['post', '/api/dsar/legal-holds/{holdId}/release'],
      // NOTE: GET /api/dsar/legal-holds/{holdId} and GET /api/consent/{candidateId}/status
      // intentionally have no UUID param validation in the current handlers
      // (raw pass-through), so they are excluded from the 400 sweep.
    ] as const;
    const failures: string[] = [];
    for (const [method, template] of parameterized) {
      const path = template.replace(/\{[^}]+\}/g, 'not-a-uuid');
      let res: request.Response;
      if (method === 'get') res = await request(app).get(path).set('Authorization', AUTH_HEADER);
      else res = await request(app).post(path).set('Authorization', AUTH_HEADER).send({});
      if (res.status !== 400 || res.body?.error?.type !== 'validation_error') {
        failures.push(`${method.toUpperCase()} ${template} -> ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════
// 0026: deriveStartOffsetSec — deterministic, zero I/O
// ═══════════════════════════════════════════════════════════════════

import { deriveStartOffsetSec } from '../routes/screening.js';

describe('deriveStartOffsetSec', () => {
  it('derives a positive offset in seconds', () => {
    expect(deriveStartOffsetSec(1700000005000, 1700000000000)).toBe(5.0);
  });

  it('derives offset with sub-second precision (rounded to ms)', () => {
    expect(deriveStartOffsetSec(1700000000123, 1700000000000)).toBe(0.123);
  });

  it('rounds to nearest ms', () => {
    expect(deriveStartOffsetSec(1700000000001, 1700000000000)).toBe(0.001);
  });

  it('returns null when turnMs is null', () => {
    expect(deriveStartOffsetSec(null, 1700000000000)).toBeNull();
  });

  it('returns null when egressMs is null', () => {
    expect(deriveStartOffsetSec(1700000005000, null)).toBeNull();
  });

  it('returns null when both anchors are null', () => {
    expect(deriveStartOffsetSec(null, null)).toBeNull();
  });

  it('clamps negative offset to 0 (turn < egress — NTP skew)', () => {
    expect(deriveStartOffsetSec(1700000000000, 1700000005000)).toBe(0.0);
  });

  it('returns 0 when turn equals egress', () => {
    expect(deriveStartOffsetSec(1700000000000, 1700000000000)).toBe(0.0);
  });

  it('returns null when turnMs is NaN', () => {
    expect(deriveStartOffsetSec(NaN, 1700000000000)).toBeNull();
  });

  it('returns null when egressMs is NaN', () => {
    expect(deriveStartOffsetSec(1700000005000, NaN)).toBeNull();
  });

  it('returns null when turnMs is a boolean', () => {
    expect(deriveStartOffsetSec(true, 1700000000000)).toBeNull();
  });

  it('returns null when turnMs is a float', () => {
    expect(deriveStartOffsetSec(1700000005000.5, 1700000000000)).toBeNull();
  });

  it('returns null when turnMs is an invalid string', () => {
    expect(deriveStartOffsetSec('abc', 1700000000000)).toBeNull();
  });

  it('returns null when turnMs is a negative number', () => {
    expect(deriveStartOffsetSec(-1, 1700000000000)).toBeNull();
  });

  it('returns null when turnMs is 0', () => {
    expect(deriveStartOffsetSec(0, 1700000000000)).toBeNull();
  });

  it('returns null when egressMs is a non-numeric string', () => {
    expect(deriveStartOffsetSec(1700000005000, 'not-a-number')).toBeNull();
  });

  it('accepts numeric strings for both anchors', () => {
    expect(deriveStartOffsetSec('1700000005000', '1700000000000')).toBe(5.0);
  });

  it('returns null when turnMs exceeds MAX_EPOCH_MS_ANCHOR', () => {
    expect(deriveStartOffsetSec(4102444800000, 1700000000000)).toBeNull();
  });

  it('returns null when egressMs is out of range (negative)', () => {
    expect(deriveStartOffsetSec(1700000005000, -5)).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════
//  Phone screening operator API (P6) — live handlers vs documented schemas
//
//  Two passes, because neither alone is enough.
//
//  1. Through the REAL app. `PHONE_SCREENING_ENABLED` is unset in
//     `vitest.setup.ts`, which IS the production default, so these four reads
//     answer their disabled envelope without touching a database. That makes
//     the default itself contract-tested rather than merely asserted, and it
//     validates the envelope exactness (`additionalProperties: false`) that a
//     hand-written spec drifts away from first.
//  2. Through a locally mounted router with injected stores, for the ENABLED
//     bodies — the row shapes, the slot grid and the write responses. The real
//     app's phone router is constructed at import time with no seam, so the
//     only way to see a populated body is to build one here.
// ════════════════════════════════════════════════════════════════════

describe('phone operator API bodies match the documented schemas', () => {
  const PHONE_ENGAGEMENT = '00000000-0000-4000-8000-0000000000e1';
  const PHONE_APPOINTMENT = '00000000-0000-4000-8000-0000000000a1';
  const PHONE_CANDIDATE = '00000000-0000-4000-8000-0000000000c1';
  const PHONE_NOW = new Date('2026-08-23T18:31:00Z');

  const READS: Array<[string, string]> = [
    ['/api/phone/calendar?from=2026-08-24T00:00:00Z&to=2026-08-25T00:00:00Z',
      'PhoneCalendarResponse'],
    ['/api/phone/calendar/slots?date=2026-08-24', 'PhoneSlotsResponse'],
    [`/api/phone/engagements/${PHONE_ENGAGEMENT}`, 'PhoneEngagementResponse'],
    ['/api/phone/health', 'PhoneHealthResponse'],
    ['/api/phone/halt-state', 'PhoneHaltStateResponse'],
  ];

  it('the DISABLED default answers each read with its documented envelope', async () => {
    const app = createContractApp();
    for (const [path, schema] of READS) {
      const res = await request(app).get(path).set('Authorization', AUTH_HEADER);
      expect(res.status, path).toBe(200);
      expect(res.body.enabled, path).toBe(false);
      expect(validateNamed(res.body, schema, spec), `${path} vs ${schema}`).toEqual([]);
    }
  });

  it('the ENABLED bodies match too, rows and all', async () => {
    const appointment = {
      id: PHONE_APPOINTMENT,
      engagementId: PHONE_ENGAGEMENT,
      startsAt: '2026-08-24T03:30:00.000Z',
      endsAt: '2026-08-24T04:00:00.000Z',
      istDate: '2026-08-24',
      status: 'scheduled' as const,
      source: 'hr_manual' as const,
      confirmedAt: null,
      cancelReason: null,
      version: 3,
      createdAt: '2026-08-23T10:00:00.000Z',
      updatedAt: '2026-08-23T10:00:00.000Z',
    };
    const engagement = {
      id: PHONE_ENGAGEMENT,
      candidateId: PHONE_CANDIDATE,
      roleId: '00000000-0000-4000-8000-0000000000f1',
      state: 'scheduled' as const,
      stateReason: null,
      epoch: 0,
      version: 2,
      noAnswerAttempts: 1,
      reconnectsUsed: 0,
      providerFailures: 0,
      nextEligibleAt: '2026-08-25T03:30:00.000Z',
      lastAttemptAt: '2026-08-23T05:01:00.000Z',
      terminalAt: null,
      createdAt: '2026-08-20T10:00:00.000Z',
      updatedAt: '2026-08-23T10:00:00.000Z',
    };
    const attempt = {
      id: '00000000-0000-4000-8000-0000000000b1',
      engagementId: PHONE_ENGAGEMENT,
      attemptSeq: 1,
      epoch: 0,
      kind: 'initial' as const,
      state: 'ended' as const,
      outcomeClass: 'no_answer' as const,
      istDate: '2026-08-23',
      priorEngagementState: 'eligible' as const,
      admittedAt: '2026-08-23T05:00:00.000Z',
      answeredAt: null,
      classifiedAt: null,
      endedAt: '2026-08-23T05:01:00.000Z',
    };
    const candidate = {
      id: PHONE_CANDIDATE,
      name: 'Contract Fixture',
      status: 'screening',
      reference: 'ATS-CONTRACT-1',
    };
    const readStore = {
      listAppointmentsByStart: async () => [appointment],
      listLiveAppointmentsByStart: async () => [appointment],
      getAppointment: async () => appointment,
      getLiveAppointmentForEngagement: async () => appointment,
      listEngagementsByIds: async () => [engagement],
      getEngagement: async () => engagement,
      listCandidatesByIds: async () => [candidate],
      listAttemptsForEngagement: async () => [attempt],
    };
    const stores = {
      admitAttempt: async () => ({ status: 'ok' }),
      heartbeatAttempt: async () => ({ status: 'ok' }),
      heartbeatAttemptByEpoch: async () => ({ status: 'ok' as const }),
      sweepDayRolled: async () => ({ status: 'ok' as const }),
      sweepStrandedSessions: async () => ({ status: 'ok' as const }),
      claimSweep: async () => ({ status: 'ok' as const }),
      reclaimAttemptLeases: async () => ({ status: 'ok' }),
      applyEvent: async () => ({ status: 'applied' }),
      // A reschedule (non-null expected version) supersedes the live row and
      // returns its id; a create supersedes nothing. The route now treats a
      // reschedule that superseded NOTHING as a lost update, so the fake has to
      // model the difference rather than always answering null.
      scheduleAppointment: async (input: { expectedVersion?: number | null }) => ({
        status: 'ok',
        appointmentId: PHONE_APPOINTMENT,
        version: 1,
        engagementState: 'scheduled',
        supersededAppointmentId:
          input.expectedVersion == null ? null : '00000000-0000-4000-8000-0000000000a2',
      }),
      cancelAppointment: async () => ({
        status: 'ok', appointmentId: PHONE_APPOINTMENT, version: 4,
      }),
      expireAppointments: async () => ({ status: 'ok' }),
      setHalt: async () => ({
        status: 'ok', alreadyHalted: false, haltReason: 'operator_pause', reasonEscalated: false,
      }),
      clearHalt: async () => ({ status: 'ok', wasHalted: true }),
      backlog: async () => ({
        status: 'ok',
        admission: { controlPresent: true, halted: false, haltReason: null },
        engagementsByState: { eligible: 2 },
        attempts: { live: 1, liveWithUnexpiredLease: 1, maxConcurrent: 10, oldestLiveAgeSeconds: 4 },
        appointments: { live: 1, overdue: 0 },
        events: {
          ignoredLast24h: 1, unknownAttemptLast24h: 0, staleEpochLast24h: 1,
          terminalLast24h: 0, unexpectedEventLast24h: 0,
        },
        windowOpen: true,
        istDate: '2026-08-24',
      }),
    };

    const phoneApp = express();
    phoneApp.use(express.json());
    phoneApp.use((req, _res, next) => {
      (req as unknown as { authUser: unknown }).authUser = {
        id: UUID_1, appRole: 'admin',
      };
      next();
    });
    phoneApp.use('/api/phone', createPhoneApiRouter({
      readStore: readStore as never,
      stores: stores as never,
      configSource: { PHONE_SCREENING_ENABLED: 'true' },
      now: () => PHONE_NOW,
      // M045 S5a: the halt-state read, as phone_due_gate answers it.
      dueGate: async () => ({
        controlPresent: true, halted: false, haltReason: null, testGate: null,
      }),
      // M045 S5a: the health count of due engagements bound to a dead session.
      stuckSessions: async () => 2,
    }));

    const originalSink = getAuditSink();
    setAuditSink(async () => {});
    try {
      for (const [path, schema] of READS) {
        const res = await request(phoneApp).get(path);
        expect(res.status, path).toBe(200);
        expect(res.body.enabled, path).toBe(true);
        expect(validateNamed(res.body, schema, spec), `${path} vs ${schema}`).toEqual([]);
      }
      // The populated rows really were exercised, so the array item schemas
      // above were validated rather than skipped over an empty list.
      const calendar = await request(phoneApp)
        .get('/api/phone/calendar?from=2026-08-24T00:00:00Z&to=2026-08-25T00:00:00Z');
      expect(calendar.body.appointments).toHaveLength(1);
      // The agent filter's key is really in the validated row, non-null, so
      // its `format: uuid` was checked rather than skipped as null.
      expect(calendar.body.appointments[0].role_id).toBe('00000000-0000-4000-8000-0000000000f1');
      const slots = await request(phoneApp).get('/api/phone/calendar/slots?date=2026-08-24');
      expect(slots.body.slots.length).toBeGreaterThan(0);
      const detail = await request(phoneApp).get(`/api/phone/engagements/${PHONE_ENGAGEMENT}`);
      expect(detail.body.attempts).toHaveLength(1);

      const created = await request(phoneApp).post('/api/phone/appointments').send({
        engagement_id: PHONE_ENGAGEMENT,
        starts_at: '2026-08-24T04:00:00Z',
        ends_at: '2026-08-24T04:30:00Z',
      });
      expect(created.status).toBe(201);
      expect(validateNamed(created.body, 'PhoneAppointmentWriteResponse', spec)).toEqual([]);

      const patched = await request(phoneApp)
        .patch(`/api/phone/appointments/${PHONE_APPOINTMENT}`)
        .send({
          starts_at: '2026-08-24T05:00:00Z',
          ends_at: '2026-08-24T05:30:00Z',
          version: 3,
        });
      expect(patched.status).toBe(200);
      expect(validateNamed(patched.body, 'PhoneAppointmentWriteResponse', spec)).toEqual([]);

      const cancelled = await request(phoneApp)
        .delete(`/api/phone/appointments/${PHONE_APPOINTMENT}`)
        .send({ reason: 'hr_cancelled', version: 3 });
      expect(cancelled.status).toBe(200);
      expect(validateNamed(cancelled.body, 'PhoneCancelResponse', spec)).toEqual([]);

      const halted = await request(phoneApp).post('/api/phone/halt')
        .send({ reason: 'operator_pause' });
      expect(halted.status).toBe(200);
      expect(validateNamed(halted.body, 'PhoneHaltResponse', spec)).toEqual([]);

      const cleared = await request(phoneApp).post('/api/phone/halt/clear')
        .send({ reason: 'operator_pause' });
      expect(cleared.status).toBe(200);
      expect(validateNamed(cleared.body, 'PhoneHaltClearResponse', spec)).toEqual([]);
    } finally {
      setAuditSink(originalSink);
    }
  });

  it('negative control — the phone schemas really are exact', () => {
    // A validator that accepted anything would make every assertion above
    // vacuous. An undocumented key and a wrong type must both be caught.
    const good = {
      ok: true, halted: true, already_halted: false, reason: 'operator_pause',
      requested_reason: 'operator_pause',
    };
    expect(validateNamed(good, 'PhoneHaltResponse', spec)).toEqual([]);
    // 0110: `reason` is the reason IN FORCE and may be null ("not reported");
    // `requested_reason` is required and closed.
    expect(validateNamed({ ...good, reason: null }, 'PhoneHaltResponse', spec)).toEqual([]);
    expect(validateNamed({ ...good, reason: 'legal_hold' }, 'PhoneHaltResponse', spec)).toEqual([]);
    const { requested_reason: requested, ...noRequested } = good;
    expect(requested).toBe('operator_pause');
    expect(validateNamed(noRequested, 'PhoneHaltResponse', spec).length).toBeGreaterThan(0);
    expect(validateNamed({ ...good, requested_reason: 'because' }, 'PhoneHaltResponse', spec).length)
      .toBeGreaterThan(0);
    expect(validateNamed({ ...good, surprise: 1 }, 'PhoneHaltResponse', spec).length)
      .toBeGreaterThan(0);
    expect(validateNamed({ ...good, halted: 'yes' }, 'PhoneHaltResponse', spec).length)
      .toBeGreaterThan(0);
    const { reason, ...missing } = good;
    expect(reason).toBe('operator_pause');
    expect(validateNamed(missing, 'PhoneHaltResponse', spec).length).toBeGreaterThan(0);
    // And a nullable field must still reject a wrong non-null type.
    expect(validateNamed(
      { ok: true, halted: false, was_halted: true, previous_reason: 7 },
      'PhoneHaltClearResponse',
      spec,
    ).length).toBeGreaterThan(0);
  });
});

// ════════════════════════════════════════════════════════════════════
//  0045 / M-10 — THE HEARTBEAT'S DOCUMENTED BODIES ARE THE BODIES IT SENDS
// ════════════════════════════════════════════════════════════════════
//
// `references only component schemas that exist` proves the heartbeat's refs
// RESOLVE. That is the whole of what the suite used to know about them, and
// resolving is not satisfying: 400 and 500 both pointed at
// `PhoneAttemptHeartbeatResponse`, whose `status` is `enum: [ok, lease_lost]`
// under `additionalProperties: false`, while the route answers
// `invalid_request` and `phone_heartbeat_error`. The schema's own description
// said in as many words that those are not members of the enum — while the
// responses pointed at it. A consumer generated from that spec rejects every
// 400 and every 500 the route emits, and nothing in this file could see it,
// because a $ref that resolves is all a ref-existence test asks for.
//
// So this block drives the REAL route for each documented status and validates
// the live body against WHATEVER SCHEMA THE SPEC NAMES for that status. It is
// deliberately not written against schema names: reading the ref out of the
// document is what makes re-pointing a response at a schema it cannot satisfy
// fail here rather than in a consumer's generated client.

describe('0045 M-10 — every documented heartbeat status validates against the schema the spec names', () => {
  const HEARTBEAT_PATH = '/api/internal/phone/attempt/heartbeat';
  const SECRET = process.env.WORKER_CONTEXT_SECRET as string;
  const HB_ATTEMPT = '00000000-0000-4000-8000-0000000000c1';
  const HB_SESSION = '00000000-0000-4000-8000-0000000000c2';
  const HB_NOW = new Date('2026-08-23T18:31:00Z');

  /** The schema `$ref` the SPEC names for one response status. */
  function refFor(status: string): string {
    const paths = (spec as YMap).paths as YMap;
    const op = (paths[HEARTBEAT_PATH] as YMap).post as YMap;
    const responses = op.responses as YMap;
    const entry = responses[status] as YMap | undefined;
    expect(entry, `${HEARTBEAT_PATH} documents no ${status} response`).toBeDefined();
    const json = ((entry!.content as YMap)['application/json']) as YMap;
    const ref = (json.schema as YMap).$ref as string;
    expect(typeof ref, `${status} has no schema $ref`).toBe('string');
    return ref;
  }

  function heartbeatApp(heartbeatAttemptByEpoch: unknown): express.Express {
    const a = express();
    a.use(express.json());
    a.use('/api/internal/phone', createPhoneWorkerRouter({
      stores: { heartbeatAttemptByEpoch } as never,
      configSource: { PHONE_SCREENING_ENABLED: 'true' } as never,
      now: () => HB_NOW,
    }));
    return a;
  }

  const BODY = { attempt_id: HB_ATTEMPT, session_id: HB_SESSION, epoch: 0 };

  it('200 ok — the renewal body matches PhoneAttemptHeartbeatResponse, cadence and all', async () => {
    const app = heartbeatApp(async () => ({ status: 'ok' as const }));
    const res = await request(app)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${SECRET}`)
      .send(BODY);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    // The cadence really is present, so the property was validated rather
    // than skipped over an absent optional field.
    expect(typeof res.body.next_heartbeat_seconds).toBe('number');
    expect(validateResponseBody(res.body, refFor('200'), spec)).toEqual([]);
  });

  it('200 lease_lost — the terminal verdict carries NO cadence, and that is documented', async () => {
    const app = heartbeatApp(async () => ({ status: 'lease_lost' as const }));
    const res = await request(app)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${SECRET}`)
      .send(BODY);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('lease_lost');
    // Deliberately absent: a worker that has lost its lease must not be able
    // to keep beating on it.
    expect(res.body.next_heartbeat_seconds).toBeUndefined();
    expect(validateResponseBody(res.body, refFor('200'), spec)).toEqual([]);
  });

  it('400 invalid_request — the LEASE TOKEN case, and it must validate against the documented 400', async () => {
    // The exact rejection the request schema's additionalProperties:false
    // exists for. Before M-10 the documented 400 was
    // PhoneAttemptHeartbeatResponse and this body violated its status enum.
    const app = heartbeatApp(async () => {
      throw new Error('the RPC must never be reached for a malformed body');
    });
    const res = await request(app)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${SECRET}`)
      .send({ ...BODY, lease_token: 'must-not-ride-on-this-route' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, status: 'invalid_request' });
    expect(validateResponseBody(res.body, refFor('400'), spec)).toEqual([]);
  });

  it('500 phone_heartbeat_error — a thrown store call, validated against the documented 500', async () => {
    const app = heartbeatApp(async () => { throw new Error('rpc_boom'); });
    const res = await request(app)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${SECRET}`)
      .send(BODY);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, status: 'phone_heartbeat_error' });
    // Sanitized: no driver message reaches the wire.
    expect(JSON.stringify(res.body)).not.toContain('rpc_boom');
    expect(validateResponseBody(res.body, refFor('500'), spec)).toEqual([]);
  });

  it('500 phone_heartbeat_error — an UNRECOGNISED RPC status takes the same documented path', async () => {
    // The other 500. An answer this build does not understand must stay
    // retryable rather than being folded into lease_lost.
    const app = heartbeatApp(async () => ({ status: 'some_future_status' as never }));
    const res = await request(app)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${SECRET}`)
      .send(BODY);

    expect(res.status).toBe(500);
    expect(res.body.status).toBe('phone_heartbeat_error');
    expect(JSON.stringify(res.body)).not.toContain('some_future_status');
    expect(validateResponseBody(res.body, refFor('500'), spec)).toEqual([]);
  });

  it('401 and 403 really are PhoneWorkerError-shaped, which is why 400/500 are not', async () => {
    // The contrast that makes the new schema necessary rather than tidy: the
    // auth refusals answer {ok, error} and the route's own refusals answer
    // {ok, status}. One schema cannot document both under
    // additionalProperties:false.
    const app = heartbeatApp(async () => ({ status: 'ok' as const }));

    const anonymous = await request(app).post(HEARTBEAT_PATH).send(BODY);
    expect(anonymous.status).toBe(401);
    expect(validateResponseBody(anonymous.body, refFor('401'), spec)).toEqual([]);

    const wrong = await request(app)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${'x'.repeat(SECRET.length)}`)
      .send(BODY);
    expect(wrong.status).toBe(403);
    expect(validateResponseBody(wrong.body, refFor('403'), spec)).toEqual([]);
  });

  it('503 — the disabled deployment answers PhoneWorkerError, as documented', async () => {
    const a = express();
    a.use(express.json());
    a.use('/api/internal/phone', createPhoneWorkerRouter({
      stores: {} as never,
      configSource: {} as never,
      now: () => HB_NOW,
    }));
    const res = await request(a)
      .post(HEARTBEAT_PATH)
      .set('authorization', `Bearer ${SECRET}`)
      .send(BODY);

    expect(res.status).toBe(503);
    expect(validateResponseBody(res.body, refFor('503'), spec)).toEqual([]);
  });

  it('the 200 enum stayed CLOSED — the repair was a new schema, not a widened verdict', () => {
    // The other way to make the 400/500 refs "valid" is to add
    // invalid_request and phone_heartbeat_error to the 200's enum. That is
    // the wrong repair and this pins it out: lease_lost is the one answer
    // that terminates a live call, and a retryable code sharing its
    // vocabulary is how a transient 500 ends a conversation.
    const schemas = ((spec as YMap).components as YMap).schemas as YMap;
    const ok = (((schemas.PhoneAttemptHeartbeatResponse as YMap).properties as YMap)
      .status as YMap).enum as YValue[];
    expect(ok).toEqual(['ok', 'lease_lost']);

    const err = (((schemas.PhoneAttemptHeartbeatError as YMap).properties as YMap)
      .status as YMap).enum as YValue[];
    expect(err).toEqual(['invalid_request', 'phone_heartbeat_error']);
    // DISJOINT, in both directions.
    for (const v of err) expect(ok).not.toContain(v);
    for (const v of ok) expect(err).not.toContain(v);
    // And the error body is strict, so a driver message cannot ride along.
    expect((schemas.PhoneAttemptHeartbeatError as YMap).additionalProperties).toBe(false);
  });

  it('NEGATIVE CONTROL — the validator would have caught the old refs', () => {
    // Without this the block above could pass against a spec that pointed
    // 400 and 500 anywhere at all. Validating the live 400 body against the
    // schema the OLD spec named must produce errors.
    const invalid = { ok: false, status: 'invalid_request' };
    expect(validateResponseBody(invalid, 'PhoneAttemptHeartbeatResponse', spec).length)
      .toBeGreaterThan(0);
    const failed = { ok: false, status: 'phone_heartbeat_error' };
    expect(validateResponseBody(failed, 'PhoneAttemptHeartbeatResponse', spec).length)
      .toBeGreaterThan(0);
    // ...and PhoneWorkerError, the other candidate, is wrong for the same
    // body in the opposite direction: it demands `error` and forbids
    // `status`.
    expect(validateResponseBody(invalid, 'PhoneWorkerError', spec).length)
      .toBeGreaterThan(0);
    // CONTROL: the schema the spec now names accepts both.
    expect(validateResponseBody(invalid, 'PhoneAttemptHeartbeatError', spec)).toEqual([]);
    expect(validateResponseBody(failed, 'PhoneAttemptHeartbeatError', spec)).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════
//  M017 (ADR-0018) — intake_type / intakeType / profileOutcome
//
//  Every addition is OPTIONAL (absent = an older API) and nullable, and the
//  enums are the 0130 CHECK vocabularies, read from the migration itself so
//  the spec, the projection and the database cannot drift apart.
// ════════════════════════════════════════════════════════════════════

describe('M017 — intake type and profile outcome contract', () => {
  const MIGRATION_0130 = resolve(__dirname, '../../../supabase/migrations/0130_ashby_phone_parsing_intake.sql');
  const migration = readFileSync(MIGRATION_0130, 'utf8');

  /** The quoted values of one inline CHECK in the 0130 migration. */
  function checkVocabulary(constraint: string, column: string): string[] {
    const m = new RegExp(`${constraint} check \\((?:${column} is null or )?${column} in \\(([^)]*)\\)\\)`).exec(migration);
    expect(m, constraint).not.toBeNull();
    return [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  }

  const schemas = (spec.components as YMap).schemas as YMap;
  const prop = (schema: string, name: string): YMap =>
    ((schemas[schema] as YMap).properties as YMap)[name] as YMap;

  const INTAKE = ['resume_parsing', 'phone_parsing'];
  const PROFILE_OUTCOMES = checkVocabulary('chk_ashby_application_links_profile_outcome', 'profile_outcome');

  it('the enums equal the 0130 CHECK vocabularies, everywhere they appear', () => {
    expect(checkVocabulary('chk_ashby_application_links_intake_type', 'intake_type')).toEqual(INTAKE);
    expect(PROFILE_OUTCOMES).toHaveLength(17);
    for (const [schema, name] of [
      ['CandidateListItem', 'intake_type'], ['Candidate', 'intake_type'],
      ['AshbyMcWorkflow', 'intakeType'], ['AshbyCandidateWorkflow', 'intakeType'],
    ] as const) {
      expect(prop(schema, name).enum, `${schema}.${name}`).toEqual(INTAKE);
    }
    for (const schema of ['AshbyMcWorkflow', 'AshbyCandidateWorkflow']) {
      expect(prop(schema, 'profileOutcome').enum, schema).toEqual(PROFILE_OUTCOMES);
    }
    // The projection's closed list is the same vocabulary, in the same order.
    expect([...ASHBY_PROFILE_OUTCOMES]).toEqual(PROFILE_OUTCOMES);
  });

  it('every addition is optional and nullable — nothing joins `required`', () => {
    for (const [schema, names] of [
      ['CandidateListItem', ['intake_type']],
      ['Candidate', ['intake_type', 'ashby_phone_applied_at']],
      ['AshbyMcWorkflow', ['intakeType', 'profileOutcome']],
      ['AshbyCandidateWorkflow', ['intakeType', 'profileOutcome']],
    ] as const) {
      const required = ((schemas[schema] as YMap).required ?? []) as YValue[];
      for (const name of names) {
        expect(required, `${schema}.${name}`).not.toContain(name);
        expect(prop(schema, name).nullable, `${schema}.${name}`).toBe(true);
      }
    }
    expect(prop('Candidate', 'ashby_phone_applied_at').format).toBe('date-time');
    // The two workflow schemas stay exact: the additions had to be declared.
    expect((schemas.AshbyMcWorkflow as YMap).additionalProperties).toBe(false);
    expect((schemas.AshbyCandidateWorkflow as YMap).additionalProperties).toBe(false);
  });

  it('GET /api/candidates → CandidateListItem carries intake_type (null, a value, or absent)', async () => {
    configureTables({
      candidates: ok([
        { ...mockCandidateListItem, resume_id: UUID_3 },
        { ...mockCandidateListItem, id: UUID_1 },
      ]),
      ashby_application_links: ok([
        { candidate_id: UUID_1, updated_at: T_2026, job_mapping_id: null, intake_type: 'phone_parsing', ashby_resume_ingestions: { state: 'queued' } },
      ]),
    });
    const app = createContractApp();
    const res = await request(app).get('/api/candidates').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    // UUID_2: no link, a resume on file (dashboard upload). UUID_1: phone parsing.
    expect(res.body.map((r: { intake_type: unknown }) => r.intake_type)).toEqual(['resume_parsing', 'phone_parsing']);
    expect(res.body[1].resume_review).toBeNull();
    for (const row of res.body) expect(validateNamed(row, 'CandidateListItem', spec)).toEqual([]);
    const { intake_type: _intake, ...withoutIntake } = res.body[0];
    expect(validateNamed(withoutIntake, 'CandidateListItem', spec)).toEqual([]);
    expect(validateNamed({ ...res.body[0], intake_type: null }, 'CandidateListItem', spec)).toEqual([]);
    expect(validateNamed({ ...res.body[0], intake_type: 'bogus' }, 'CandidateListItem', spec)).not.toEqual([]);
  });

  it('GET /api/candidates/{id} → CandidateDetail carries intake_type and ashby_phone_applied_at', async () => {
    configureTables({
      candidates: ok({ ...mockCandidateRow, resume_id: null, ashby_phone_applied_at: T_2026 }),
      call_sessions: ok([mockSessionRow]),
      assessments: ok([mockAssessmentRecord]),
      ashby_application_links: ok({ intake_type: 'phone_parsing' }),
    });
    const app = createContractApp();
    const res = await request(app).get(`/api/candidates/${UUID_2}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.candidate).toMatchObject({ intake_type: 'phone_parsing', ashby_phone_applied_at: T_2026 });
    expect(validateResponseBody(res.body, 'CandidateDetail', spec)).toEqual([]);
    const bad = { ...res.body, candidate: { ...res.body.candidate, intake_type: 'bogus' } };
    expect(validateResponseBody(bad, 'CandidateDetail', spec)).not.toEqual([]);
    const badTime = { ...res.body, candidate: { ...res.body.candidate, ashby_phone_applied_at: 'yesterday' } };
    expect(validateResponseBody(badTime, 'CandidateDetail', spec)).not.toEqual([]);
  });

  it('GET /api/integrations/ashby/review/{applicationLinkId} → the same envelope carries intake_type', async () => {
    configureTables({
      ashby_application_links: ok({ candidate_id: UUID_2, intake_type: 'resume_parsing' }),
      candidates: ok(mockCandidateRow),
      call_sessions: ok([mockSessionRow]),
      assessments: ok([mockAssessmentRecord]),
    });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/integrations/ashby/review/${UUID_1}`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.candidate.intake_type).toBe('resume_parsing');
    expect(validateResponseBody(res.body, 'CandidateDetail', spec)).toEqual([]);
  });

  it('GET /api/candidates/{id}/ashby-workflow → AshbyCandidateWorkflow carries intakeType and profileOutcome', async () => {
    configureTables({
      candidates: ok({ id: UUID_2 }),
      ashby_application_links: ok([
        {
          lifecycle: 'imported', terminal_state: null, session_id: null, updated_at: T_2026,
          intake_type: 'phone_parsing', profile_outcome: 'number_placeholder',
          ashby_resume_ingestions: [{ state: 'queued' }], ashby_operations: [],
        },
      ]),
    });
    const app = createContractApp();
    const res = await request(app)
      .get(`/api/candidates/${UUID_2}/ashby-workflow`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.workflow).toMatchObject({ intakeType: 'phone_parsing', profileOutcome: 'number_placeholder' });
    expect(validateResponseBody(res.body, 'AshbyCandidateWorkflowResponse', spec)).toEqual([]);
    const { intakeType: _i, profileOutcome: _p, ...older } = res.body.workflow;
    expect(validateResponseBody({ ...res.body, workflow: older }, 'AshbyCandidateWorkflowResponse', spec)).toEqual([]);
    const bogus = { ...res.body, workflow: { ...res.body.workflow, profileOutcome: 'dialled' } };
    expect(validateResponseBody(bogus, 'AshbyCandidateWorkflowResponse', spec)).not.toEqual([]);
  });

  it('AshbyMcWorkflow documents both fields under additionalProperties:false', () => {
    const workflow = {
      applicationLinkId: UUID_1, externalApplicationId: 'app_1', externalJobId: null,
      lifecycle: 'imported', terminalState: null, ingestionState: 'queued', operations: [],
      sessionStatus: null, intakeType: 'phone_parsing', profileOutcome: 'applied', updatedAt: T_2026,
    };
    expect(validateNamed(workflow, 'AshbyMcWorkflow', spec)).toEqual([]);
    expect(validateNamed({ ...workflow, intakeType: null, profileOutcome: null }, 'AshbyMcWorkflow', spec)).toEqual([]);
    expect(validateNamed({ ...workflow, intakeType: 'manual' }, 'AshbyMcWorkflow', spec)).not.toEqual([]);
    expect(validateNamed({ ...workflow, profileOutcome: 'dialled' }, 'AshbyMcWorkflow', spec)).not.toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════
//  Structured Lexy bots, slice S4 (design v3 3.1, 3.2, 3.3): the builder
//  routes are dark behind R1_STRUCTURED_BUILDER, their live answers match
//  the documented schemas, and the worker ledger keeps its own boundary.
// ════════════════════════════════════════════════════════════════════

describe('structured Lexy bots (S4): builder routes and the worker ledger', () => {
  const BOT_ID = UUID_3;
  const botRow = (): Record<string, unknown> => {
    const { script, scorecard } = starterDraft();
    return {
      id: BOT_ID, name: 'Applied AI screen', bot_type: 'structured', status: 'draft', owner_id: ADMIN.id,
      max_minutes: 30, role_name: '', job_description: '', candidate_facts: '',
      draft_script: script, draft_scorecard: scorecard, draft_revision: 1, draft_valid: false,
      latest_version_id: null, created_by: ADMIN.id, updated_by: ADMIN.id,
      created_at: T_2026, updated_at: T_2026, archived_at: null, archived_by: null,
    };
  };

  it('every builder route answers 404 not_enabled while R1_STRUCTURED_BUILDER is off', async () => {
    const app = createContractApp();
    for (const path of ['/api/r1-bots', `/api/r1-bots/${BOT_ID}`, '/api/r1-bots/job-options']) {
      const res = await request(app).get(path).set('Authorization', AUTH_HEADER);
      expect(res.status, path).toBe(404);
      expect(res.body).toEqual({ error: 'not_enabled' });
      expect(validateNamed(res.body, 'R1BotError', spec)).toEqual([]);
    }
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('GET /api/r1-bots → R1BotListResponse (the built-in mock call listed, no row for it)', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    configureTables({ r1_bots: ok([botRow()]), r1_bot_job_attachments: ok([]), r1_bot_versions: ok([]) });
    const app = createContractApp();
    const res = await request(app).get('/api/r1-bots').set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'R1BotListResponse', spec)).toEqual([]);
    expect(res.body.roleplay).toEqual({ name: 'Mock call role-play', built_in: true });
    expect(res.body.bots[0]).toMatchObject({ id: BOT_ID, status: 'draft', can_edit: true, jobs_count: 0, latest_version: null });
    // Negative control: a field the spec does not document fails the exact schema.
    expect(validateResponseBody({ ...res.body, bots: [{ ...res.body.bots[0], secret: 1 }] }, 'R1BotListResponse', spec)).not.toEqual([]);
  });

  it('GET /api/r1-bots/{id} → R1Bot with the starter draft, its publish issues and the estimate', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    configureTables({ r1_bots: ok(botRow()), r1_bot_job_attachments: ok([]) });
    const app = createContractApp();
    const res = await request(app).get(`/api/r1-bots/${BOT_ID}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(validateResponseBody(res.body, 'R1Bot', spec)).toEqual([]);
    expect(res.body.draft.valid).toBe(false);
    expect(res.body.draft.errors.map((e: { code: string }) => e.code)).toContain('role_name_required');
    // No time pressure (rulings R2.1): the estimate has no limit; max_minutes stays only as the retired 30.
    expect(res.body.estimate).not.toHaveProperty('max_minutes');
    expect(res.body.estimate.over_safety_stop).toBe(false);
    expect(res.body.max_minutes).toBe(30);
  });

  it('GET /api/me carries lexy_bots only while the builder is on', async () => {
    const app = createContractApp();
    const off = await request(app).get('/api/me').set('Authorization', AUTH_HEADER);
    expect(off.body).not.toHaveProperty('lexy_bots');
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    const on = await request(app).get('/api/me').set('Authorization', AUTH_HEADER);
    expect(on.body.lexy_bots).toBe(true);
    expect(validateResponseBody(on.body, 'MeResponse', spec)).toEqual([]);
  });

  it('POST /api/internal/r1/structured/ledger keeps the worker bearer and validates the ledger before any read', async () => {
    const app = createUnauthedApp();
    const anonymous = await request(app).post('/api/internal/r1/structured/ledger').send({});
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toEqual({ error: 'authentication_required' });
    const bad = await request(app)
      .post('/api/internal/r1/structured/ledger')
      .set('Authorization', `Bearer ${process.env.WORKER_CONTEXT_SECRET}`)
      .send({ room: ROOM_NAME, seq: 1, final: false, ledger: { schema: 2 } });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_ledger' });
    expect(mockFrom).not.toHaveBeenCalled();
  });
});

describe('TA-pending assistant summary (M060): the configured accent lens', () => {
  it('GET /api/ta-pending-agent documents accent = audio | transcript | off, required, and nothing else', () => {
    const op = ((spec.paths as YMap)['/api/ta-pending-agent'] as YMap).get as YMap;
    const schema = ((((op.responses as YMap)['200'] as YMap).content as YMap)['application/json'] as YMap).schema as YMap;
    const base = { enabled: true, pending: 3, running_run_id: '00000000-0000-4000-8000-000000000123' };
    for (const accent of ['audio', 'transcript', 'off']) expect(validateSchema({ ...base, accent }, schema, spec), accent).toEqual([]);
    expect(validateSchema({ ...base, accent: 'on' }, schema, spec)).not.toEqual([]);
    expect(validateSchema({ ...base, accent: false }, schema, spec)).not.toEqual([]);
    expect(validateSchema(base, schema, spec)).not.toEqual([]);
    expect(validateSchema({ ...base, accent: 'audio', score: 0.5 }, schema, spec)).not.toEqual([]);
  });
});
