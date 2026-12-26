/**
 * The two session routes of the retired browser interview, POST /api/livekit/:id/recording and
 * /complete, on the REAL app over a real socket.
 *
 *  - Lane retired (production): 410 while the request body is still arriving, whatever its type.
 *  - Lane enabled: the caller and the session are checked while the body is still arriving; only an
 *    admitted upload is read, and the session is checked once more after it.
 *
 * Every "still arriving" case declares a large body, sends its first bytes and never finishes. The
 * answer can then only come from code that did not wait for the body.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  storageUpload: vi.fn(),
  validateGrant: vi.fn(),
  resolveFullAuth: vi.fn(),
}));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: mocks.from,
    rpc: mocks.rpc,
    auth: { getUser: vi.fn() },
    storage: { from: () => ({ upload: mocks.storageUpload, remove: vi.fn() }) },
  },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/candidate-access.js', () => ({ validateGrant: mocks.validateGrant, createGrant: vi.fn() }));
vi.mock('../lib/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth.js')>()),
  resolveFullAuth: mocks.resolveFullAuth,
}));

import { createApp } from '../app.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';

const FLAG = 'LEGACY_BROWSER_SCREENING_ENABLED';
const SESSION = '30000000-0000-4000-8000-000000000001';
const GRANT = 'c'.repeat(64);
const DECLARED_BYTES = 20 * 1024 * 1024;
const BOUNDARY = 'x-test-boundary';
const MULTIPART = `multipart/form-data; boundary=${BOUNDARY}`;
const FILE_HEAD = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.webm"\r\nContent-Type: audio/webm\r\n\r\n`;

const OPEN_SESSION = {
  owner_id: 'staff-1', recording_object_key: null, recording_egress_id: null, recording_egress_status: null,
  recording_deleted_at: null, recording_revoked_at: null, recording_quarantined: false, interview_round_id: null,
};

let server: http.Server;
let port: number;
/** Session rows served in turn; the last one repeats. */
let sessions: Array<Record<string, unknown> | null>;
let sessionReads: number;

interface Answer { status: number; body: Record<string, unknown> }

/** POST with a declared large body of which only `head` is ever sent. */
function postUnfinished(path: string, headers: Record<string, string>, head: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port, path, method: 'POST', agent: false,
      headers: { 'Content-Length': String(DECLARED_BYTES), ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode!, body: JSON.parse(text) as Record<string, unknown> });
        req.destroy();
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('no answer while the body was still arriving'));
    }, 3_000);
    req.on('error', () => undefined);
    req.write(head);
  });
}

/** POST a complete one-file form. */
async function postFile(headers: Record<string, string>): Promise<Answer> {
  const form = new FormData();
  const bytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]);
  form.append('file', new Blob([bytes], { type: 'audio/webm' }), 'a.webm');
  const res = await fetch(`http://127.0.0.1:${port}/api/livekit/${SESSION}/recording`, { method: 'POST', headers, body: form });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const previousFlag = process.env[FLAG];

beforeAll(async () => {
  server = createApp({ nodeEnv: 'test', auditSinkOverride: () => undefined }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  vi.clearAllMocks();
  sessions = [OPEN_SESSION];
  sessionReads = 0;
  mocks.from.mockImplementation(() => {
    const query: Record<string, unknown> = {
      select: () => query,
      eq: () => query,
      single: async () => {
        const row = sessions[Math.min(sessionReads, sessions.length - 1)];
        sessionReads += 1;
        return { data: row, error: null };
      },
    };
    return query;
  });
  mocks.rpc.mockResolvedValue({ data: { status: 'ok' }, error: null });
  mocks.storageUpload.mockResolvedValue({ error: null });
  mocks.resolveFullAuth.mockResolvedValue({ ok: false, status: 401 });
  mocks.validateGrant.mockResolvedValue({ ok: false });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  if (previousFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = previousFlag;
});

describe('lane retired: both routes answer 410 before the body', () => {
  beforeEach(() => { process.env[FLAG] = 'false'; });

  it.each([
    ['recording, a file', 'recording', MULTIPART, FILE_HEAD],
    ['recording, JSON', 'recording', 'application/json', '{"a":"'],
    ['complete, JSON', 'complete', 'application/json', '{"a":"'],
    ['complete, a file', 'complete', MULTIPART, FILE_HEAD],
  ])('%s', async (_name, route, type, head) => {
    const res = await postUnfinished(`/api/livekit/${SESSION}/${route}`, { 'Content-Type': type, 'x-grant-token': GRANT }, head);
    expect(res).toEqual({ status: 410, body: { error: 'browser_screening_retired' } });
    expect(mocks.validateGrant).not.toHaveBeenCalled();
    expect(mocks.resolveFullAuth).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('leaves the neighbouring routes alone', async () => {
    const grant = await fetch(`http://127.0.0.1:${port}/api/livekit/grant/recording`, { method: 'POST' });
    expect(grant.status).toBe(400);
    const context = await fetch(`http://127.0.0.1:${port}/api/livekit/worker-context`, { method: 'POST' });
    expect(context.status).not.toBe(410);
  });
});

describe('lane enabled: the caller is checked before the upload is read', () => {
  beforeEach(() => { process.env[FLAG] = 'true'; });
  const upload = (headers: Record<string, string> = {}) =>
    postUnfinished(`/api/livekit/${SESSION}/recording`, { 'Content-Type': MULTIPART, ...headers }, FILE_HEAD);

  it('refuses a caller with no credential (401)', async () => {
    expect(await upload()).toEqual({ status: 401, body: { error: 'authentication_required' } });
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('refuses a grant that is not for this session (403)', async () => {
    mocks.validateGrant.mockResolvedValue({ ok: true, payload: { session_id: 'another' } });
    expect((await upload({ 'x-grant-token': GRANT })).status).toBe(403);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('refuses an interviewer who does not own the session (403)', async () => {
    mocks.resolveFullAuth.mockResolvedValue({ ok: true, user: { id: 'staff-2', appRole: 'interviewer' } });
    expect((await upload({ Authorization: 'Bearer made.up.token-value' })).status).toBe(403);
  });

  it.each([
    ['unknown', null, 404],
    ['erased', { ...OPEN_SESSION, recording_deleted_at: '2026-01-01T00:00:00Z' }, 404],
    ['quarantined', { ...OPEN_SESSION, recording_quarantined: true }, 409],
    ['revoked', { ...OPEN_SESSION, recording_revoked_at: '2026-01-01T00:00:00Z' }, 403],
    ['already recorded', { ...OPEN_SESSION, recording_object_key: 'k.webm' }, 409],
    ['a Lexy round', { ...OPEN_SESSION, interview_round_id: 'round-1' }, 409],
  ])('refuses a session that takes no upload: %s', async (_name, row, status) => {
    mocks.validateGrant.mockResolvedValue({ ok: true, payload: { session_id: SESSION } });
    sessions = [row];
    expect((await upload({ 'x-grant-token': GRANT })).status).toBe(status);
  });

  it('stores the file of an admitted caller', async () => {
    mocks.validateGrant.mockResolvedValue({ ok: true, payload: { session_id: SESSION } });
    const res = await postFile({ 'x-grant-token': GRANT });
    expect(res.status).toBe(200);
    expect(mocks.validateGrant).toHaveBeenCalledOnce();
    expect(mocks.storageUpload).toHaveBeenCalledOnce();
  });

  it('refuses an admitted caller whose form has an extra field or no file (400)', async () => {
    mocks.validateGrant.mockResolvedValue({ ok: true, payload: { session_id: SESSION } });
    const url = `http://127.0.0.1:${port}/api/livekit/${SESSION}/recording`;
    const extra = new FormData();
    extra.append('session_override', 'x');
    extra.append('file', new Blob([Buffer.alloc(8)], { type: 'audio/webm' }), 'a.webm');
    const res = await fetch(url, { method: 'POST', headers: { 'x-grant-token': GRANT }, body: extra });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: { type: string } }).error.type).toBe('malformed_request');
    expect((await fetch(url, { method: 'POST', headers: { 'x-grant-token': GRANT } })).status).toBe(400);
    expect(mocks.storageUpload).not.toHaveBeenCalled();
  });

  it('checks the session again once the file is in: erased meanwhile means nothing is stored', async () => {
    mocks.validateGrant.mockResolvedValue({ ok: true, payload: { session_id: SESSION } });
    sessions = [OPEN_SESSION, { ...OPEN_SESSION, recording_deleted_at: '2026-01-01T00:00:00Z' }];
    expect((await postFile({ 'x-grant-token': GRANT })).status).toBe(404);
    expect(mocks.storageUpload).not.toHaveBeenCalled();
  });
});
