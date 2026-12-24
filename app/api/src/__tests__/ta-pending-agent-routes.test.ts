/**
 * M059 TA-pending assistant routes: the switch (off = 404), staff only (shared viewer and viewer 403), a run is
 * visible to the user who started it only, strict bodies, and the contract shapes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

vi.mock('../lib/supabase.js', () => ({
  supabase: { rpc: async () => ({ data: null, error: { message: 'not used' } }), from: () => { throw new Error('not used'); } },
  RESUME_BUCKET: 'resumes_v2',
}));

import { createTaPendingAgentRouter } from '../routes/ta-pending-agent.js';
import { RunStore, type EngineDeps } from '../lib/ta-pending-agent/engine.js';

const ME = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const C1 = '30000000-0000-4000-8000-000000000001';

type Who = 'admin' | 'interviewer' | 'viewer' | 'shared';

let store: RunStore;
let release: () => void;
let gate: Promise<void>;

function deps(): EngineDeps {
  return {
    async readListPage() {
      return { rows: [{ id: C1, name: 'Someone', latest_recommendation: 'advance', latest_score: 3, scorecard_at: '2026-12-20T00:00:00Z' }], total: 1, has_more: false };
    },
    async readJobs() { return []; },
    async readCall() { return { turns: [{ speaker: 'candidate', text: 'I sold plans' }], criteria: [] }; },
    async callModel(_p, o) {
      await gate;
      return o.kind === 'interpret' ? { in_scope: true, title: 'Sales', criteria: 'sales', filters: {} } : { band: 'high', reason: 'sold plans' };
    },
    modelAvailable: () => true,
    async createBucket() { return { ok: true, bucketId: '40000000-0000-4000-8000-000000000004' }; },
    async archiveBucket() {},
    now: () => Date.now(),
    logger: { info: () => {}, error: () => {} },
  };
}

function appFor(who: Who, userId = ME) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = {
      id: userId, appRole: who === 'shared' ? 'viewer' : who, active: true, ...(who === 'shared' ? { shared: true } : {}),
    };
    next();
  });
  app.use(express.json());
  app.use('/api/ta-pending-agent', createTaPendingAgentRouter({ deps, store }));
  return app;
}

beforeEach(() => {
  process.env.TA_PENDING_AGENT_ENABLED = 'on';
  process.env.CANDIDATE_TA_DECISION = 'on';
  store = new RunStore();
  gate = new Promise<void>((r) => { release = r; });
});

afterEach(() => {
  release();
  delete process.env.TA_PENDING_AGENT_ENABLED;
  delete process.env.TA_PENDING_AGENT_ACCENT_LENS;
});

describe('/api/ta-pending-agent', () => {
  it('switch off: 404 not_found on every route', async () => {
    process.env.TA_PENDING_AGENT_ENABLED = 'off';
    for (const [m, p] of [['get', '/api/ta-pending-agent'], ['post', '/api/ta-pending-agent/runs'], ['get', `/api/ta-pending-agent/runs/${C1}`], ['post', `/api/ta-pending-agent/runs/${C1}/cancel`]] as const) {
      const res = await request(appFor('admin'))[m](p).send({ request: 'abc' });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }
  });

  it('shared viewer and viewer: 403', async () => {
    for (const who of ['shared', 'viewer'] as const) {
      expect((await request(appFor(who)).get('/api/ta-pending-agent')).status).toBe(403);
      expect((await request(appFor(who)).post('/api/ta-pending-agent/runs').send({ request: 'sort them' })).status).toBe(403);
    }
  });

  it('summary: enabled, pending and no running run; no-store', async () => {
    const res = await request(appFor('interviewer')).get('/api/ta-pending-agent');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ enabled: true, pending: 1, running_run_id: null, accent: 'off' });
  });

  it('summary: `accent` names the configured lens (audio, transcript or off), read at use', async () => {
    for (const [raw, accent] of [['audio', 'audio'], [' AUDIO ', 'audio'], ['on', 'transcript'], ['off', 'off'], ['junk', 'off']] as const) {
      process.env.TA_PENDING_AGENT_ACCENT_LENS = raw;
      const res = await request(appFor('admin')).get('/api/ta-pending-agent');
      expect(res.status).toBe(200);
      expect(res.body.accent).toBe(accent);
    }
  });

  it('audio mode: an accent request answers the audio note and never a score or a third', async () => {
    process.env.TA_PENDING_AGENT_ACCENT_LENS = 'audio';
    release();
    const prompts: string[] = [];
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id: ME, appRole: 'admin', active: true };
      next();
    });
    app.use(express.json());
    app.use('/api/ta-pending-agent', createTaPendingAgentRouter({
      store,
      deps: () => ({
        ...deps(),
        async readAccentScores(ids: string[]) {
          return new Map(ids.map((cid) => [cid, { candidate_id: cid, status: 'ok' as const, score: 0.61237, speech_seconds: 98.6 }]));
        },
        async callModel(p: string, o: { kind: 'interpret' | 'judge' }) {
          prompts.push(p);
          return o.kind === 'interpret'
            ? { in_scope: true, title: 'Non MTI', criteria: 'neutral accent', filters: {}, accent_only: true }
            : { band: 'high', reason: 'clear-sounding speech on the call' };
        },
      }),
    }));
    const start = await request(app).post('/api/ta-pending-agent/runs').send({ request: 'non MTI first' });
    await store.get(start.body.run_id)!.finished;
    const res = await request(app).get(`/api/ta-pending-agent/runs/${start.body.run_id}`);
    expect(res.body).toMatchObject({ status: 'done', accent_lens: true });
    expect(res.body.accent_note).toMatch(/^Accent was sorted by listening to the call recording with a voice model, not from the text\./);
    expect(res.body.accent_note).toContain('0 of 1 candidates had no listening result');
    expect(res.body.result.left_out).toEqual({ no_transcript: 0, model_failed: 0, over_cap: 0, no_accent_result: 0 });
    expect(prompts.some((p) => p.includes('sounds_like: upper third of the reference group; own speech heard: 99 seconds'))).toBe(true);
    for (const s of ['0.61237', '0.612', '98.6', 'third', 'reference group']) expect(JSON.stringify(res.body)).not.toContain(s);
  });

  it('body validation: missing, too short, too long or an unknown key is 400 invalid_request', async () => {
    for (const body of [{}, { request: 'ab' }, { request: 'x'.repeat(1001) }, { request: 'sort them', extra: 1 }, { request: 5 }]) {
      const res = await request(appFor('admin')).post('/api/ta-pending-agent/runs').send(body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    }
  });

  it('start, read as owner, 404 for another user, 409 for a second start, cancel', async () => {
    const start = await request(appFor('admin')).post('/api/ta-pending-agent/runs').send({ request: 'put B2C sales first' });
    expect(start.status).toBe(202);
    const runId = start.body.run_id as string;
    expect(runId).toMatch(/^[0-9a-f-]{36}$/);

    const mine = await request(appFor('admin')).get(`/api/ta-pending-agent/runs/${runId}`);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ run_id: runId, status: 'reading', request: 'put B2C sales first', accent_lens: false, accent_note: null, filters_applied: [], result: null });

    expect((await request(appFor('admin', OTHER)).get(`/api/ta-pending-agent/runs/${runId}`)).status).toBe(404);
    expect((await request(appFor('admin', OTHER)).post(`/api/ta-pending-agent/runs/${runId}/cancel`)).status).toBe(404);
    expect((await request(appFor('admin')).get('/api/ta-pending-agent/runs/not-a-uuid')).status).toBe(404);

    const again = await request(appFor('admin')).post('/api/ta-pending-agent/runs').send({ request: 'another one' });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'run_in_progress', run_id: runId });

    const summary = await request(appFor('admin')).get('/api/ta-pending-agent');
    expect(summary.body.running_run_id).toBe(runId);

    const cancel = await request(appFor('admin')).post(`/api/ta-pending-agent/runs/${runId}/cancel`);
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ ok: true });
    release();
    await store.get(runId)!.finished;
    const after = await request(appFor('admin')).get(`/api/ta-pending-agent/runs/${runId}`);
    expect(after.body).toMatchObject({ status: 'failed', error: 'interrupted', result: null });
  });

  it('a finished run answers its result in the contract shape', async () => {
    release();
    const start = await request(appFor('admin')).post('/api/ta-pending-agent/runs').send({ request: 'put B2C sales first' });
    await store.get(start.body.run_id)!.finished;
    const res = await request(appFor('admin')).get(`/api/ta-pending-agent/runs/${start.body.run_id}`);
    expect(res.body.status).toBe('done');
    expect(res.body.title).toBe('Sales');
    expect(res.body.result.buckets[0]).toMatchObject({ band: 'high', bucket_id: '40000000-0000-4000-8000-000000000004', count: 1 });
    expect(res.body.result.rows[0]).toEqual({ candidate_id: C1, name: 'Someone', band: 'high', reason: 'sold plans', ai_recommendation: 'select', overrode_ai: false });
    expect(res.body.result.left_out).toEqual({ no_transcript: 0, model_failed: 0, over_cap: 0, no_accent_result: 0 });
    expect(res.body.result.note).toBeNull();
  });
});
