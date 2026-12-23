/**
 * Candidate buckets API (0225): /api/buckets and /api/bucket-notifications.
 *
 * What this pins: the route is a thin shell over the database functions (access is decided there from the
 * login's confirmed email, which SQL tests prove): the acting user is the verified login and never a field of the
 * request; every database refusal maps to its contract status; a failed call is a 503; bodies are strict (an unknown
 * key, such as an author name, is a 400); a shared viewer reaches exactly the six entries (two of them POST) and
 * nothing else, near misses included; every mutating route refuses a shared principal itself; a staff viewer may
 * use buckets but no other write; a HEAD never opens a bucket; no comment text reaches a log line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

type Answer = Record<string, unknown>;
const db = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  answers: {} as Record<string, unknown>,
  fail: false,
}));

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      db.calls.push({ fn, args });
      if (db.fail) return { data: null, error: { message: 'boom with secret comment text' } };
      return { data: db.answers[fn] ?? { ok: true }, error: null };
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

import { isViewerBucketWrite, viewerReadOnly } from '../lib/rbac.js';
import { SHARED_VIEWER_ROUTES, sharedViewerGate } from '../lib/shared-viewer-routes.js';
import { bucketsRouter } from '../routes/buckets.js';
import { bucketNotificationsRouter } from '../routes/bucket-notifications.js';

const ME = '10000000-0000-4000-8000-000000000001';
const B = '20000000-0000-4000-8000-000000000002';
const C = '30000000-0000-4000-8000-000000000003';
const S = '40000000-0000-4000-8000-000000000004';

type Who = 'admin' | 'interviewer' | 'viewer' | 'shared';

function appFor(who: Who, opts: { gates?: boolean } = {}) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = {
      id: ME, appRole: who === 'shared' ? 'viewer' : who, active: true, ...(who === 'shared' ? { shared: true } : {}),
    };
    next();
  });
  if (opts.gates !== false) app.use(sharedViewerGate, viewerReadOnly);
  app.use(express.json());
  app.use('/api/buckets', bucketsRouter);
  app.use('/api/bucket-notifications', bucketNotificationsRouter);
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => { res.status(500).json({ error: 'internal' }); });
  return app;
}

const sendAs = (who: Who, method: string, path: string, body?: unknown, opts?: { gates?: boolean }) => {
  const r = (request(appFor(who, opts)) as unknown as Record<string, (p: string) => request.Test>)[method.toLowerCase()]!(path);
  return body === undefined ? r : r.send(body as object);
};

const isUniform403 = (res: request.Response) =>
  res.status === 403 && res.body?.error?.type === 'authorization_error' && res.body?.error?.message === 'Insufficient permissions';

let logged: string[] = [];

beforeEach(() => {
  db.calls.length = 0;
  db.answers = {};
  db.fail = false;
  logged = [];
  const capture = (chunk: unknown) => { logged.push(String(chunk)); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the acting user and the database answers', () => {
  it('passes the verified login as p_user, and a request cannot name another user or an author', async () => {
    db.answers.candidate_bucket_post = { ok: true, message: { id: S, author_name: 'Cole', mine: true, mark: 'yes', body: 'hi', created_at: 'x' } };
    const res = await sendAs('admin', 'POST', `/api/buckets/${B}/candidates/${C}/messages`, { mark: 'yes', body: 'hi' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ message: { id: S, author_name: 'Cole', mine: true, mark: 'yes', body: 'hi', created_at: 'x' } });
    expect(db.calls).toEqual([{ fn: 'candidate_bucket_post', args: { p_user: ME, p_bucket: B, p_candidate: C, p_mark: 'yes', p_body: 'hi' } }]);
    db.calls.length = 0;
    for (const extra of [{ author_name: 'Somebody Else' }, { author_email: 'x@dexity.com' }, { user_id: B }, { p_user: B }]) {
      const bad = await sendAs('admin', 'POST', `/api/buckets/${B}/candidates/${C}/messages`, { mark: 'yes', ...extra });
      expect(bad.status, JSON.stringify(extra)).toBe(400);
      expect(bad.body).toEqual({ error: 'invalid_request' });
    }
    expect(db.calls).toEqual([]);
  });

  it.each([
    ['not_found', 404], ['name_taken', 409], ['already_shared', 409], ['bucket_full', 409], ['bucket_limit', 409],
    ['share_limit', 409], ['thread_full', 409], ['invalid_name', 422], ['invalid_email', 422], ['empty_message', 422],
    ['cannot_share_with_self', 422], ['same_bucket', 422],
  ])('maps the database refusal %s to %i with the code as the body', async (code, status) => {
    db.answers.candidate_bucket_share = { ok: false, code };
    const res = await sendAs('admin', 'POST', `/api/buckets/${B}/shares`, { email: 'a@dexity.com' });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error: code });
  });

  it('an unknown refusal code, a failed call and a malformed answer are 503, with no database text in the body or a log line', async () => {
    db.answers.candidate_bucket_list = { ok: false, code: 'something_new' };
    expect((await sendAs('admin', 'GET', '/api/buckets')).status).toBe(503);
    db.answers.candidate_bucket_list = 'nonsense';
    expect((await sendAs('admin', 'GET', '/api/buckets')).status).toBe(503);
    db.fail = true;
    const res = await sendAs('admin', 'POST', `/api/buckets/${B}/candidates/${C}/messages`, { body: 'a private comment' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(logged.join('\n')).not.toMatch(/private comment|secret comment/);
  });

  it('forwards only the contract fields of an answer and sends no-store', async () => {
    db.answers.candidate_bucket_open = { ok: true, bucket: { id: B }, rows: [], shares: null, leaked: 'x', candidate_email: 'e@x.test' };
    const res = await sendAs('admin', 'GET', `/api/buckets/${B}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bucket: { id: B }, rows: [], shares: null });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('a HEAD never opens a bucket (opening marks a share seen)', async () => {
    const res = await sendAs('admin', 'HEAD', `/api/buckets/${B}`);
    expect(res.status).toBe(405);
    expect(db.calls).toEqual([]);
  });

  it('tells the database whether the reader is staff, and scopes no staff role to its own candidates (M056)', async () => {
    await sendAs('admin', 'GET', `/api/buckets/${B}`);
    await sendAs('interviewer', 'GET', `/api/buckets/${B}`);
    await sendAs('viewer', 'GET', `/api/buckets/${B}`);
    await sendAs('shared', 'GET', `/api/buckets/${B}`);
    expect(db.calls.map((c) => [c.args.p_staff, c.args.p_scope_owner])).toEqual([[true, null], [true, null], [false, null], [false, null]]);
    db.calls.length = 0;
    db.answers.candidate_bucket_create = { ok: true, bucket: { id: B }, added: 1, skipped: 0 };
    await sendAs('interviewer', 'POST', '/api/buckets', { name: 'Mine', candidate_ids: [C] });
    expect(db.calls[0]!.args).toEqual({ p_user: ME, p_name: 'Mine', p_colour: null, p_ids: [C], p_scope_owner: null });
  });
});

describe('strict request bodies', () => {
  it.each([
    ['POST', '/api/buckets', {}],
    ['POST', '/api/buckets', { name: 'x', extra: 1 }],
    ['POST', '/api/buckets', { name: 'x', colour: 'pink' }],
    ['POST', '/api/buckets', { name: 'x', candidate_ids: ['nope'] }],
    ['POST', '/api/buckets', { name: 'x', candidate_ids: Array.from({ length: 501 }, () => C) }],
    ['PATCH', `/api/buckets/${B}`, {}],
    ['PATCH', `/api/buckets/${B}`, { owner_id: ME }],
    ['POST', `/api/buckets/${B}/members`, {}],
    ['POST', `/api/buckets/${B}/members`, { add: [] }],
    ['POST', `/api/buckets/${B}/move`, { candidate_ids: [], to: C }],
    ['POST', `/api/buckets/${B}/move`, { candidate_ids: [C] }],
    ['POST', `/api/buckets/${B}/shares`, { email: 5 }],
    ['POST', `/api/buckets/${B}/shares`, { email: 'a@dexity.com', extra: true }],
    ['POST', `/api/buckets/${B}/candidates/${C}/messages`, {}],
    ['POST', `/api/buckets/${B}/candidates/${C}/messages`, { mark: 'sure' }],
    ['POST', `/api/buckets/${B}/candidates/${C}/messages`, { body: 'x'.repeat(2001) }],
    ['POST', `/api/buckets/${B}/candidates/${C}/messages`, { mark: 'yes', body: 'y'.repeat(4000) }],
    ['POST', '/api/bucket-notifications/seen', {}],
    ['POST', '/api/bucket-notifications/seen', { all: false }],
    ['POST', '/api/bucket-notifications/seen', { all: true, bucket_id: B }],
    ['GET', '/api/buckets/not-a-uuid', undefined],
    ['GET', '/api/buckets/for-candidate/not-a-uuid', undefined],
    ['DELETE', `/api/buckets/${B}/shares/nope`, undefined],
  ] as const)('%s %s %j is a 400 invalid_request and asks the database nothing', async (method, path, body) => {
    const res = await sendAs('admin', method, path, body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request' });
    expect(db.calls).toEqual([]);
  });

  it('accepts the contract shapes and answers their statuses', async () => {
    db.answers.candidate_bucket_create = { ok: true, bucket: { id: B }, added: 2, skipped: 1 };
    db.answers.candidate_bucket_update = { ok: true, bucket: { id: B } };
    db.answers.candidate_bucket_archive = { ok: true };
    db.answers.candidate_bucket_edit_members = { ok: true, added: 1, removed: 0, skipped: 0, size: 3 };
    db.answers.candidate_bucket_move = { ok: true, moved: 1, skipped: 0, size_from: 1, size_to: 2 };
    db.answers.candidate_bucket_share = { ok: true, share: { id: S, email: 'a@dexity.com', shared_at: 'x', opened: false } };
    db.answers.candidate_bucket_unshare = { ok: true };
    db.answers.candidate_bucket_thread = { ok: true, messages: [], can_post: true };
    db.answers.candidate_bucket_post = { ok: true, message: { id: S } };
    db.answers.candidate_bucket_for_candidate = { ok: true, mine: [], visible: [] };
    db.answers.candidate_bucket_notifications = { ok: true, unread: 2, items: [] };
    db.answers.candidate_bucket_notifications_seen = { ok: true, unread: 0 };
    const cases: Array<[string, string, unknown, number]> = [
      ['POST', '/api/buckets', { name: 'A', colour: 'blue', candidate_ids: [C] }, 201],
      ['PATCH', `/api/buckets/${B}`, { colour: 'grey' }, 200],
      ['DELETE', `/api/buckets/${B}`, undefined, 200],
      ['POST', `/api/buckets/${B}/members`, { remove: [C] }, 200],
      ['POST', `/api/buckets/${B}/move`, { candidate_ids: [C], to: S }, 200],
      ['POST', `/api/buckets/${B}/shares`, { email: 'a@dexity.com' }, 201],
      ['POST', `/api/buckets/${B}/candidates/${C}/messages`, { body: 'z'.repeat(2000) }, 201],
      ['DELETE', `/api/buckets/${B}/shares/${S}`, undefined, 200],
      ['GET', `/api/buckets/${B}/candidates/${C}/messages`, undefined, 200],
      ['GET', `/api/buckets/for-candidate/${C}`, undefined, 200],
      ['GET', '/api/bucket-notifications', undefined, 200],
      ['POST', '/api/bucket-notifications/seen', { all: true }, 200],
      ['POST', '/api/bucket-notifications/seen', { bucket_id: B, candidate_id: C }, 200],
    ];
    for (const [method, path, body, status] of cases) {
      const res = await sendAs('admin', method, path, body);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(status);
    }
    expect((await sendAs('admin', 'GET', '/api/bucket-notifications')).body).toEqual({ unread: 2, items: [] });
    // "for-candidate" is matched before "/:id".
    expect(db.calls.some((c) => c.fn === 'candidate_bucket_for_candidate')).toBe(true);
    expect(db.calls.some((c) => c.fn === 'candidate_bucket_open')).toBe(false);
  });
});

describe('who may call what', () => {
  const SIX: Array<[string, string, unknown]> = [
    ['GET', '/api/buckets', undefined],
    ['GET', `/api/buckets/${B}`, undefined],
    ['GET', `/api/buckets/${B}/candidates/${C}/messages`, undefined],
    ['POST', `/api/buckets/${B}/candidates/${C}/messages`, { mark: 'yes' }],
    ['GET', '/api/bucket-notifications', undefined],
    ['POST', '/api/bucket-notifications/seen', { all: true }],
  ];
  const OTHERS: Array<[string, string, unknown]> = [
    ['POST', '/api/buckets', { name: 'x' }],
    ['PATCH', `/api/buckets/${B}`, { name: 'x' }],
    ['DELETE', `/api/buckets/${B}`, undefined],
    ['POST', `/api/buckets/${B}/members`, { add: [C] }],
    ['POST', `/api/buckets/${B}/move`, { candidate_ids: [C], to: S }],
    ['POST', `/api/buckets/${B}/shares`, { email: 'a@dexity.com' }],
    ['DELETE', `/api/buckets/${B}/shares/${S}`, undefined],
    ['GET', `/api/buckets/for-candidate/${C}`, undefined],
  ];

  it('the six entries are exactly the shared-viewer list for buckets (two POST)', () => {
    const entries = SHARED_VIEWER_ROUTES.filter((r) => r.path.startsWith('/api/bucket'));
    expect(entries.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /api/bucket-notifications', 'GET /api/buckets', 'GET /api/buckets/:id',
      'GET /api/buckets/:id/candidates/:candidateId/messages',
      'POST /api/bucket-notifications/seen', 'POST /api/buckets/:id/candidates/:candidateId/messages',
    ]);
  });

  it('a shared viewer reaches the six entries', async () => {
    for (const [method, path, body] of SIX) {
      db.calls.length = 0;
      const res = await sendAs('shared', method, path, body);
      expect(isUniform403(res), `${method} ${path}`).toBe(false);
      expect(res.status, `${method} ${path}`).toBeLessThan(300);
      expect(db.calls.length, `${method} ${path}`).toBe(1);
    }
  });

  it('a shared viewer gets the uniform 403 and no database call on every other route and near miss', async () => {
    for (const [method, path, body] of OTHERS) {
      const res = await sendAs('shared', method, path, body);
      expect(isUniform403(res), `${method} ${path}`).toBe(true);
    }
    for (const [method, path] of [
      ['PUT', `/api/buckets/${B}/candidates/${C}/messages`], ['PATCH', `/api/buckets/${B}/candidates/${C}/messages`],
      ['DELETE', `/api/buckets/${B}/candidates/${C}/messages`], ['HEAD', `/api/buckets/${B}`], ['PUT', '/api/buckets'],
      ['GET', '/api/bucket-notifications/seen'], ['PUT', '/api/bucket-notifications/seen'], ['DELETE', '/api/bucket-notifications'],
      ['POST', '/api/bucket-notifications'], ['GET', `/api/buckets/${B}/`], ['GET', `/api/buckets/ABCDEFAB-CDEF-4ABC-8DEF-ABCDEFABCDEF`],
      ['POST', `/api/buckets/${B}/candidates/${C}/messages/`], ['GET', `/api/buckets/${B}/candidates/${C}/messages/x`],
      ['GET', `/api/buckets/for-candidate/${C}`],
    ]) {
      const res = await sendAs('shared', method, path, method === 'POST' ? {} : undefined);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(db.calls).toEqual([]);
  });

  it('even without the gate, a mutating route and the staff-only read refuse a shared principal themselves', async () => {
    for (const [method, path, body] of OTHERS) {
      const res = await sendAs('shared', method, path, body, { gates: false });
      expect(isUniform403(res), `${method} ${path}`).toBe(true);
    }
    expect(db.calls).toEqual([]);
  });

  it('a staff viewer may use buckets (any user), and no other write', async () => {
    for (const [method, path, body] of [...SIX, ...OTHERS]) {
      db.calls.length = 0;
      const res = await sendAs('viewer', method, path, body);
      expect(isUniform403(res), `${method} ${path}`).toBe(false);
      expect(db.calls.length, `${method} ${path}`).toBe(1);
    }
  });

  it('isViewerBucketWrite is an exact shape', () => {
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect(isViewerBucketWrite(method, '/api/buckets')).toBe(true);
      expect(isViewerBucketWrite(method, `/api/buckets/${B}/members`)).toBe(true);
      expect(isViewerBucketWrite(method, '/api/bucket-notifications/seen')).toBe(true);
    }
    for (const [method, path] of [
      ['PUT', '/api/buckets'], ['GET', '/api/buckets'], ['POST', '/api/bucketsx'], ['POST', '/api/buckets-evil/x'],
      ['POST', '/api/roles'], ['POST', '/api/candidates'], ['DELETE', '/api/bucket'], ['POST', 'api/buckets'],
      ['POST', '/x/api/buckets'], ['POST', '/api/notifications/seen'],
    ]) {
      expect(isViewerBucketWrite(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it('answers a staff viewer a write on a route that is not a bucket route with the viewer 403', async () => {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id: ME, appRole: 'viewer', active: true };
      next();
    });
    app.use(sharedViewerGate, viewerReadOnly);
    app.post('/api/roles', (_req, res) => { res.status(200).json({ reached: true }); });
    const res = await request(app).post('/api/roles').send({});
    expect(res.status).toBe(403);
  });
});
