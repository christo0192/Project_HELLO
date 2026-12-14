/**
 * M047 S4: routes/hiku-actions.ts (POST /actions/:id/confirm, /actions/:id/decline,
 * /admin/clear-halt), through supertest with the in-memory Hiku store, the scripted driver and the
 * test-only live tool. Pins: the gates (kill switch 404 having read nothing, pilot 404, role 403),
 * validation 400, the HTTP contract of design 4 (200 / 404 / 409 / 410 / 503) and its bodies, the
 * confirming request's own bearer token reaching the handler, the fail-closed audit before
 * execution, and the admin halt clear.
 */

import { afterEach, describe, expect, it } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import { createHikuActionsRouter } from '../routes/hiku-actions.js';
import { hikuTestConfig, MAPPING_ID, OTHER_USER_ID, reply, setup, USER_ID } from '../lib/hiku/__tests__/helpers.js';
import type { HikuConfig } from '../lib/hiku/config.js';

const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };

let restoreSink: (() => void) | null = null;
function captureAudits(fail = false): AuditEntry[] {
  const entries: AuditEntry[] = [];
  const previous = getAuditSink();
  setAuditSink(async (entry) => {
    if (fail) throw new Error('sink down');
    entries.push(entry);
  });
  restoreSink = () => setAuditSink(previous);
  return entries;
}
afterEach(() => {
  restoreSink?.();
  restoreSink = null;
});

async function harness(opts: { role?: 'admin' | 'interviewer' | 'viewer' | null; userId?: string; config?: HikuConfig } = {}) {
  const t = setup({ outcomes: [reply('Here is the card.', { tool_calls: [ENABLE] })] });
  await t.send('put it live');
  const action = t.store.pendingActions[0];
  const background: Promise<unknown>[] = [];
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const role = opts.role === undefined ? 'admin' : opts.role;
    if (role) {
      (req as unknown as { authUser: unknown }).authUser = {
        id: opts.userId ?? USER_ID, email: 'dana.tester' + String.fromCharCode(64) + 'example.test', aal: 'aal1', active: true, appRole: role, orgId: null,
      };
    }
    next();
  });
  app.use('/api/hiku', createHikuActionsRouter({
    config: opts.config ?? t.config,
    store: t.store,
    registry: t.registry,
    engine: t.engine,
    events: t.events,
    runInBackground: (work) => void background.push(work),
  }));
  const settle = () => Promise.all(background);
  return { t, action, app, settle };
}

const confirmUrl = (id: string) => `/api/hiku/actions/${id}/confirm`;
const declineUrl = (id: string) => `/api/hiku/actions/${id}/decline`;

describe('gates', () => {
  it('HIKU_ENABLED off: 404 on every route, and nothing is decided', async () => {
    const { t, action, app } = await harness({ config: hikuTestConfig({ HIKU_ENABLED: 'false' }) });
    for (const [url, body] of [[confirmUrl(action.id), { preview_hash: action.previewHash }], [declineUrl(action.id), {}], ['/api/hiku/admin/clear-halt', { reason: 'test reason' }]] as const) {
      const res = await request(app).post(url).send(body);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { type: 'not_found', code: 'not_found', message: 'Not found' } });
    }
    expect(t.store.pendingActions[0].state).toBe('pending');
  });

  it('no signed-in user: 403; not on the pilot list: 404', async () => {
    const anon = await harness({ role: null });
    expect((await request(anon.app).post(confirmUrl(anon.action.id)).send({ preview_hash: anon.action.previewHash })).status).toBe(403);
    const outside = await harness({ config: hikuTestConfig({ HIKU_PILOT_USER_IDS: OTHER_USER_ID, HIKU_ASHBY_GO_LIVE_ENABLED: 'true' }) });
    expect((await request(outside.app).post(confirmUrl(outside.action.id)).send({ preview_hash: outside.action.previewHash })).status).toBe(404);
    expect(outside.t.store.pendingActions[0].state).toBe('pending');
  });

  it('a viewer gets 403 on confirm and decline; an interviewer gets 403 on clear-halt', async () => {
    const viewer = await harness({ role: 'viewer' });
    expect((await request(viewer.app).post(confirmUrl(viewer.action.id)).send({ preview_hash: viewer.action.previewHash })).status).toBe(403);
    expect((await request(viewer.app).post(declineUrl(viewer.action.id)).send({})).status).toBe(403);
    const interviewer = await harness({ role: 'interviewer' });
    expect((await request(interviewer.app).post('/api/hiku/admin/clear-halt').send({ reason: 'test reason' })).status).toBe(403);
    expect(viewer.t.store.pendingActions[0].state).toBe('pending');
  });

  it('validation: a bad id, a missing / malformed hash or an extra key is 400 and decides nothing', async () => {
    const { t, action, app } = await harness();
    for (const [url, body] of [
      [confirmUrl('not-a-uuid'), { preview_hash: action.previewHash }],
      [confirmUrl(action.id), {}],
      [confirmUrl(action.id), { preview_hash: 'ABC' }],
      [confirmUrl(action.id), { preview_hash: action.previewHash, args: { mapping_id: OTHER_USER_ID } }],
      [declineUrl(action.id), { reason: 'x' }],
      ['/api/hiku/admin/clear-halt', { reason: 'x' }],
    ] as const) {
      const res = await request(app).post(url).send(body);
      expect(res.status, url).toBe(400);
      expect(res.body.error).toMatchObject({ type: 'validation_error', code: 'invalid_request' });
    }
    expect(t.store.pendingActions[0].state).toBe('pending');
  });
});

describe('POST /actions/:id/confirm', () => {
  it('200 executed: the contract body, the request\'s own token, the audit row before execution and the outcome row', async () => {
    const audits = captureAudits();
    const { t, action, app, settle } = await harness();
    t.driver.push(reply('Done: the job is live now.'));
    const res = await request(app).post(confirmUrl(action.id)).set('Authorization', 'Bearer header.the-confirming-token.sig').send({ preview_hash: action.previewHash });
    await settle();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: {
        action_id: action.id,
        status: 'executed',
        code: null,
        verification: { status: 'verified' },
        new_action_id: null,
        confirmation_turn_id: expect.any(String),
      },
    });
    expect(t.toolState.world.handlerTokens).toEqual(['header.the-confirming-token.sig']);
    expect(audits.map((a) => [a.event, a.metadata])).toEqual([
      ['resource.update', { resource: 'hiku_action', action_id: action.id, tool: 'test.enable_mapping', decision: 'confirmed' }],
      ['resource.update', { resource: 'hiku_action', action_id: action.id, tool: 'test.enable_mapping', decision: 'executed' }],
    ]);
    expect(audits[0].userId).toBe(USER_ID);
  });

  it('409 on replay, 409 on a wrong hash, 404 for another user\'s card, 410 once expired', async () => {
    captureAudits();
    const { t, action, app, settle } = await harness();
    const wrong = await request(app).post(confirmUrl(action.id)).send({ preview_hash: 'f'.repeat(64) });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toEqual({ error: { type: 'conflict', code: 'hash_mismatch', message: 'This card has changed; reload it.' } });
    t.driver.push(reply('Done.'));
    expect((await request(app).post(confirmUrl(action.id)).send({ preview_hash: action.previewHash })).status).toBe(200);
    const replay = await request(app).post(confirmUrl(action.id)).send({ preview_hash: action.previewHash });
    expect(replay.status).toBe(409);
    expect(replay.body.error).toMatchObject({ type: 'conflict', code: 'already_decided' });
    expect(t.toolState.world.enableCalls).toBe(1);
    await settle();

    const other = await harness({ userId: OTHER_USER_ID });
    const notMine = await request(other.app).post(confirmUrl(other.action.id)).send({ preview_hash: other.action.previewHash });
    expect(notMine.status).toBe(404);
    expect(notMine.body.error.code).toBe('not_found');

    const late = await harness();
    late.t.store.clock = () => Date.now() + 11 * 60 * 1000;
    late.t.driver.push(reply('That card ran out of time.'));
    const expired = await request(late.app).post(confirmUrl(late.action.id)).send({ preview_hash: late.action.previewHash });
    await late.settle();
    expect(expired.status).toBe(410);
    expect(expired.body).toEqual({ error: { type: 'gone', code: 'expired', message: 'This card has expired.' } });
  });

  it('200 superseded with the fresh card id; 200 failed with the code when the switch is now off', async () => {
    captureAudits();
    const moved = await harness();
    moved.t.toolState.world.waiting = 4;
    moved.t.driver.push(reply('Updated card.'));
    const res = await request(moved.app).post(confirmUrl(moved.action.id)).send({ preview_hash: moved.action.previewHash });
    await moved.settle();
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'superseded', new_action_id: moved.t.store.pendingActions[1].id });

    const off = await harness({ config: hikuTestConfig({ HIKU_ASHBY_GO_LIVE_ENABLED: 'false' }) });
    off.t.driver.push(reply('It did not go through.'));
    const refused = await request(off.app).post(confirmUrl(off.action.id)).send({ preview_hash: off.action.previewHash });
    await off.settle();
    expect(refused.status).toBe(200);
    expect(refused.body.data).toMatchObject({ status: 'failed', code: 'switched_off' });
    expect(off.t.toolState.world.enableCalls).toBe(0);
  });

  it('the audit sink is down: 503, nothing executed', async () => {
    captureAudits(true);
    const { t, action, app, settle } = await harness();
    t.driver.push(reply('Nothing was done.'));
    const res = await request(app).post(confirmUrl(action.id)).send({ preview_hash: action.previewHash });
    await settle();
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ type: 'unavailable', code: 'audit_unavailable' });
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0].state).toBe('failed');
  });
});

describe('POST /actions/:id/decline', () => {
  it('200 declined and audited; then 409; another user 404', async () => {
    const audits = captureAudits();
    const { t, action, app, settle } = await harness();
    t.driver.push(reply('Fine.'));
    const res = await request(app).post(declineUrl(action.id)).send({});
    await settle();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { action_id: action.id, status: 'declined', confirmation_turn_id: expect.any(String) } });
    expect(audits.map((a) => a.metadata)).toEqual([{ resource: 'hiku_action', action_id: action.id, tool: 'test.enable_mapping', decision: 'declined' }]);
    expect((await request(app).post(declineUrl(action.id)).send({})).status).toBe(409);
    const other = await harness({ userId: OTHER_USER_ID });
    expect((await request(other.app).post(declineUrl(other.action.id)).send()).status).toBe(404);
    expect(t.toolState.world.enableCalls).toBe(0);
  });
});

describe('POST /admin/clear-halt', () => {
  it('admin with a reason clears the halt, audited first; nothing to clear answers cleared:false', async () => {
    const audits = captureAudits();
    const { t, app } = await harness();
    t.store.runtime.halted = true;
    t.store.runtime.haltedReason = 'automatic: isolation_breach';
    t.store.runtime.haltedAt = new Date().toISOString();
    const res = await request(app).post('/api/hiku/admin/clear-halt').send({ reason: 'checked the brain logs' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { cleared: true, previous_reason: 'automatic: isolation_breach' } });
    expect(t.store.runtime.halted).toBe(false);
    expect(audits[0]).toMatchObject({ event: 'resource.update', metadata: { resource: 'hiku_runtime', action: 'clear_halt', reason: 'checked the brain logs', halted: true, previous_reason: 'automatic: isolation_breach' } });
    const again = await request(app).post('/api/hiku/admin/clear-halt').send({ reason: 'again please' });
    expect(again.body).toEqual({ data: { cleared: false, previous_reason: null } });
  });

  it('the audit sink is down: 500 and the halt stays', async () => {
    captureAudits(true);
    const { t, app } = await harness();
    t.store.runtime.halted = true;
    t.store.runtime.haltedReason = 'automatic: isolation_breach';
    const res = await request(app).post('/api/hiku/admin/clear-halt').send({ reason: 'checked the brain logs' });
    expect(res.status).toBe(500);
    expect(t.store.runtime.halted).toBe(true);
  });
});
