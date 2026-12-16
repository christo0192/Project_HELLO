/**
 * 0208 Calling rules routes (routes/ashby-phone-routing.ts), mounted inside
 * the Mission Control router: admin-only writes, the kill switch answers 409,
 * a database before 0208 answers 503 / available false, the CAS conflict is a
 * 409, and a test takes the Ashby candidate id strictly from a pasted link,
 * looks the person up once, shows the name once and queues the same signal a
 * webhook would.
 */
import { describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createAshbyMissionControlRouter } from '../routes/ashby-mission-control.js';
import { candidateIdFromAshbyLink, type PhoneRoutingRouteDeps } from '../routes/ashby-phone-routing.js';
import { stageDedupId, CANDIDATE_STAGE_CHANGE_ACTION } from '../integrations/ashby/extractors.js';
import type { MissionControlStore } from '../integrations/ashby/workflow-stores.js';

const ACTOR = '22222222-2222-4222-8222-222222222222';
const MAPPING = '11111111-1111-4111-8111-111111111111';
const PASS = '33333333-3333-4333-8333-333333333333';
const COLD_BOT = '44444444-4444-4444-8444-444444444444';
const CAND = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const JOB = 'job_live';
const CHRISTY = 'stage_christy';
const NEW_LEAD = 'stage_new_lead';

const OVERVIEW = {
  status: 'ok',
  control: { version: 4, new_lead_stage_ids: [NEW_LEAD], go_live_at: null, cold: { on: false, on_at: null, first_on_at: null }, warm: { on: false, on_at: null, first_on_at: null } },
  jobs: [],
  tests: [],
};

function harness(role: string | null, over: Partial<PhoneRoutingRouteDeps> = {}, stageId = NEW_LEAD) {
  const rpc = vi.fn(async (fn: string, _args: Record<string, unknown>) => {
    if (fn === 'phone_routing_overview') return { data: OVERVIEW, error: null };
    if (fn === 'arm_phone_routing_test') return { data: { status: 'ok', pass_id: PASS, expires_at: '2026-12-16T12:00:00Z' }, error: null };
    return { data: { status: 'ok', version: 5 }, error: null };
  });
  const record = vi.fn(async (_input: Record<string, unknown>) => ({ status: 'inserted' as const, id: 'r', enqueued: false, workPending: false }));
  const enqueue = vi.fn(async (_name: string, _payload: unknown, _options: { dedupKey?: string; maxAttempts?: number; scheduledAt?: Date }) => ({}));
  const reader = {
    candidateInfo: vi.fn(async () => ({ results: { id: CAND, name: 'Test Person', applicationIds: ['app_other', 'app_1'] } })),
    applicationInfo: vi.fn(async (id: string) => ({
      results: id === 'app_1'
        ? { id: 'app_1', job: { id: JOB }, currentInterviewStage: { id: stageId }, candidate: { id: CAND } }
        : { id, job: { id: 'job_other' }, currentInterviewStage: { id: NEW_LEAD } },
    })),
  };
  const deps: PhoneRoutingRouteDeps = {
    lanesEnabled: () => true,
    rpc,
    reader: () => reader as never,
    receipts: () => ({ record }),
    readAgents: async () => [{ id: COLD_BOT, name: 'Cold advisor', bot_type: 'cold' }],
    readMapping: async (id) => (id === MAPPING ? { id: MAPPING, externalJobId: JOB, aiStageId: CHRISTY, activationAt: '2026-12-01T00:00:00Z', live: true } : null),
    readPass: async (id) => (id === PASS ? { id: PASS, mappingId: MAPPING, lane: 'cold', externalCandidateId: CAND, armedAt: '2026-12-16T09:00:00Z', active: true } : null),
    signalQueue: () => ({ enqueue }),
    linkExists: async () => false,
    now: () => new Date('2026-12-16T10:00:00Z'),
    ...over,
  };
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    if (role) (req as unknown as { authUser: unknown }).authUser = { id: ACTOR, appRole: role };
    next();
  });
  a.use('/mc', createAshbyMissionControlRouter({ store: {} as MissionControlStore, phoneRouting: deps }));
  return { a, rpc, record, reader, enqueue };
}

describe('candidateIdFromAshbyLink', () => {
  it.each([
    [CAND, CAND],
    [`  ${CAND.toUpperCase()}  `, CAND],
    [`https://app.ashbyhq.com/candidates/${CAND}`, CAND],
    [`https://app.ashbyhq.com/candidate-searches/new/right-side/candidates/${CAND}?applicationId=55555555-5555-4555-8555-555555555555`, CAND],
    [`https://app.ashbyhq.com/jobs/66666666-6666-4666-8666-666666666666/candidates/${CAND}/feedback`, CAND],
  ])('accepts %s', (raw, want) => {
    expect(candidateIdFromAshbyLink(raw)).toBe(want);
  });
  it.each([
    ['', null], ['not a link', null], [`http://app.ashbyhq.com/candidates/${CAND}`, null],
    [`https://evil.example.com/candidates/${CAND}`, null],
    ['https://app.ashbyhq.com/candidates/', null],
    [`https://app.ashbyhq.com/x/${CAND}/y/66666666-6666-4666-8666-666666666666`, null],
    [`https://app.ashbyhq.com/candidates?id=${CAND}`, null],
    // A job or application link carries another id: never guessed from.
    [`https://app.ashbyhq.com/jobs/${CAND}`, null],
    [`https://app.ashbyhq.com/jobs/66666666-6666-4666-8666-666666666666/applications/${CAND}`, null],
    [42, null],
  ])('refuses %s', (raw, want) => {
    expect(candidateIdFromAshbyLink(raw)).toBe(want);
  });
});

describe('GET /routing', () => {
  it('interviewer reads the overview plus the agents', async () => {
    const { a } = harness('interviewer');
    const res = await request(a).get('/mc/routing');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, available: true, lanesEnabled: true, control: { version: 4 }, agents: [{ id: COLD_BOT }] });
  });
  it('a database before 0208: available false, database_not_ready (no guess)', async () => {
    const { a } = harness('admin', { rpc: async () => ({ data: null, error: { code: 'PGRST202' } }) });
    const res = await request(a).get('/mc/routing');
    expect(res.body).toEqual({ ok: true, available: false, lanesEnabled: true, reason: 'database_not_ready' });
  });
  it.each(['viewer', null])('%s is refused', async (role) => {
    const res = await request(harness(role).a).get('/mc/routing');
    expect([401, 403]).toContain(res.status);
  });
});

describe('POST /routing/switch', () => {
  it('admin: CAS write with the actor', async () => {
    const { a, rpc } = harness('admin');
    const res = await request(a).post('/mc/routing/switch').send({ lane: 'cold', on: true, expected_version: 4 });
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('set_phone_routing_switch', { p_lane: 'cold', p_on: true, p_expected_version: 4, p_actor_id: ACTOR });
  });
  it('a stale version is 409 version_conflict', async () => {
    const { a } = harness('admin', { rpc: async () => ({ data: { status: 'version_conflict', version: 5 }, error: null }) });
    const res = await request(a).post('/mc/routing/switch').send({ lane: 'warm', on: true, expected_version: 4 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('version_conflict');
  });
  it('kill switch off: 409 routing_lanes_disabled, nothing called', async () => {
    const { a, rpc } = harness('admin', { lanesEnabled: () => false });
    const res = await request(a).post('/mc/routing/switch').send({ lane: 'cold', on: true, expected_version: 4 });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'routing_lanes_disabled' });
    expect(rpc).not.toHaveBeenCalled();
  });
  it('database before 0208: 503 routing_unavailable', async () => {
    const { a } = harness('admin', { rpc: async () => ({ data: null, error: { code: 'PGRST202' } }) });
    const res = await request(a).post('/mc/routing/switch').send({ lane: 'cold', on: false, expected_version: 1 });
    expect(res.status).toBe(503);
  });
  it.each([{}, { lane: 'legacy', on: true, expected_version: 1 }, { lane: 'cold', on: 'yes', expected_version: 1 }, { lane: 'cold', on: true, expected_version: 0 }])(
    'invalid body %j is 400', async (body) => {
      const { a, rpc } = harness('admin');
      expect((await request(a).post('/mc/routing/switch').send(body)).status).toBe(400);
      expect(rpc).not.toHaveBeenCalled();
    });
  it.each(['interviewer', 'viewer', null])('%s cannot switch', async (role) => {
    const { a, rpc } = harness(role);
    const res = await request(a).post('/mc/routing/switch').send({ lane: 'cold', on: true, expected_version: 4 });
    expect([401, 403]).toContain(res.status);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('POST /mappings/:id/lanes', () => {
  it('sets both, null detaches', async () => {
    const { a, rpc } = harness('admin');
    const res = await request(a).post(`/mc/mappings/${MAPPING}/lanes`).send({ cold_role_id: COLD_BOT, warm_role_id: null });
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('set_ashby_mapping_lanes', { p_mapping_id: MAPPING, p_cold_role_id: COLD_BOT, p_warm_role_id: null, p_actor_id: ACTOR });
  });
  it('a refusal code is a 409 with the code; not_found is 404', async () => {
    const wrong = harness('admin', { rpc: async () => ({ data: { status: 'cold_role_not_cold' }, error: null }) });
    const r1 = await request(wrong.a).post(`/mc/mappings/${MAPPING}/lanes`).send({ cold_role_id: COLD_BOT, warm_role_id: null });
    expect(r1.status).toBe(409);
    expect(r1.body.error).toBe('cold_role_not_cold');
    const gone = harness('admin', { rpc: async () => ({ data: { status: 'not_found' }, error: null }) });
    expect((await request(gone.a).post(`/mc/mappings/${MAPPING}/lanes`).send({ cold_role_id: null, warm_role_id: null })).status).toBe(404);
  });
  it.each([{ cold_role_id: COLD_BOT }, { cold_role_id: 'x', warm_role_id: null }, { cold_role_id: null, warm_role_id: null, extra: 1 }])(
    'invalid body %j is 400', async (body) => {
      expect((await request(harness('admin').a).post(`/mc/mappings/${MAPPING}/lanes`).send(body)).status).toBe(400);
    });
  it('interviewer cannot set bots', async () => {
    const res = await request(harness('interviewer').a).post(`/mc/mappings/${MAPPING}/lanes`).send({ cold_role_id: null, warm_role_id: null });
    expect(res.status).toBe(403);
  });
});

const NOW = Date.parse('2026-12-16T10:00:00Z');

describe('POST /routing/tests', () => {
  it('looks the candidate up FIRST, arms, then schedules the webhook signal 20 s later; the name once', async () => {
    const { a, rpc, record, reader, enqueue } = harness('admin');
    const res = await request(a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: `https://app.ashbyhq.com/candidates/${CAND}` });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, check: 'found_in_stage', candidate_name: 'Test Person', test: { pass_id: PASS } });
    expect(reader.candidateInfo.mock.invocationCallOrder[0]).toBeLessThan(rpc.mock.invocationCallOrder.find((_, i) => rpc.mock.calls[i][0] === 'arm_phone_routing_test')!);
    expect(rpc).toHaveBeenCalledWith('arm_phone_routing_test', {
      p_mapping_id: MAPPING, p_lane: 'cold', p_external_candidate_id: CAND, p_minutes: 120, p_actor_id: ACTOR,
    });
    const id = stageDedupId('app_1', NEW_LEAD);
    // The receipt now, with no job...
    expect(record).toHaveBeenCalledWith({ webhookActionId: id, action: CANDIDATE_STAGE_CHANGE_ACTION, metadata: { source: 'routing_test' } });
    // ...and the job after the lane cache.
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [queue, payload, options] = enqueue.mock.calls[0];
    expect(queue).toBe('ashby.signal');
    expect(payload).toMatchObject({ externalApplicationId: 'app_1', webhookActionId: id });
    expect(options.scheduledAt?.getTime()).toBe(NOW + 20_000);
    expect(options.dedupKey).toBe(`ashby:signal:${CANDIDATE_STAGE_CHANGE_ACTION}:${id}`);
  });

  it('an id Ashby says is not a candidate: 404 candidate_not_found, nothing armed', async () => {
    const notFound = Object.assign(new Error('x'), { retriable: false, category: 'logical_failure' });
    const h = harness('admin', { reader: () => ({ candidateInfo: async () => { throw notFound; }, applicationInfo: async () => ({ results: {} }) }) as never });
    const res = await request(h.a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('candidate_not_found');
    expect(h.rpc.mock.calls.some((c) => c[0] === 'arm_phone_routing_test')).toBe(false);
    // An answer for another id is not a confirmation either.
    const other = harness('admin', { reader: () => ({ candidateInfo: async () => ({ results: { id: '99999999-9999-4999-8999-999999999999' } }), applicationInfo: async () => ({ results: {} }) }) as never });
    expect((await request(other.a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND })).body.error).toBe('candidate_not_found');
    expect(other.rpc.mock.calls.some((c) => c[0] === 'arm_phone_routing_test')).toBe(false);
  });

  it('Ashby unreachable: 502 ashby_unavailable, nothing armed', async () => {
    const outage = Object.assign(new Error('x'), { retriable: true, category: 'http_server_error' });
    const h = harness('admin', { reader: () => ({ candidateInfo: async () => { throw outage; }, applicationInfo: async () => ({ results: {} }) }) as never });
    const res = await request(h.a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND });
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('ashby_unavailable');
    expect(h.rpc.mock.calls.some((c) => c[0] === 'arm_phone_routing_test')).toBe(false);
    const none = harness('admin', { reader: () => null });
    expect((await request(none.a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND })).status).toBe(502);
  });

  it('not in New Lead yet: armed, nothing queued, says not_in_stage', async () => {
    const { a, record, enqueue } = harness('admin', {}, 'stage_somewhere');
    const res = await request(a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND });
    expect(res.body.check).toBe('not_in_stage');
    expect(record).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('warm: Hello Christy is the lane stage', async () => {
    const { a, enqueue } = harness('admin', {}, CHRISTY);
    const res = await request(a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'warm', ashby_link: CAND, minutes: 60 });
    expect(res.body.check).toBe('found_in_stage');
    expect(enqueue.mock.calls[0][1]).toMatchObject({ webhookActionId: stageDedupId('app_1', CHRISTY) });
  });

  it('warm: in Hello Christy since before the job went live and never imported -> entered_before_live, nothing queued', async () => {
    const history = vi.fn(async () => ({ results: [{ stageId: CHRISTY, enteredStageAt: '2026-11-20T00:00:00Z' }], moreDataAvailable: false }));
    const base = harness('admin', {}, CHRISTY).reader;
    const h = harness('admin', { reader: () => ({ ...base, applicationListHistory: history }) as never }, CHRISTY);
    const res = await request(h.a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'warm', ashby_link: CAND });
    expect(res.body.check).toBe('entered_before_live');
    expect(h.enqueue).not.toHaveBeenCalled();
    // Already imported: no history read, queued as usual.
    const imported = harness('admin', { reader: () => ({ ...base, applicationListHistory: history }) as never, linkExists: async () => true }, CHRISTY);
    history.mockClear();
    expect((await request(imported.a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'warm', ashby_link: CAND })).body.check).toBe('found_in_stage');
    expect(history).not.toHaveBeenCalled();
  });

  it('a link that is not a candidate link is 400 and nothing is read or armed', async () => {
    const { a, rpc, reader } = harness('admin');
    for (const link of ['https://example.com/x', 'https://app.ashbyhq.com/jobs/66666666-6666-4666-8666-666666666666']) {
      const res = await request(a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: link });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('ashby_link_invalid');
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(reader.candidateInfo).not.toHaveBeenCalled();
  });

  it('a database refusal (for example no cold bot) is 409', async () => {
    const { a } = harness('admin', { rpc: async () => ({ data: { status: 'no_agent' }, error: null }) });
    const res = await request(a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_agent');
  });

  it.each([5, 721, 1.5])('minutes %s is 400', async (minutes) => {
    expect((await request(harness('admin').a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND, minutes })).status).toBe(400);
  });

  it('Check again re-runs the lookup; a pass younger than the lane cache still waits it out', async () => {
    const old = harness('admin');
    const res = await request(old.a).post(`/mc/routing/tests/${PASS}/check`).send({});
    expect(res.body).toEqual({ ok: true, check: 'found_in_stage', candidate_name: 'Test Person' });
    expect(old.enqueue.mock.calls[0][2].scheduledAt?.getTime()).toBe(NOW);
    const young = harness('admin', { readPass: async () => ({ id: PASS, mappingId: MAPPING, lane: 'cold', externalCandidateId: CAND, armedAt: '2026-12-16T09:59:55Z', active: true }) });
    await request(young.a).post(`/mc/routing/tests/${PASS}/check`).send({});
    expect(young.enqueue.mock.calls[0][2].scheduledAt?.getTime()).toBe(Date.parse('2026-12-16T09:59:55Z') + 20_000);
    const ended = harness('admin', { readPass: async () => ({ id: PASS, mappingId: MAPPING, lane: 'cold', externalCandidateId: CAND, armedAt: null, active: false }) });
    expect((await request(ended.a).post(`/mc/routing/tests/${PASS}/check`).send({})).status).toBe(409);
  });

  it('End test calls the database with the actor', async () => {
    const { a, rpc } = harness('admin');
    expect((await request(a).post(`/mc/routing/tests/${PASS}/end`).send({})).status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('end_phone_routing_test', { p_pass_id: PASS, p_actor_id: ACTOR });
  });

  it('interviewer cannot arm', async () => {
    const res = await request(harness('interviewer').a).post('/mc/routing/tests').send({ mapping_id: MAPPING, lane: 'cold', ashby_link: CAND });
    expect(res.status).toBe(403);
  });
});
