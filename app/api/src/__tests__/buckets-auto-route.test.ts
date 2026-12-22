/**
 * Candidate buckets API, release 3 (0228): buckets that fill themselves. The scaffold is buckets-route.test.ts's.
 *
 * What this pins: `rule_params` is read and cleaned before the database (search text, no filter, an unknown key, a
 * bad value and both kinds at once never reach it); the database gets the cleaned rule and its rebuilt address, and a
 * picked bucket is made exactly as before; the three new refusal codes map to their statuses; the new answer fields
 * are forwarded and nothing else; an older database's answers come out in the release 1 shapes.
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

import { viewerReadOnly } from '../lib/rbac.js';
import { sharedViewerGate } from '../lib/shared-viewer-routes.js';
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

const JOB = '50000000-0000-4000-8000-000000000005';
const AUTO_FIELDS = ['bucket', 'rows', 'shares', 'total', 'total_capped', 'paused', 'stale', 'facts_as_of', 'rule_params'];

describe('creating a bucket that fills itself', () => {
  it('sends the cleaned rule and its rebuilt address, and nothing extra for a picked bucket', async () => {
    db.answers.candidate_bucket_create = { ok: true, bucket: { id: B, kind: 'auto', size: null }, added: 0, skipped: 0 };
    const res = await sendAs('interviewer', 'POST', '/api/buckets', { name: 'Warm this week', rule_params: `?added=7d&lead=warm&job=${JOB}` });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ bucket: { id: B, kind: 'auto', size: null }, added: 0, skipped: 0 });
    expect(db.calls[0]).toEqual({ fn: 'candidate_bucket_create', args: {
      p_user: ME, p_name: 'Warm this week', p_colour: null, p_ids: [], p_scope_owner: null,
      p_rule: { job_id: JOB, lead: 'warm', added: { preset: '7d' } }, p_rule_params: `job=${JOB}&added=7d&lead=warm`,
    } });
    db.calls.length = 0;
    // From a sorted list on page 2: the view keys are dropped, the same rule is sent.
    const sorted = await sendAs('interviewer', 'POST', '/api/buckets', { name: 'Warm this week', rule_params: `?sort=score&dir=desc&page=2&size=50&added=7d&lead=warm&job=${JOB}` });
    expect(sorted.status).toBe(201);
    expect(db.calls[0]!.args).toMatchObject({ p_rule: { job_id: JOB, lead: 'warm', added: { preset: '7d' } }, p_rule_params: `job=${JOB}&added=7d&lead=warm` });
    db.calls.length = 0;
    await sendAs('admin', 'POST', '/api/buckets', { name: 'Picked', candidate_ids: [C] });
    expect(Object.keys(db.calls[0]!.args).sort()).toEqual(['p_colour', 'p_ids', 'p_name', 'p_scope_owner', 'p_user']);
  });

  it('refuses before the database: search text, no filter, an unknown key, a bad value, both kinds at once', async () => {
    const cases: Array<[unknown, number, unknown]> = [
      [{ name: 'x', rule_params: 'q=priya' }, 422, { error: 'invalid_rule' }],
      [{ name: 'x', rule_params: '' }, 422, { error: 'invalid_rule' }],
      [{ name: 'x', rule_params: 'status=new&bucket=b' }, 422, { error: 'unsupported_filter', keys: ['bucket'] }],
      [{ name: 'x', rule_params: 'status=new&status=hold' }, 400, { error: 'invalid_request' }],
      [{ name: 'x', rule_params: 'status=new', candidate_ids: [C] }, 400, { error: 'invalid_request' }],
      [{ name: 'x', rule_params: 'a'.repeat(4097) }, 400, { error: 'invalid_request' }],
      [{ name: 'x', rule_params: 7 }, 400, { error: 'invalid_request' }],
    ];
    for (const [body, status, answer] of cases) {
      const res = await sendAs('admin', 'POST', '/api/buckets', body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(status);
      expect(res.body).toEqual(answer);
    }
    expect(db.calls).toEqual([]);
  });

  it('a shared viewer cannot create one (the uniform 403, no database call)', async () => {
    const res = await sendAs('shared', 'POST', '/api/buckets', { name: 'x', rule_params: 'status=new' });
    expect(isUniform403(res)).toBe(true);
    expect(db.calls).toEqual([]);
  });
});

describe('the database answers of release 3', () => {
  it.each([['auto_bucket', 422], ['invalid_rule', 422], ['not_matching', 409]])('maps %s to %i', async (code, status) => {
    db.answers.candidate_bucket_edit_members = { ok: false, code };
    const res = await sendAs('admin', 'POST', `/api/buckets/${B}/members`, { add: [C] });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error: code });
  });

  it('a post for someone who no longer matches is 409 not_matching; move into or out of one is 422 auto_bucket', async () => {
    db.answers.candidate_bucket_post = { ok: false, code: 'not_matching' };
    expect((await sendAs('admin', 'POST', `/api/buckets/${B}/candidates/${C}/messages`, { mark: 'yes' })).status).toBe(409);
    db.answers.candidate_bucket_move = { ok: false, code: 'auto_bucket' };
    const mv = await sendAs('admin', 'POST', `/api/buckets/${B}/move`, { to: S, candidate_ids: [C] });
    expect([mv.status, mv.body]).toEqual([422, { error: 'auto_bucket' }]);
  });

  it('GET / forwards auto; GET /:id forwards the auto fields and nothing else; the thread forwards matches', async () => {
    db.answers.candidate_bucket_list = { ok: true, buckets: [{ id: B, kind: 'auto', size: null }], auto: true, other: 1 };
    expect((await sendAs('viewer', 'GET', '/api/buckets')).body).toEqual({ buckets: [{ id: B, kind: 'auto', size: null }], auto: true });
    db.answers.candidate_bucket_open = {
      ok: true, bucket: { id: B, kind: 'auto' }, rows: [], shares: [], total: 1234, total_capped: false, paused: false,
      stale: null, facts_as_of: '2026-12-22T00:00:00Z', rule_params: 'status=new', leaked: 'x',
    };
    const open = await sendAs('admin', 'GET', `/api/buckets/${B}`);
    expect(Object.keys(open.body).sort()).toEqual([...AUTO_FIELDS].sort());
    expect(open.body).toMatchObject({ total: 1234, rule_params: 'status=new', stale: null, paused: false });
    db.answers.candidate_bucket_thread = { ok: true, messages: [], can_post: false, matches: false, x: 1 };
    expect((await sendAs('shared', 'GET', `/api/buckets/${B}/candidates/${C}/messages`)).body).toEqual({ messages: [], can_post: false, matches: false });
  });

  it('an older database (no auto in its answers) gives the release 1 shapes unchanged', async () => {
    db.answers.candidate_bucket_list = { ok: true, buckets: [] };
    expect((await sendAs('admin', 'GET', '/api/buckets')).body).toEqual({ buckets: [] });
    db.answers.candidate_bucket_open = { ok: true, bucket: { id: B }, rows: [], shares: null };
    expect((await sendAs('admin', 'GET', `/api/buckets/${B}`)).body).toEqual({ bucket: { id: B }, rows: [], shares: null });
  });
});
