/**
 * MIG-06 / REC-03/04/05 (Phase 7 L5): test suite for
 *   - GET /api/recordings/:sessionId/download
 *     (recruiter download + revocation/quarantine/deleted gate)
 *   - POST /api/livekit/:sessionId/recording (hardened upload path)
 *   - POST /api/livekit/grant/recording (route-shadow fixed)
 *
 * Covers (negative controls are asserted as designed):
 *   - route absent from PUBLIC_ROUTES; unauthenticated 401; inactive 403
 *   - admin/interviewer/viewer read-all 200, whoever owns the session; an unknown role 403
 *   - malformed session id 400; missing object key 404
 *   - deleted tombstone → 404; quarantined → 409; revoked → 403 (download + grant mint)
 *   - signing failure → redacted stable 500
 *   - upload: 413 oversize (multer LIMIT_FILE_SIZE, not 500)
 *   - upload: 415 spoofed magic / MIME↔extension mismatch / polyglot
 *   - upload: 200 valid WebM/OGG/MP3/M4A fixtures
 *   - upload: 422 EICAR (test scanner) + prod fail-closed scanner
 *   - upload: 403 cross-session grant; 401 no-grant-no-owner; 200 owner recruiter;
 *     403 non-owner interviewer; 409 second upload (quota)
 *   - integrity: sha256/size/content_type/provenance/verified_at persisted +
 *     'uploaded' event row
 *   - quarantine: tampered-digest fixture → recording_quarantined=true +
 *     mismatch_quarantined event; download → 409 (no signed URL)
 *   - route-shadow: POST /grant/recording reaches the real handler (no 400 shadow)
 *
 * Supabase is mocked (repo convention) so the route never touches a live DB.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { createApp } from '../app.js';
import { isPublicRoute, PUBLIC_ROUTES } from '../lib/auth.js';
import { env } from '../lib/env.js';
import { setRateLimitStore, MemoryRateLimitStore } from '../lib/rate-limit.js';
import { vi } from 'vitest';

const { mockFinalizeAuthoritativeRecording, mockFinalizeWorkerAttemptRecording } = vi.hoisted(() => ({
  mockFinalizeAuthoritativeRecording: vi.fn(),
  mockFinalizeWorkerAttemptRecording: vi.fn(),
}));
vi.mock('../lib/recording-egress.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/recording-egress.js')>();
  return {
    ...actual,
    finalizeAuthoritativeRecording: mockFinalizeAuthoritativeRecording,
    finalizeWorkerInbandAttemptRecording: mockFinalizeWorkerAttemptRecording,
  };
});

// ── Supabase mock (chainable query builder + storage) ────────────────

const mockFrom = vi.fn();
const mockUpload = vi.fn();
const mockCreateSignedUrl = vi.fn();
const mockDownload = vi.fn();
const mockRemove = vi.fn();
const mockRpc = vi.fn();
const mockAuthGetUser = vi.fn();
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
    auth: { getUser: (...a: unknown[]) => mockAuthGetUser(...a) },
    storage: {
      from: (..._args: unknown[]) => ({
        upload: (...a: unknown[]) => mockUpload(...a),
        createSignedUrl: (...a: unknown[]) => mockCreateSignedUrl(...a),
        download: (...a: unknown[]) => mockDownload(...a),
        remove: (...a: unknown[]) => mockRemove(...a),
      }),
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

/** Chainable Supabase query-builder mock that resolves to `value` and
 *  records insert/update payloads for later assertions. */
function chain(value: unknown, insertCalls: unknown[], updateCalls: unknown[]) {
  const c: Record<string, unknown> = {};
  const methods = ['select', 'insert', 'update', 'delete', 'upsert', 'eq', 'in', 'is', 'single', 'maybeSingle', 'order', 'limit'];
  for (const m of methods) {
    c[m] = (...args: unknown[]) => {
      if (m === 'insert') insertCalls.push(args[0]);
      if (m === 'update') updateCalls.push(args[0]);
      return chain(value, insertCalls, updateCalls);
    };
  }
  c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(value).then(resolve);
  c.catch = (reject: (e: unknown) => unknown) => Promise.resolve(value).catch(reject);
  return c;
}

let insertCalls: unknown[] = [];
let updateCalls: unknown[] = [];

/** Configure per-table resolved values (Supabase response shape). Missing
 *  tables resolve { data: null, error: null }. Values are the row(s). */
function configureTables(config: Record<string, unknown>) {
  mockFrom.mockImplementation((table: string) => {
    const v = config[table];
    const resolved = v === undefined ? { data: null, error: null } : { data: v, error: null };
    return chain(resolved, insertCalls, updateCalls);
  });
}

// ── Fixtures ──────────────────────────────────────────────────────────

const VALID_SESSION = '00000000-0000-4000-8000-000000000001';
const OTHER_SESSION = '00000000-0000-4000-8000-000000000002';
const OBJECT_KEY = 'sessions/00000000-0000-4000-8000-000000000001/recording.webm';
const SIGNED_URL = 'https://storage.example.invalid/signed/recording.webm?token=x';
const GRANT_TOKEN = 'a'.repeat(64);

const GRANT_PAYLOAD = {
  candidate_id: '00000000-0000-4000-8000-000000000021',
  session_id: VALID_SESSION,
  room_name: `screening-${VALID_SESSION}`,
  expires_at: '2099-01-01T00:00:00.000Z',
  consumed_at: null,
  revoked_at: null,
};

const UPLOAD_SESSION = {
  id: VALID_SESSION,
  owner_id: 'interviewer-1',
  recording_object_key: null,
  recording_sha256: null,
};

// Synthetic minimal audio fixtures — valid magic bytes only (no real media).
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
function webmBuf(extra = 'demo-webm-payload'): Buffer {
  return Buffer.concat([WEBM_MAGIC, Buffer.from(extra)]);
}
function oggBuf(): Buffer {
  return Buffer.concat([Buffer.from('OggS'), Buffer.from('demo-ogg-payload')]);
}
function mp3Buf(): Buffer {
  return Buffer.concat([
    Buffer.from('ID3'),
    Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00]),
    Buffer.from('demo-mp3-payload'),
  ]);
}
function mp4Buf(): Buffer {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from('ftypisom'),
    Buffer.from('demo-m4a-payload'),
  ]);
}

// JWT-shaped token whose payload decodes to {"sub":"user-001","aal":"aal2"}.
const JWT_AAL2 =
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH_HEADER = `Bearer ${JWT_AAL2}`;

/** authDeps that resolve a given app role + active flag with an AAL2 JWT. */
function authAs(role: 'admin' | 'interviewer' | 'viewer', userId: string, active = true) {
  return {
    getUser: async () => ({
      data: {
        user: {
          id: userId,
          email: `${role}@test.invalid`,
          app_metadata: { app_role: role, org_id: null, active: true },
        },
      },
      error: null,
    }),
    resolveMembership: async () => ({ role, active }),
  };
}

function createTestApp(authDeps?: any) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps,
    auditSinkOverride: async () => {}, // silent audit
  });
}

describe('GET /api/recordings/:sessionId/download', () => {
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore(100_000));
    mockFrom.mockReset();
    mockUpload.mockReset();
    mockCreateSignedUrl.mockReset();
    mockDownload.mockReset();
    mockRemove.mockReset();
    mockRpc.mockReset();
    mockFinalizeAuthoritativeRecording.mockReset();
    mockFinalizeAuthoritativeRecording.mockResolvedValue('pending');
    insertCalls = [];
    updateCalls = [];
    configureTables({});
    mockCreateSignedUrl.mockResolvedValue({ data: null, error: { message: 'no' } });
    mockRemove.mockResolvedValue({ data: null, error: null });
    // Default RPC: finalize_recording_upload → ok, quarantine_recording → quarantined
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'finalize_recording_upload') {
        return Promise.resolve({ data: { status: 'ok' }, error: null });
      }
      if (fn === 'quarantine_recording'
          || fn === 'quarantine_phone_attempt_recording') {
        return Promise.resolve({ data: { status: 'quarantined' }, error: null });
      }
      return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
    });
  });

  // ── Route not public ──────────────────────────────────────────────
  it('is not in PUBLIC_ROUTES', () => {
    const found = PUBLIC_ROUTES.some(
      (r) => r.method === 'GET' && r.path.startsWith('/api/recordings'),
    );
    expect(found).toBe(false);
  });

  it('is not identified as public by isPublicRoute', () => {
    expect(isPublicRoute('GET', '/api/recordings/0000/download')).toBe(false);
  });

  // ── Unauthenticated 401 ───────────────────────────────────────────
  it('returns 401 when no auth token is provided', async () => {
    const app = createTestApp();
    const res = await request(app).get(`/api/recordings/${VALID_SESSION}/download`);
    expect(res.status).toBe(401);
    expect(res.body.error.type).toBe('authentication_error');
  });

  // ── Inactive membership 403 (auth middleware) ─────────────────────
  it('returns 403 when membership is inactive', async () => {
    const app = createTestApp(authAs('admin', 'admin-1', false));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(403);
  });

  // ── Interviewer: any session (M056) ───────────────────────────────
  it.each([['someone else', 'someone-else'], ['nobody', null]])('returns a signed URL to an interviewer for a session owned by %s', async (_label, owner) => {
    configureTables({
      call_sessions: { owner_id: owner, recording_object_key: OBJECT_KEY },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('interviewer', 'interviewer-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
  });

  it('answers an interviewer 404 for a session that does not exist, as an admin', async () => {
    configureTables({});
    const app = createTestApp(authAs('interviewer', 'interviewer-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // ── Interviewer owner 200 ─────────────────────────────────────────
  it('returns a signed URL when interviewer owns the session', async () => {
    configureTables({
      call_sessions: { owner_id: 'interviewer-1', recording_object_key: OBJECT_KEY },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('interviewer', 'interviewer-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
  });

  // ── FIX 6b (SE-call RCA 2026-09-07): sniffed content type, not key ext ──
  it('serves the download extension from the sniffed content type when OGG bytes sit at an .mp3 key', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        // The worker's raw-OGG transcode-failure fallback: OGG bytes, .mp3 key.
        recording_object_key: `${VALID_SESSION}-recorder.mp3`,
        recording_content_type: 'audio/ogg',
      },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    // The signed URL is minted for the UNCHANGED key (key contract untouched),
    // with a Content-Disposition filename whose extension comes from the type.
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(
      `${VALID_SESSION}-recorder.mp3`,
      expect.any(Number),
      { download: `recording-${VALID_SESSION}.ogg` },
    );
    expect(res.body.content_type).toBe('audio/ogg');
  });

  it('labels a clean MP3 download .mp3 from its sniffed type', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: `${VALID_SESSION}-recorder.mp3`,
        recording_content_type: 'audio/mpeg',
      },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(
      `${VALID_SESSION}-recorder.mp3`,
      expect.any(Number),
      { download: `recording-${VALID_SESSION}.mp3` },
    );
    expect(res.body.content_type).toBe('audio/mpeg');
  });

  it('preserves the exact legacy mint when no sniffed content type exists', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_content_type: null,
      },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    // No forced filename, no content_type field — byte-identical behavior
    // (the two-argument mint the pre-fix route always made).
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(OBJECT_KEY, expect.any(Number));
    expect(res.body).toEqual({ url: SIGNED_URL });
  });

  // ── Viewer read-all 200 ───────────────────────────────────────────
  it('allows an active viewer to read any session (200)', async () => {
    configureTables({
      call_sessions: { owner_id: 'someone-else', recording_object_key: OBJECT_KEY },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('viewer', 'viewer-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(403);
    expect(res.body.url).toBe(SIGNED_URL);
  });

  // ── Admin read-all 200; never persists the URL ────────────────────
  it('returns a signed URL for admin and never writes it back to the DB', async () => {
    configureTables({
      call_sessions: { owner_id: 'someone-else', recording_object_key: OBJECT_KEY },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
    // The signed URL must be minted on-demand, not read from a durable column.
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(OBJECT_KEY, expect.any(Number));
    // Only the call_sessions SELECT should touch the DB — no insert/update.
    for (const call of mockFrom.mock.calls) {
      expect(call[0]).toBe('call_sessions');
    }
  });

  // ── Malformed session ID 400 ──────────────────────────────────────
  it('returns 400 for malformed session ID', async () => {
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get('/api/recordings/not-a-uuid/download')
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe('validation_error');
  });

  // ── Missing object key 404 ────────────────────────────────────────
  it('returns 404 when session has no recording_object_key or linked Egress', async () => {
    configureTables({
      call_sessions: { owner_id: 'admin-1', recording_object_key: null },
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(mockFinalizeAuthoritativeRecording).not.toHaveBeenCalled();
  });

  it('returns recording_processing while a completed linked Egress is settling', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1', status: 'completed', mode: 'browser',
        recording_object_key: null, recording_egress_id: 'egress-1',
        recording_egress_status: 'active',
      },
    });
    mockFinalizeAuthoritativeRecording.mockResolvedValue('pending');
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(res.body.error.type).toBe('recording_processing');
    expect(mockFinalizeAuthoritativeRecording).toHaveBeenCalledWith(VALID_SESSION);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('recovers a completed Egress on explicit download and then mints the URL', async () => {
    const missing = {
      owner_id: 'admin-1', status: 'completed', mode: 'browser',
      recording_object_key: null, recording_egress_id: 'egress-1',
      recording_egress_status: 'active', recording_deleted_at: null,
      recording_revoked_at: null, recording_quarantined: false,
    };
    const ready = {
      ...missing,
      recording_object_key: OBJECT_KEY,
      recording_sha256: null,
      recording_size_bytes: 128,
      recording_egress_status: 'complete',
    };
    let sessionReads = 0;
    mockFrom.mockImplementation((table: string) => {
      const data = table === 'call_sessions' && sessionReads++ === 0 ? missing : ready;
      return chain({ data, error: null }, insertCalls, updateCalls);
    });
    mockFinalizeAuthoritativeRecording.mockResolvedValue('ready');
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });

    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
    expect(mockFinalizeAuthoritativeRecording).toHaveBeenCalledTimes(1);
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(OBJECT_KEY, expect.any(Number));
  });

  it('fails closed without minting when Egress recovery errors', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1', status: 'completed', mode: 'browser',
        recording_object_key: null, recording_egress_id: 'egress-1',
        recording_egress_status: 'active',
      },
    });
    mockFinalizeAuthoritativeRecording.mockRejectedValue(new Error('synthetic failure'));
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(503);
    expect(res.body.error.type).toBe('recording_processing');
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // ── Deleted tombstone 404 (REC-06 forward-compat) ────────────────
  it('returns 404 when the recording is tombstoned (recording_deleted_at set)', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_deleted_at: '2026-01-01T00:00:00.000Z',
        recording_quarantined: false,
        recording_revoked_at: null,
      },
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // ── Quarantined 409 (REC-04: never serve) ────────────────────────
  it('returns 409 and never mints a signed URL for a quarantined recording', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_quarantined: true,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // ── Revoked 403 (REC-05: deny new mints within TTL) ──────────────
  it('returns 403 when the recording is revoked', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_revoked_at: '2026-01-01T00:00:00.000Z',
        recording_quarantined: false,
        recording_deleted_at: null,
      },
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(403);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // ── Signing failure → redacted stable 500 ─────────────────────────
  it('returns a redacted 500 when signing fails', async () => {
    configureTables({
      call_sessions: { owner_id: 'admin-1', recording_object_key: OBJECT_KEY },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: null, error: { message: 'boom secret detail' } });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(500);
    // Error is stable and never echoes the signing failure detail.
    expect(JSON.stringify(res.body)).not.toContain('boom secret detail');
  });

  // ── REC-04 download-time re-verification (F1 repair) ─────────────
  // Untampered object → re-verify passes → mint proceeds (200).
  it('mints a signed URL when the stored bytes hash to the persisted sha256 (200)', async () => {
    const buf = webmBuf();
    const sha = createHash('sha256').update(buf).digest('hex');
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: sha,
        recording_size_bytes: buf.length,
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockDownload.mockResolvedValue({ data: new Blob([new Uint8Array(buf)]), error: null });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
    // The object was fetched and re-hashed before the mint.
    expect(mockDownload).toHaveBeenCalledWith(OBJECT_KEY);
    expect(mockCreateSignedUrl).toHaveBeenCalled();
  });

  // Tampered at-rest bytes → 409 quarantine + mismatch event, no signed URL.
  it('quarantines a tampered at-rest object (409) via atomic RPC, never mints', async () => {
    const storedSha = 'f'.repeat(64); // persisted digest ≠ tampered bytes
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: storedSha,
        recording_size_bytes: 16,
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockDownload.mockResolvedValue({ data: Buffer.from('tampered-at-rest-bytes'), error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(res.body.error.type).toBe('recording_quarantined');
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();

    // F-B repair: flag + event are atomic via quarantine_recording RPC.
    // F-E: actual digest observed at download is forwarded as evidence.
    expect(mockRpc).toHaveBeenCalledWith(
      'quarantine_recording',
      expect.objectContaining({
        p_session_id: VALID_SESSION,
        p_expected_sha256: storedSha,
        p_actual_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    // No direct update/insert on call_sessions or recording_integrity_events.
    const quarantineUpdate = updateCalls.find(
      (u) => (u as Record<string, unknown>).recording_quarantined === true,
    );
    expect(quarantineUpdate).toBeUndefined();
  });

  // F-B: RPC returns already_quarantined → still 409, no duplicate evidence.
  it('returns 409 when quarantine RPC reports already_quarantined (concurrent loser)', async () => {
    const storedSha = 'f'.repeat(64);
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: storedSha,
        recording_size_bytes: 16,
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockDownload.mockResolvedValue({ data: Buffer.from('tampered-at-rest-bytes'), error: null });
    mockRpc.mockResolvedValueOnce({ data: { status: 'already_quarantined' }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // F-B: RPC failure → 500 fail-closed, never a URL.
  it('returns 500 and never mints a URL when quarantine RPC fails', async () => {
    const storedSha = 'f'.repeat(64);
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: storedSha,
        recording_size_bytes: 16,
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockDownload.mockResolvedValue({ data: Buffer.from('tampered-at-rest-bytes'), error: null });
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'db error' } });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(500);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  // Storage read failure → fail-closed 500, never a URL (redacted stable).
  it('fails closed (500, no URL) when the stored object cannot be read back', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: 'e'.repeat(64),
        recording_size_bytes: 16,
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockDownload.mockResolvedValue({ data: null, error: { message: 'bucket unreadable secret detail' } });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(500);
    expect(res.body.error.type).toBe('internal_error');
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
    // Redacted: the storage failure detail must never leak.
    expect(JSON.stringify(res.body)).not.toContain('bucket unreadable secret detail');
  });

  // No persisted hash → truthful legacy behavior: no download, mint proceeds.
  it('skips re-verification when no hash is persisted (legacy truthfulness)', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: null,
        recording_size_bytes: null,
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
    // No object fetch at all — legacy rows mint exactly as before 0014.
    expect(mockDownload).not.toHaveBeenCalled();
  });

  // Recorded size above the upload cap → quarantined before any download.
  it('quarantines an object whose recorded size exceeds the cap (409, no download)', async () => {
    configureTables({
      call_sessions: {
        owner_id: 'admin-1',
        recording_object_key: OBJECT_KEY,
        recording_sha256: 'd'.repeat(64),
        recording_size_bytes: 999_999_999, // > RECORDING_MAX_BYTES
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(res.body.error.type).toBe('recording_quarantined');
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
    // F-B: quarantine is via RPC, not direct update.
    expect(mockRpc).toHaveBeenCalledWith(
      'quarantine_recording',
      expect.objectContaining({
        p_session_id: VALID_SESSION,
      }),
    );
    const quarantineUpdate = updateCalls.find(
      (u) => (u as Record<string, unknown>).recording_quarantined === true,
    );
    expect(quarantineUpdate).toBeUndefined();
  });

  it('does not complete or score an in-progress call before a transcript turn persists', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: { status: 'in_progress', started_at: '2026-01-01T00:00:00.000Z' },
      transcript_turns: [],
    });
    const app = createTestApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/complete`)
      .set('x-grant-token', GRANT_TOKEN);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('transcript_pending');
    expect(updateCalls).toHaveLength(0);
    expect(mockFinalizeAuthoritativeRecording).not.toHaveBeenCalled();
  });

  // ── Rate-limit headers present ────────────────────────────────────
  it('exposes rate-limit headers on the recordings endpoint', async () => {
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/${VALID_SESSION}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
    expect(res.headers['x-ratelimit-remaining']).toBeDefined();
  });
});

describe('POST /api/livekit/:sessionId/recording (hardened upload)', () => {
  function uploadApp(authDeps?: any) {
    return createTestApp(authDeps);
  }
  /** Attach an audio fixture with a declared MIME + filename. */
  function attachAudio(req: request.Test, buf: Buffer, filename: string, contentType: string) {
    return req.attach('file', buf, { filename, contentType });
  }

  /**
   * Mock the in-route recruiter auth seam (resolveFullAuth → supabase.auth
   * getUser + allowlist resolver RPC). Models a fully ALLOWLISTED,
   * email-confirmed company recruiter so the owner tests exercise the
   * happy path. Callers that want denial set mockRpc's
   * resolve_allowlist_access branch (or a wrong-domain email) themselves.
   */
  function mockRecruiterAuth(role: 'admin' | 'interviewer' | 'viewer', userId: string) {
    mockAuthGetUser.mockResolvedValue({
      data: {
        user: {
          id: userId,
          email: `${role}@interviewkickstart.com`,
          email_confirmed_at: '2026-01-01T00:00:00.000Z',
          app_metadata: { app_role: role, org_id: null, active: true },
        },
      },
      error: null,
    });
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'resolve_allowlist_access') {
        return Promise.resolve({ data: { status: 'ok', role, active: true }, error: null });
      }
      if (fn === 'finalize_recording_upload') {
        return Promise.resolve({ data: { status: 'ok' }, error: null });
      }
      if (fn === 'quarantine_recording'
          || fn === 'quarantine_phone_attempt_recording') {
        return Promise.resolve({ data: { status: 'quarantined' }, error: null });
      }
      return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
    });
    configureTables({ recruiter_memberships: { role, active: true } });
  }

  /** Mock a verified token whose email is NOT a company address. */
  function mockNonCompanyEmail() {
    mockAuthGetUser.mockResolvedValue({
      data: {
        user: {
          id: 'outsider-1',
          email: 'outsider@gmail.com',
          email_confirmed_at: '2026-01-01T00:00:00.000Z',
          app_metadata: { app_role: 'viewer', org_id: null, active: true },
        },
      },
      error: null,
    });
  }

  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore(100_000));
    mockFrom.mockReset();
    mockUpload.mockReset();
    mockCreateSignedUrl.mockReset();
    mockDownload.mockReset();
    mockRpc.mockReset();
    mockRemove.mockReset();
    mockAuthGetUser.mockReset();
    insertCalls = [];
    updateCalls = [];
    configureTables({});
    mockUpload.mockResolvedValue({ data: { path: `${VALID_SESSION}.webm` }, error: null });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    mockRemove.mockResolvedValue({ data: null, error: null });
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'resolve_allowlist_access') {
        // Fail-closed default: unless a test explicitly allowlists the
        // recruiter (mockRecruiterAuth), the access resolver denies.
        return Promise.resolve({ data: { status: 'denied' }, error: null });
      }
      if (fn === 'finalize_recording_upload') {
        return Promise.resolve({ data: { status: 'ok' }, error: null });
      }
      if (fn === 'quarantine_recording'
          || fn === 'quarantine_phone_attempt_recording') {
        return Promise.resolve({ data: { status: 'quarantined' }, error: null });
      }
      return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
    });
  });

  // ── 413 oversize (multer LIMIT_FILE_SIZE mapped, not 500) ─────────
  it('returns 413 for an upload above the reduced cap (never 500)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const bigBuf = Buffer.alloc(26 * 1024 * 1024, 0x41); // > 25 MiB default cap
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', bigBuf, { filename: 'big.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(413);
    expect(res.body.error.type).toBe('payload_too_large');
    expect(res.status).not.toBe(500);
  });

  // ── 415 spoofed magic bytes with audio/webm MIME ──────────────────
  it('returns 415 when magic bytes are spoofed (PDF header claiming webm)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', Buffer.from('%PDF-1.7 fake'), { filename: 'spoof.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(415);
    expect(res.body.error.details[0].code).toBe('INVALID_AUDIO_MAGIC');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── 415 MIME↔extension mismatch ───────────────────────────────────
  it('returns 415 when declared MIME disagrees with the extension', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'clip.mp3', contentType: 'audio/webm' });
    expect(res.status).toBe(415);
    expect(res.body.error.details[0].code).toBe('MIME_MISMATCH');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── 415 polyglot (valid audio magic + foreign signature) ──────────
  it('returns 415 for a polyglot (webm magic + embedded PDF signature)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const polyglot = Buffer.concat([WEBM_MAGIC, Buffer.from('abc'), Buffer.from('%PDF-1.7')]);
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', polyglot, { filename: 'poly.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(415);
    expect(res.body.error.details[0].code).toBe('POLYGLOT_DETECTED');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── 200 valid WebM/OGG/MP3/M4A fixtures ───────────────────────────
  const audioFixtures: Array<[string, Buffer, string, string]> = [
    ['webm', webmBuf(), 'rec.webm', 'audio/webm'],
    ['ogg', oggBuf(), 'rec.ogg', 'audio/ogg'],
    ['mp3', mp3Buf(), 'rec.mp3', 'audio/mpeg'],
    ['m4a', mp4Buf(), 'rec.m4a', 'audio/mp4'],
  ];
  for (const [label, buf, filename, mime] of audioFixtures) {
    it(`stores a valid ${label} upload (200) and finalizes atomically via RPC`, async () => {
      configureTables({
        candidate_access_grants: GRANT_PAYLOAD,
        call_sessions: UPLOAD_SESSION,
      });
      const app = uploadApp();
      const res = await request(app)
        .post(`/api/livekit/${VALID_SESSION}/recording`)
        .set('x-grant-token', GRANT_TOKEN)
        .attach('file', buf, { filename, contentType: mime });
      expect(res.status).toBe(200);
      // Unique-per-attempt key (random suffix, F-A repair).
      expect(res.body.object_key).toContain(VALID_SESSION);
      expect(res.body.object_key).toContain(`.${label}`);
      expect(mockUpload).toHaveBeenCalledWith(
        expect.stringContaining(`${VALID_SESSION}-`),
        buf,
        expect.objectContaining({ upsert: false }),
      );

      // F-A repair: DB finalization is atomic via RPC — no direct update/insert.
      const sha256 = createHash('sha256').update(buf).digest('hex');
      expect(mockRpc).toHaveBeenCalledWith(
        'finalize_recording_upload',
        expect.objectContaining({
          p_session_id: VALID_SESSION,
          p_sha256: sha256,
          p_size_bytes: buf.length,
          p_content_type: mime,
          p_provenance: 'browser_upload',
        }),
      );
      // No direct call_sessions update or integrity_events insert (RPC owns them).
      const sessionUpdate = updateCalls.find(
        (u) => (u as Record<string, unknown>).recording_sha256 === sha256,
      );
      expect(sessionUpdate).toBeUndefined();
      const uploadedEvent = insertCalls.find(
        (i) => (i as Record<string, unknown>).event_type === 'uploaded',
      );
      expect(uploadedEvent).toBeUndefined();
    });
  }

  // ── MP3 frame-sync variant (no ID3 tag) is accepted ───────────────
  it('accepts an MP3 starting with an MPEG frame-sync byte (200)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const frameSyncMp3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.from('demo')]);
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', frameSyncMp3, { filename: 'rec.mp3', contentType: 'audio/mpeg' });
    expect(res.status).toBe(200);
  });

  // ── 415 MP4 declared but missing the ftyp box ─────────────────────
  it('returns 415 when an MP4-declared file lacks the ftyp box', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const noFtyp = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('notftyp')]);
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', noFtyp, { filename: 'rec.m4a', contentType: 'audio/mp4' });
    expect(res.status).toBe(415);
    expect(res.body.error.details[0].code).toBe('INVALID_AUDIO_MAGIC');
  });

  // ── guardAudioUpload unit edges (unsupported ext / too small / quota) ──
  it('guardAudioUpload rejects unsupported extensions, tiny files, and over-quota buffers', async () => {
    const { guardAudioUpload, UploadGuardError } = await import('../lib/upload-guard.js');
    // Unsupported extension.
    expect(() => guardAudioUpload(webmBuf(), 'audio/webm', 'rec.exe')).toThrowError(UploadGuardError);
    expect(() => guardAudioUpload(webmBuf(), 'audio/webm', 'rec.webm', 8)).toThrow(
      /EXCEEDS_QUOTA|exceeds max recording bytes/,
    );
    // Too small to carry magic bytes.
    expect(() => guardAudioUpload(Buffer.from('ab'), 'audio/webm', 'rec.webm')).toThrowError(
      UploadGuardError,
    );
    // MIME mismatch is still rejected.
    expect(() => guardAudioUpload(webmBuf(), 'audio/mpeg', 'rec.webm')).toThrowError(
      UploadGuardError,
    );
  });

  // ── 422 EICAR (test scanner) ──────────────────────────────────────
  it('rejects an EICAR-bearing webm with 422 (test scanner)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const eicar =
      'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(eicar), { filename: 'evil.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(422);
    expect(res.body.error.type).toBe('malware_detected');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── Production scanner is fail-closed (unit) ──────────────────────
  it('production scanner rejects ALL files (fail-closed)', async () => {
    const { resolveScanner } = await import('../lib/malware-scanner.js');
    const prod = resolveScanner('production');
    const result = await prod.scan(webmBuf());
    expect(result.safe).toBe(false);
    expect(result.status).toBe('scanner_unavailable');
  });

  // ── 403 cross-session grant ───────────────────────────────────────
  it('returns 403 when the grant is bound to a different session', async () => {
    configureTables({
      candidate_access_grants: { ...GRANT_PAYLOAD, session_id: OTHER_SESSION },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── 401 no grant AND no recruiter auth ────────────────────────────
  it('returns 401 when there is no grant token and no recruiter auth', async () => {
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('authentication_required');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── 403 non-owner interviewer ─────────────────────────────────────
  it('returns 403 when an interviewer uploads for a session they do not own', async () => {
    mockRecruiterAuth('interviewer', 'interviewer-1');
    configureTables({
      recruiter_memberships: { role: 'interviewer', active: true },
      call_sessions: { ...UPLOAD_SESSION, owner_id: 'someone-else' },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── 200 owner recruiter upload (TODO closed) ──────────────────────
  it('accepts an upload from the owning interviewer (200)', async () => {
    mockRecruiterAuth('interviewer', 'interviewer-1');
    configureTables({
      recruiter_memberships: { role: 'interviewer', active: true },
      call_sessions: UPLOAD_SESSION, // owner_id: interviewer-1
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
    expect(mockUpload).toHaveBeenCalled();
  });

  // ── 200 admin recruiter upload ────────────────────────────────────
  it('accepts an upload from an admin (200)', async () => {
    mockRecruiterAuth('admin', 'admin-1');
    configureTables({
      recruiter_memberships: { role: 'admin', active: true },
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
  });

  // ── HIKU allowlist gate on the recruiter upload path (0016) ─────
  // Regression: the in-route recruiter auth now uses the SAME shared
  // resolveFullAuth seam as the global middleware — a valid old JWT and an
  // active membership row are NOT enough; the allowlist resolver must pass.

  it('rejects a valid JWT + active membership when the allowlist entry is MISSING (403)', async () => {
    // Verified company email but NO allowlist entry (default RPC → denied).
    mockAuthGetUser.mockResolvedValue({
      data: {
        user: {
          id: 'outsider-1',
          email: 'outsider@interviewkickstart.com',
          email_confirmed_at: '2026-01-01T00:00:00.000Z',
          app_metadata: { app_role: 'admin', org_id: null, active: true },
        },
      },
      error: null,
    });
    configureTables({
      recruiter_memberships: { role: 'admin', active: true }, // stale active membership
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('access_denied');
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockRpc).toHaveBeenCalledWith(
      'resolve_allowlist_access',
      expect.objectContaining({ p_email: 'outsider@interviewkickstart.com' }),
    );
  });

  it('rejects a valid JWT + active membership when the allowlist entry is INACTIVE/disabled (403)', async () => {
    mockAuthGetUser.mockResolvedValue({
      data: {
        user: {
          id: 'disabled-1',
          email: 'disabled@interviewkickstart.com',
          email_confirmed_at: '2026-01-01T00:00:00.000Z',
          app_metadata: { app_role: 'viewer', org_id: null, active: true },
        },
      },
      error: null,
    });
    // Resolver denies because the entry is inactive (uniform 'denied' —
    // indistinguishable from missing at the API boundary, by design).
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'resolve_allowlist_access') {
        return Promise.resolve({ data: { status: 'denied' }, error: null });
      }
      return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
    });
    configureTables({
      recruiter_memberships: { role: 'viewer', active: true }, // stale active membership
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('access_denied');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('rejects a verified NON-COMPANY email (wrong domain) even with a valid JWT (403)', async () => {
    mockNonCompanyEmail();
    configureTables({
      recruiter_memberships: { role: 'viewer', active: true },
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('access_denied');
    // Denied BEFORE the RPC — the domain gate runs in the shared seam.
    expect(mockRpc).not.toHaveBeenCalledWith('resolve_allowlist_access', expect.anything());
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('accepts a valid ALLOWLISTED recruiter via the shared seam (200)', async () => {
    mockRecruiterAuth('viewer', 'viewer-1');
    configureTables({
      recruiter_memberships: { role: 'viewer', active: true },
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
    expect(mockRpc).toHaveBeenCalledWith(
      'resolve_allowlist_access',
      expect.objectContaining({ p_email: 'viewer@interviewkickstart.com' }),
    );
    expect(mockUpload).toHaveBeenCalled();
  });

  it('grant-token path is UNCHANGED — succeeds without bearer and without an allowlist entry (200)', async () => {
    // Default allowlist resolver DENIES (fail-closed) — grant uploads must
    // not depend on it at all.
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
    expect(mockRpc).not.toHaveBeenCalledWith('resolve_allowlist_access', expect.anything());
    expect(mockUpload).toHaveBeenCalled();
  });

  // ── 409 second upload (quota / upsert:false) ──────────────────────
  it('returns 409 when the session already holds a recording', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: { ...UPLOAD_SESSION, recording_object_key: OBJECT_KEY },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(409);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── F-D: deleted session rejects upload before storage ───────────
  it('returns 404 when the session is deleted (F-D preflight)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: { ...UPLOAD_SESSION, recording_deleted_at: '2026-01-01T00:00:00.000Z' },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(404);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── F-D: quarantined session rejects upload before storage ───────
  it('returns 409 when the session is quarantined (F-D preflight)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: { ...UPLOAD_SESSION, recording_quarantined: true },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(409);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── F-D: revoked session rejects upload before storage ───────────
  it('returns 403 when the session is revoked (F-D preflight)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: { ...UPLOAD_SESSION, recording_revoked_at: '2026-01-01T00:00:00.000Z' },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── F-A: quota gate blocks before storage/RPC (code-level check) ─
  it('returns 409 when the session already holds a recording (code quota gate)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: { ...UPLOAD_SESSION, recording_object_key: OBJECT_KEY },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('recording_already_exists');
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  // ── Session not found 404 ─────────────────────────────────────────
  it('returns 404 when the session does not exist', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      // call_sessions resolves null → not found
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(404);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // ── Storage upload failure → 500 (stable) ─────────────────────────
  it('returns 500 when storage upload fails (stable error)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    mockUpload.mockResolvedValue({ data: null, error: { message: 's3 secret detail' } });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(500);
    expect(res.body.error.type).toBe('internal_error');
    expect(JSON.stringify(res.body)).not.toContain('s3 secret detail');
  });

  // ── F-A: RPC failure → compensation delete, 500, no orphan record ─
  it('compensates (deletes orphan) when finalize RPC fails, returns 500', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    mockRpc.mockResolvedValueOnce({ data: { status: 'session_not_found' }, error: null });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(500);
    // Compensation: orphaned object was deleted.
    expect(mockRemove).toHaveBeenCalled();
    // No orphan table write (compensation succeeded).
    const orphanCalls = mockFrom.mock.calls.filter(
      (c: unknown[]) => c[0] === 'recording_orphaned_objects',
    );
    expect(orphanCalls.length).toBe(0);
  });

  // ── F-A: RPC failure + compensation failure → private orphan row ──
  it('records orphan in BACKEND-ONLY table when both RPC and compensation fail (F-C)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    mockRpc.mockResolvedValueOnce({ data: { status: 'session_not_found' }, error: null });
    mockRemove.mockResolvedValueOnce({ data: null, error: { message: 'storage down' } });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(500);
    // F-C: orphan goes to BACKEND-ONLY recording_orphaned_objects — NEVER
    // to recruiter-readable integrity_events, NEVER with event_type='uploaded'.
    const orphanCalls = mockFrom.mock.calls.filter(
      (c: unknown[]) => c[0] === 'recording_orphaned_objects',
    );
    expect(orphanCalls.length).toBeGreaterThanOrEqual(1);
    // No uploaded event in integrity_events for this orphan.
    const uploadedEv = insertCalls.find(
      (i) => (i as Record<string, unknown>).event_type === 'uploaded',
    );
    expect(uploadedEv).toBeUndefined();
  });

  // ── F-C: retry after orphan converges — exactly one uploaded event ─
  it('retry succeeds after prior orphan (compensation failure), exactly one uploaded event', async () => {
    // First attempt: RPC fails, compensation fails → orphan recorded.
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    mockRpc.mockResolvedValueOnce({ data: { status: 'session_not_found' }, error: null });
    mockRemove.mockResolvedValueOnce({ data: null, error: { message: 'storage down' } });
    const app = uploadApp();
    let res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(500);

    // Reset mocks for retry (second attempt with different object key).
    mockRpc.mockReset();
    mockRemove.mockReset();
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'finalize_recording_upload') {
        return Promise.resolve({ data: { status: 'ok' }, error: null });
      }
      return Promise.resolve({ data: null, error: { message: 'unknown' } });
    });
    mockRemove.mockResolvedValue({ data: null, error: null });
    insertCalls = [];
    updateCalls = [];

    // Retry succeeds — unique key per attempt avoids orphan collision.
    res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'retry.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
    // Exactly one uploaded event via RPC — no duplicate from prior orphan.
    const uploadedEvs = insertCalls.filter(
      (i) => (i as Record<string, unknown>).event_type === 'uploaded',
    );
    expect(uploadedEvs.length).toBe(0); // RPC owns the event, not direct insert
    expect(mockRpc).toHaveBeenCalledWith(
      'finalize_recording_upload',
      expect.objectContaining({ p_session_id: VALID_SESSION }),
    );
  });

  // ── F-A: RPC CAS race (concurrent upload already linked) → 500 ──
  it('returns 500 when finalize RPC reports recording_already_exists (CAS race)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: UPLOAD_SESSION,
    });
    mockRpc.mockResolvedValueOnce({ data: { status: 'recording_already_exists' }, error: null });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(500);
    // Compensation attempted.
    expect(mockRemove).toHaveBeenCalled();
  });

  // ── T7-T11: Egress-precedence gate (I‑2) ─────────────────────────

  it('T7: rejects browser upload (409) when egress is active (authoritative_recording_pending)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: 'EG_active123',
        recording_egress_status: 'active',
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('authoritative_recording_pending');
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('T7b: rejects also when egress status is complete (still authoritative, not failed)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: 'EG_complete123',
        recording_egress_status: 'complete',
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('authoritative_recording_pending');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('T8: allows upload when egress status is failed (fallback declared)', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: 'EG_failed123',
        recording_egress_status: 'failed',
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    // Upload proceeds past the egress gate — should return 200 (not 409).
    expect(res.status).toBe(200);
    expect(res.body.object_key).toBeDefined();
  });

  it('T9: legacy path unchanged when no recording_egress_id is set', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: null,
        recording_egress_status: null,
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
    expect(res.body.object_key).toBeDefined();
  });

  it('T10: gate ordering preserved — deleted (404) before egress gate', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: 'EG_active123',
        recording_egress_status: 'active',
        recording_deleted_at: '2026-01-01T00:00:00.000Z',
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_found');
  });

  it('T10b: gate ordering preserved — quarantined (409) before egress gate', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: 'EG_active123',
        recording_egress_status: 'active',
        recording_quarantined: true,
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('recording_quarantined');
  });

  it('T10c: gate ordering preserved — revoked (403) before egress gate', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        ...UPLOAD_SESSION,
        recording_egress_id: 'EG_active123',
        recording_egress_status: 'active',
        recording_revoked_at: '2026-01-01T00:00:00.000Z',
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('x-grant-token', GRANT_TOKEN)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('access_denied');
  });

  // T11: grant-token and recruiter-owner auth outcomes unchanged
  it('T11: recruiter-owner upload returns 200 (unchanged, egress is null)', async () => {
    mockRecruiterAuth('interviewer', 'interviewer-1');
    configureTables({
      call_sessions: {
        ...UPLOAD_SESSION,
        owner_id: 'interviewer-1',
        recording_egress_id: null,
        recording_egress_status: null,
      },
    });
    const app = uploadApp();
    const res = await request(app)
      .post(`/api/livekit/${VALID_SESSION}/recording`)
      .set('Authorization', AUTH_HEADER)
      .attach('file', webmBuf(), { filename: 'rec.webm', contentType: 'audio/webm' });
    expect(res.status).toBe(200);
  });
});

describe('POST /api/livekit/grant/recording (route-shadow fixed)', () => {
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore(100_000));
    mockFrom.mockReset();
    mockUpload.mockReset();
    mockCreateSignedUrl.mockReset();
    mockDownload.mockReset();
    insertCalls = [];
    updateCalls = [];
    configureTables({});
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
  });

  it('is no longer shadowed by /:sessionId/recording — invalid grant reaches the handler (403)', async () => {
    configureTables({
      call_sessions: {
        id: VALID_SESSION,
        recording_object_key: OBJECT_KEY,
        recording_deleted_at: null,
        recording_quarantined: false,
        recording_revoked_at: null,
      },
      // candidate_access_grants resolves null → validateGrant fails closed.
    });
    const app = createTestApp();
    const res = await request(app)
      .post('/api/livekit/grant/recording')
      .send({ grant_token: GRANT_TOKEN, session_id: VALID_SESSION });
    // Fixed route: no 400 shadow — the real grant handler runs and denies 403.
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('access_denied');
  });

  it('denies mint (403) for a revoked recording even with a valid grant', async () => {
    configureTables({
      call_sessions: {
        id: VALID_SESSION,
        recording_object_key: OBJECT_KEY,
        recording_deleted_at: null,
        recording_quarantined: false,
        recording_revoked_at: '2026-01-01T00:00:00.000Z',
      },
      candidate_access_grants: GRANT_PAYLOAD,
    });
    const app = createTestApp();
    const res = await request(app)
      .post('/api/livekit/grant/recording')
      .send({ grant_token: GRANT_TOKEN, session_id: VALID_SESSION });
    expect(res.status).toBe(403);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('denies mint (409) for a quarantined recording', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        id: VALID_SESSION,
        recording_object_key: OBJECT_KEY,
        recording_deleted_at: null,
        recording_quarantined: true,
        recording_revoked_at: null,
      },
    });
    const app = createTestApp();
    const res = await request(app)
      .post('/api/livekit/grant/recording')
      .send({ grant_token: GRANT_TOKEN, session_id: VALID_SESSION });
    expect(res.status).toBe(409);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('denies mint (404) for a deleted recording', async () => {
    configureTables({
      candidate_access_grants: GRANT_PAYLOAD,
      call_sessions: {
        id: VALID_SESSION,
        recording_object_key: OBJECT_KEY,
        recording_deleted_at: '2026-01-01T00:00:00.000Z',
        recording_quarantined: false,
        recording_revoked_at: null,
      },
    });
    const app = createTestApp();
    const res = await request(app)
      .post('/api/livekit/grant/recording')
      .send({ grant_token: GRANT_TOKEN, session_id: VALID_SESSION });
    expect(res.status).toBe(404);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('mints a signed URL (200) for a healthy grant-bound recording', async () => {
    configureTables({
      call_sessions: {
        id: VALID_SESSION,
        recording_object_key: OBJECT_KEY,
        recording_deleted_at: null,
        recording_quarantined: false,
        recording_revoked_at: null,
      },
      candidate_access_grants: GRANT_PAYLOAD,
    });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
    const app = createTestApp();
    const res = await request(app)
      .post('/api/livekit/grant/recording')
      .send({ grant_token: GRANT_TOKEN, session_id: VALID_SESSION });
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
  });
});

describe('POST /api/recordings/:sessionId/revoke (REC-05 F2 repair)', () => {
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore(100_000));
    mockFrom.mockReset();
    mockUpload.mockReset();
    mockCreateSignedUrl.mockReset();
    mockDownload.mockReset();
    insertCalls = [];
    updateCalls = [];
    configureTables({});
  });

  function revokeApp(role: 'admin' | 'interviewer' | 'viewer', userId: string) {
    return createTestApp(authAs(role, userId));
  }

  // ── Admin revoke: transition + exactly one revoked event ──────────
  it('revokes as admin (200): sets recording_revoked_at, appends one revoked event', async () => {
    configureTables({
      call_sessions: { id: VALID_SESSION, recording_revoked_at: null },
    });
    const app = revokeApp('admin', 'admin-1');
    const res = await request(app)
      .post(`/api/recordings/${VALID_SESSION}/revoke`)
      .set('Authorization', AUTH_HEADER)
      .send({ reason: 'candidate requested' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: 'revoked' });
    expect(res.body.revoked_at).toBeTruthy();

    // CAS transition persisted on call_sessions.
    const revokeUpdate = updateCalls.find(
      (u) => (u as Record<string, unknown>).recording_revoked_at,
    ) as Record<string, unknown>;
    expect(revokeUpdate).toBeDefined();

    // Exactly one revoked integrity event.
    const revokedEvents = insertCalls.filter(
      (i) => (i as Record<string, unknown>).event_type === 'revoked',
    );
    expect(revokedEvents).toHaveLength(1);
    expect((revokedEvents[0] as Record<string, unknown>).detail).toContain('candidate requested');
  });

  // ── Retry convergence: already_revoked, no duplicate evidence ─────
  it('is idempotent on retry (200 already_revoked, no duplicate event/update)', async () => {
    configureTables({
      call_sessions: { id: VALID_SESSION, recording_revoked_at: '2026-01-01T00:00:00.000Z' },
      recording_integrity_events: { id: 'evt-1', event_type: 'revoked' },
    });
    const app = revokeApp('admin', 'admin-1');
    const res = await request(app)
      .post(`/api/recordings/${VALID_SESSION}/revoke`)
      .set('Authorization', AUTH_HEADER)
      .send({ reason: 'retry' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: 'already_revoked' });
    expect(res.body.revoked_at).toBe('2026-01-01T00:00:00.000Z');
    // No new mutation and no duplicate event.
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  // ── Backfill: tombstone set but event missing → converges, no transition
  it('backfills a missing revoked event when revoked_at is already set (convergence)', async () => {
    configureTables({
      call_sessions: { id: VALID_SESSION, recording_revoked_at: '2026-01-01T00:00:00.000Z' },
      // recording_integrity_events resolves null → event missing
    });
    const app = revokeApp('admin', 'admin-1');
    const res = await request(app)
      .post(`/api/recordings/${VALID_SESSION}/revoke`)
      .set('Authorization', AUTH_HEADER)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: 'revoked' });
    expect(res.body.revoked_at).toBe('2026-01-01T00:00:00.000Z');
    // No transition update (already set) but exactly one backfilled event.
    expect(updateCalls).toHaveLength(0);
    const revokedEvents = insertCalls.filter(
      (i) => (i as Record<string, unknown>).event_type === 'revoked',
    );
    expect(revokedEvents).toHaveLength(1);
  });

  // ── RBAC: admin-only (uniform 403 for interviewer/viewer) ─────────
  it('denies non-admin roles with a uniform 403', async () => {
    configureTables({
      call_sessions: { id: VALID_SESSION, recording_revoked_at: null },
    });
    for (const role of ['interviewer', 'viewer'] as const) {
      const app = revokeApp(role, `${role}-1`);
      const res = await request(app)
        .post(`/api/recordings/${VALID_SESSION}/revoke`)
        .set('Authorization', AUTH_HEADER)
        .send({ reason: 'nope' });
      expect(res.status).toBe(403);
      expect(res.body.error.type).toBe('authorization_error');
    }
    // No mutation attempted by denied roles.
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  // ── Anti-enumeration: unknown session → 404, no mutation ──────────
  it('returns 404 for an unknown session (no mutation)', async () => {
    const app = revokeApp('admin', 'admin-1');
    const res = await request(app)
      .post(`/api/recordings/${VALID_SESSION}/revoke`)
      .set('Authorization', AUTH_HEADER)
      .send({});
    expect(res.status).toBe(404);
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  // ── Validation bounds: malformed UUID + oversize reason → 400 ─────
  it('returns 400 for a malformed session id and for an oversize reason', async () => {
    const app = revokeApp('admin', 'admin-1');
    const badId = await request(app)
      .post('/api/recordings/not-a-uuid/revoke')
      .set('Authorization', AUTH_HEADER)
      .send({});
    expect(badId.status).toBe(400);
    expect(badId.body.error.type).toBe('validation_error');

    const badReason = await request(app)
      .post(`/api/recordings/${VALID_SESSION}/revoke`)
      .set('Authorization', AUTH_HEADER)
      .send({ reason: 'x'.repeat(201) });
    expect(badReason.status).toBe(400);
    expect(badReason.body.error.type).toBe('validation_error');
  });

  // ── Unauthenticated → 401 (route is not public) ───────────────────
  it('returns 401 without a bearer token', async () => {
    const app = createTestApp();
    const res = await request(app)
      .post(`/api/recordings/${VALID_SESSION}/revoke`)
      .send({});
    expect(res.status).toBe(401);
  });
});

describe('GET /api/recordings/attempts/:attemptId/download (0107)', () => {
  const ATTEMPT = '00000000-0000-4000-8000-000000000031';
  const SESSION = '00000000-0000-4000-8000-000000000032';
  const bytes = Buffer.concat([Buffer.from('ID3'), Buffer.from('synthetic-mp3')]);
  const digest = createHash('sha256').update(bytes).digest('hex');

  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore(100_000));
    mockFrom.mockReset();
    mockDownload.mockReset();
    mockCreateSignedUrl.mockReset();
    mockFinalizeWorkerAttemptRecording.mockReset();
    // THE RPC MOCK MUST BE RESET AND CONFIGURED HERE. It was neither, so these
    // tests silently inherited an implementation from an earlier describe's
    // `beforeEach` — the 0108 quarantine test passed in a full-file run and
    // FAILED under `-t`, under `.only`, under sharding, or if the block above
    // were edited. A test that only passes in company is not a test.
    mockRpc.mockReset();
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'quarantine_phone_attempt_recording') {
        return Promise.resolve({ data: { status: 'quarantined' }, error: null });
      }
      return Promise.resolve({ data: { status: 'ok' }, error: null });
    });
    insertCalls = [];
    updateCalls = [];
    configureTables({});
    mockDownload.mockImplementation((key: string) => key.endsWith('.json')
      ? {
          data: new Blob([JSON.stringify({
            schema_version: 1,
            object_key: `phone-${ATTEMPT}-egress.mp3`,
            content_type: 'audio/mpeg',
            sha256: digest,
            size_bytes: bytes.length,
            provider_duration_ms: null,
            egress_id: null,
            finalized_at: null,
          })]),
          error: null,
        }
      : { data: bytes, error: null });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: SIGNED_URL }, error: null });
  });

  function configureAttempt(
    overrides: Record<string, unknown> = {},
    session: Record<string, unknown> = {},
    events?: Array<Record<string, unknown>>,
  ) {
    configureTables({
      ...(events ? { phone_call_events: events } : {}),
      phone_call_attempts: {
        id: ATTEMPT,
        session_id: SESSION,
        recording_object_key: `phone-${ATTEMPT}-egress.mp3`,
        recording_manifest_key: `phone-${ATTEMPT}-egress.mp3.json`,
        recording_sha256: digest,
        recording_size_bytes: bytes.length,
        recording_content_type: 'audio/mpeg',
        egress_id: null,
        recording_ready: true,
        recording_quarantined: false,
        recording_deleted_at: null,
        ...overrides,
      },
      call_sessions: {
        owner_id: 'interviewer-1',
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
        ...session,
      },
    });
  }

  it('lets an active admin download verified attempt bytes without exposing metadata', async () => {
    configureAttempt();
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: SIGNED_URL, content_type: 'audio/mpeg' });
    expect(res.body).not.toHaveProperty('object_key');
    expect(res.body).not.toHaveProperty('manifest_key');
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(
      `phone-${ATTEMPT}-egress.mp3`,
      expect.any(Number),
      { download: `recording-attempt-${ATTEMPT}.mp3` },
    );
  });

  it('reads the recording once and its manifest once, side by side', async () => {
    configureAttempt();
    const answer = mockDownload.getMockImplementation()!;
    let release = () => {};
    const audio = new Promise<void>((resolve) => { release = resolve; });
    mockDownload.mockImplementation(async (key: string) => {
      // The recording comes only after the manifest was asked for.
      if (key.endsWith('.json')) release(); else await audio;
      return answer(key);
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(mockDownload.mock.calls.map(([key]) => key).sort()).toEqual([`phone-${ATTEMPT}-egress.mp3`, `phone-${ATTEMPT}-egress.mp3.json`]);
  });

  describe('what is refused, and what is quarantined with it', () => {
    const KEY = `phone-${ATTEMPT}-egress.mp3`;
    const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    const TAMPERED = Buffer.concat([bytes, Buffer.from('tampered')]);
    const OTHER_TYPE = Buffer.concat([Buffer.from('OggS'), Buffer.from('synthetic-ogg')]);
    type Read = () => Promise<{ data: unknown; error: unknown }>;
    const file = (data: Buffer): Read => async () => ({ data, error: null });
    const manifestOf = (data: Buffer, over: Record<string, unknown> = {}): Read => async () => ({
      data: new Blob([JSON.stringify({
        schema_version: 1, object_key: KEY, content_type: 'audio/mpeg', sha256: sha(data), size_bytes: data.length,
        provider_duration_ms: null, egress_id: null, finalized_at: null, ...over,
      })]),
      error: null,
    });
    const errorAnswer: Read = async () => ({ data: null, error: { message: 'storage down' } });
    const cutOff: Read = async () => { throw new Error('connection reset'); };
    const never: Read = () => new Promise(() => {});

    it.each<[string, { recording: Read; manifest: Read; row?: Record<string, unknown>; status: number; quarantined: string | null }]>([
      ['a tampered recording, its manifest an error answer', { recording: file(TAMPERED), manifest: errorAnswer, status: 409, quarantined: 'download_reverify_mismatch' }],
      ['a tampered recording, its manifest cut off', { recording: file(TAMPERED), manifest: cutOff, status: 409, quarantined: 'download_reverify_mismatch' }],
      ['a tampered recording, its manifest never answering', { recording: file(TAMPERED), manifest: never, status: 409, quarantined: 'download_reverify_mismatch' }],
      ['another type of file than the row says', {
        recording: file(OTHER_TYPE), manifest: manifestOf(OTHER_TYPE), status: 409, quarantined: 'download_reverify_mismatch',
        row: { recording_sha256: sha(OTHER_TYPE), recording_size_bytes: OTHER_TYPE.length },
      }],
      ['a manifest of another recording', { recording: file(bytes), manifest: manifestOf(bytes, { sha256: sha(TAMPERED) }), status: 409, quarantined: 'download_reverify_mismatch' }],
      ['a file over the limit whose row says it is small', { recording: file(Buffer.alloc(env.recordingMaxBytes + 1)), manifest: manifestOf(bytes), status: 409, quarantined: 'download_reverify_oversize' }],
      ['a good recording, its manifest an error answer', { recording: file(bytes), manifest: errorAnswer, status: 500, quarantined: null }],
      ['a good recording, its manifest cut off', { recording: file(bytes), manifest: cutOff, status: 500, quarantined: null }],
      ['a recording that is an error answer', { recording: errorAnswer, manifest: manifestOf(bytes), status: 500, quarantined: null }],
      ['a recording that is cut off', { recording: cutOff, manifest: manifestOf(bytes), status: 500, quarantined: null }],
    ])('%s', async (_label, { recording, manifest, row, status, quarantined }) => {
      configureAttempt(row);
      mockDownload.mockImplementation((key: string) => (key.endsWith('.json') ? manifest() : recording()));
      const app = createTestApp(authAs('admin', 'admin-1'));
      const res = await request(app)
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER)
        .timeout(5_000);
      expect(res.status).toBe(status);
      const calls = mockRpc.mock.calls.filter(([fn]) => fn === 'quarantine_phone_attempt_recording');
      expect(calls.map(([, args]) => args)).toEqual(quarantined ? [expect.objectContaining({ p_attempt_id: ATTEMPT, p_reason: quarantined })] : []);
      expect(mockCreateSignedUrl).not.toHaveBeenCalled();
    });
  });

  it.each([['nobody', null], ['someone else', 'someone-else']])('lets an interviewer download an attempt of a session owned by %s (M056)', async (_label, owner) => {
    configureAttempt({}, { owner_id: owner });
    const app = createTestApp(authAs('interviewer', 'interviewer-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: SIGNED_URL, content_type: 'audio/mpeg' });
    expect(mockCreateSignedUrl).toHaveBeenCalledTimes(1);
  });

  it('allows an interviewer who owns the associated session', async () => {
    configureAttempt();
    const app = createTestApp(authAs('interviewer', 'interviewer-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
  });

  it('uses the evidence-only parent when consent session_id is still NULL', async () => {
    configureAttempt({ session_id: null, recording_session_id: SESSION });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(SIGNED_URL);
  });

  describe('audit metadata (M011 inline attempt player)', () => {
    function appCapturingAudit(role: 'admin' | 'interviewer' | 'viewer', userId: string, entries: Array<Record<string, any>>) {
      return createApp({
        nodeEnv: 'test',
        webOrigin: 'http://localhost:5173',
        authDeps: authAs(role, userId),
        auditSinkOverride: async (entry: Record<string, any>) => { entries.push(entry); },
      });
    }

    it('audits a pre-consent mint as scope=attempt, pre_consent=true, and never records the URL', async () => {
      // A worker clip of a leg that never reached consent: session_id is
      // bound only at consent (0107), the parent never completed and has no
      // session-level recording.
      configureAttempt({ session_id: null, recording_session_id: SESSION }, { recording_object_key: null, status: 'failed' });
      const entries: Array<Record<string, any>> = [];
      const res = await request(appCapturingAudit('admin', 'admin-1', entries))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ url: SIGNED_URL, content_type: 'audio/mpeg' });
      const downloads = entries.filter((e) => e.event === 'recording.download');
      expect(downloads).toHaveLength(1);
      expect(downloads[0].statusCode).toBe(200);
      // The synthetic id's all-digit last group trips redactForAudit's
      // phone-number pattern (10+ digits); a real v4 uuid is hex. Only the
      // id's presence is asserted here.
      expect(downloads[0].metadata).toEqual({
        attempt_id: expect.stringMatching(/^00000000-0000-4000-8000-/),
        scope: 'attempt',
        pre_consent: true,
        requested_by: 'admin-1',
        role: 'admin',
        ttl_sec: expect.any(Number),
      });
      // Neither the signed URL nor the storage key ever reaches the audit trail.
      for (const entry of entries) {
        expect(JSON.stringify(entry)).not.toContain(SIGNED_URL);
        expect(JSON.stringify(entry)).not.toContain(`phone-${ATTEMPT}-egress.mp3`);
      }
    });

    it('audits a consented attempt as pre_consent=false', async () => {
      configureAttempt();
      const entries: Array<Record<string, any>> = [];
      const res = await request(appCapturingAudit('admin', 'admin-1', entries))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(200);
      const download = entries.find((e) => e.event === 'recording.download');
      expect(download?.metadata).toMatchObject({ scope: 'attempt', pre_consent: false });
    });

    it('uses the SAME classification as the attempt history: unbound leg under a completed parent', async () => {
      // A pre-0107 leg may have consented: the history reports consent_stage
      // null for it, so the audit must not claim a pre-consent access either.
      configureAttempt(
        { session_id: null, recording_session_id: SESSION, outcome_class: 'completed' },
        { status: 'completed' },
      );
      const unknown: Array<Record<string, any>> = [];
      const res = await request(appCapturingAudit('admin', 'admin-1', unknown))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(200);
      expect(unknown.find((e) => e.event === 'recording.download')?.metadata)
        .toMatchObject({ scope: 'attempt', pre_consent: null });

      // ...but a pre-consent OUTCOME under that completed parent is still
      // before consent, exactly as the history tags it.
      configureAttempt(
        { session_id: null, recording_session_id: SESSION, outcome_class: 'abandoned_pre_disclosure' },
        { status: 'completed' },
      );
      const pre: Array<Record<string, any>> = [];
      await request(appCapturingAudit('admin', 'admin-1', pre))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(pre.find((e) => e.event === 'recording.download')?.metadata)
        .toMatchObject({ scope: 'attempt', pre_consent: true });
    });

    it('lets a viewer play pre-consent audio and audits it with the viewer role', async () => {
      configureAttempt({ session_id: null, recording_session_id: SESSION }, { owner_id: null, status: 'expired' });
      const entries: Array<Record<string, any>> = [];
      const res = await request(appCapturingAudit('viewer', 'viewer-1', entries))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(200);
      const download = entries.find((e) => e.event === 'recording.download');
      expect(download?.metadata).toMatchObject({ scope: 'attempt', pre_consent: true, role: 'viewer' });
    });

    it('mints and audits nothing for a deleted or quarantined attempt', async () => {
      const entries: Array<Record<string, any>> = [];
      configureAttempt({ session_id: null, recording_session_id: SESSION, recording_deleted_at: '2026-09-27T00:00:00.000Z' });
      const deleted = await request(appCapturingAudit('admin', 'admin-1', entries))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(deleted.status).toBe(403);

      configureAttempt({ session_id: null, recording_session_id: SESSION, recording_ready: false, recording_quarantined: true });
      const quarantined = await request(appCapturingAudit('admin', 'admin-1', entries))
        .get(`/api/recordings/attempts/${ATTEMPT}/download`)
        .set('Authorization', AUTH_HEADER);
      expect(quarantined.status).toBe(409);
      expect(mockCreateSignedUrl).not.toHaveBeenCalled();
      expect(entries.filter((e) => e.event === 'recording.download')).toHaveLength(0);
    });

    // M013 S02 (D8): the per-leg consent facts, read by the SAME helper the
    // attempt history uses. Every recording is kept; the audit says what the
    // candidate did on THIS leg.
    describe('per-leg withdrawal and deferral (M013 S02 D8)', () => {
      async function mintAudit(): Promise<Record<string, any> | undefined> {
        const entries: Array<Record<string, any>> = [];
        const res = await request(appCapturingAudit('admin', 'admin-1', entries))
          .get(`/api/recordings/attempts/${ATTEMPT}/download`)
          .set('Authorization', AUTH_HEADER);
        expect(res.status).toBe(200);
        return entries.find((e) => e.event === 'recording.download')?.metadata;
      }

      it('flags a consented leg whose own candidate.opt_out event names it (C7-a lost race)', async () => {
        // The lost-race post keeps the attempt `disconnected`; only the event
        // names the attempt.
        configureAttempt({ outcome_class: 'disconnected' }, { status: 'cancelled' }, [
          { attempt_id: ATTEMPT, event_type: 'candidate.opt_out' },
        ]);
        const metadata = await mintAudit();
        expect(metadata).toMatchObject({ scope: 'attempt', pre_consent: false, consent_withdrawn: true });
        expect(metadata).not.toHaveProperty('deferred_after_consent');
      });

      it('flags a consented leg that ended opt_out without needing an event', async () => {
        configureAttempt({ outcome_class: 'opt_out' }, { status: 'cancelled' }, []);
        expect(await mintAudit()).toMatchObject({ pre_consent: false, consent_withdrawn: true });
      });

      it('flags an in-call callback deferral as deferred_after_consent, not withdrawn', async () => {
        configureAttempt({ outcome_class: 'callback_deferred' }, { status: 'in_progress' }, []);
        const metadata = await mintAudit();
        expect(metadata).toMatchObject({ pre_consent: false, deferred_after_consent: true });
        expect(metadata).not.toHaveProperty('consent_withdrawn');
      });

      it('ignores another leg\'s events: only this attempt id counts', async () => {
        configureAttempt({ outcome_class: 'completed' }, { status: 'completed' }, [
          { attempt_id: '00000000-0000-4000-8000-0000000000ee', event_type: 'candidate.opt_out' },
        ]);
        const metadata = await mintAudit();
        expect(metadata).toMatchObject({ pre_consent: false });
        expect(metadata).not.toHaveProperty('consent_withdrawn');
        expect(metadata).not.toHaveProperty('deferred_after_consent');
      });

      it('reports pre_consent unknown (null) when the leg facts cannot be read, never a confident false', async () => {
        configureAttempt({ outcome_class: 'completed' }, { status: 'completed' });
        const base = mockFrom.getMockImplementation()!;
        mockFrom.mockImplementation((table: string) => table === 'phone_call_events'
          ? chain({ data: null, error: { message: 'pooler reset' } }, insertCalls, updateCalls)
          : base(table));
        const metadata = await mintAudit();
        expect(metadata).toMatchObject({ pre_consent: null });
        expect(metadata).not.toHaveProperty('consent_withdrawn');
      });

      it('never reads leg events for an unbound (pre-consent) leg', async () => {
        configureAttempt({ session_id: null, recording_session_id: SESSION, outcome_class: 'opt_out' }, { status: 'completed' }, [
          { attempt_id: ATTEMPT, event_type: 'candidate.opt_out' },
        ]);
        const tables: string[] = [];
        const base = mockFrom.getMockImplementation()!;
        mockFrom.mockImplementation((table: string) => { tables.push(table); return base(table); });
        // A refused disclosure (opt_out) on an unbound leg is BEFORE consent.
        expect(await mintAudit()).toMatchObject({ pre_consent: true });
        expect(tables).not.toContain('phone_call_events');
      });
    });
  });

  it('keeps an old null-bound attempt unavailable rather than guessing a parent', async () => {
    configureAttempt({ session_id: null, recording_session_id: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('denies inherited parent revocation and refuses unfinished artifacts without minting', async () => {
    configureAttempt({ recording_ready: false });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const processing = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(processing.status).toBe(409);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();

    configureAttempt({}, { recording_revoked_at: '2026-09-26T00:00:00.000Z' });
    const revoked = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(revoked.status).toBe(403);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('recovers a transient worker completion on the later authorized explicit click', async () => {
    const workerEgressId = `EG_worker_${ATTEMPT}`;
    const attemptRow: Record<string, unknown> = {
      id: ATTEMPT,
      session_id: null,
      recording_session_id: SESSION,
      recording_object_key: `phone-${ATTEMPT}-egress.mp3`,
      recording_manifest_key: `phone-${ATTEMPT}-egress.mp3.json`,
      recording_sha256: digest,
      recording_size_bytes: bytes.length,
      recording_content_type: 'audio/mpeg',
      egress_id: workerEgressId,
      egress_status: 'active',
      recording_ready: false,
      recording_quarantined: false,
      recording_deleted_at: null,
    };
    configureTables({
      phone_call_attempts: attemptRow,
      call_sessions: {
        owner_id: 'interviewer-1',
        recording_quarantined: false,
        recording_revoked_at: null,
        recording_deleted_at: null,
      },
    });
    mockDownload.mockImplementation((key: string) => key.endsWith('.json')
      ? { data: new Blob([JSON.stringify({
          schema_version: 1,
          object_key: `phone-${ATTEMPT}-egress.mp3`,
          content_type: 'audio/mpeg',
          sha256: digest,
          size_bytes: bytes.length,
          provider_duration_ms: null,
          egress_id: workerEgressId,
          finalized_at: null,
        })]), error: null }
      : { data: bytes, error: null });
    // This is the completion's transient/pending outcome. The next authorized
    // click runs the same finalizer again, then rereads the CAS result.
    mockFinalizeWorkerAttemptRecording.mockResolvedValueOnce('pending').mockImplementationOnce(async () => {
      attemptRow.recording_ready = true;
      attemptRow.egress_status = 'complete';
      return 'ready';
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const processing = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(processing.status).toBe(409);

    const recovered = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ url: SIGNED_URL, content_type: 'audio/mpeg' });
    expect(mockFinalizeWorkerAttemptRecording).toHaveBeenCalledTimes(2);
  });

  it('quarantines a digest mismatch and never mints a URL', async () => {
    configureAttempt();
    mockDownload.mockResolvedValue({ data: Buffer.concat([bytes, Buffer.from('tampered')]), error: null });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
    // THROUGH THE RPC (0108). The previous assertion — that the code sent
    // `{ recording_quarantined: true }` — is exactly what let the defect ship:
    // the fake has no CHECK constraint, so it passed while every real
    // execution hit `chk_phone_call_attempts_recording_ready` and 500'd.
    // Here we pin the contract; the constraint itself is proven against a real
    // Postgres in `app/supabase/tests/attempt_quarantine_assert.sql`.
    expect(mockRpc).toHaveBeenCalledWith(
      'quarantine_phone_attempt_recording',
      expect.objectContaining({
        p_attempt_id: ATTEMPT,
        p_reason: 'download_reverify_mismatch',
        p_actual_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    // And NOT by a bare flag write, which is the shape that could not execute.
    expect(updateCalls).not.toContainEqual({ recording_quarantined: true });
  });

  it('reports a FAILED quarantine as a failure, never as containment', async () => {
    configureAttempt();
    mockDownload.mockResolvedValue({ data: Buffer.concat([bytes, Buffer.from('tampered')]), error: null });
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'quarantine_phone_attempt_recording') {
        return Promise.resolve({ data: null, error: { message: 'check violation' } });
      }
      return Promise.resolve({ data: { status: 'ok' }, error: null });
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    // A 409 would tell the caller the object is contained. It is not.
    expect(res.status).toBe(500);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('a repeat click reports containment without writing second evidence', async () => {
    configureAttempt();
    mockDownload.mockResolvedValue({ data: Buffer.concat([bytes, Buffer.from('tampered')]), error: null });
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'quarantine_phone_attempt_recording') {
        return Promise.resolve({ data: { status: 'already_quarantined' }, error: null });
      }
      return Promise.resolve({ data: { status: 'ok' }, error: null });
    });
    const app = createTestApp(authAs('admin', 'admin-1'));
    const res = await request(app)
      .get(`/api/recordings/attempts/${ATTEMPT}/download`)
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });
});
