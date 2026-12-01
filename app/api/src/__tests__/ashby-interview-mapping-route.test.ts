/**
 * 0152: the AI Interview side of Ashby Live Jobs. POST /mappings/interview creates a mapping of
 * kind r1_interview (no role, no stages) live at once, only for a job Ashby lists as Open; GET
 * /mappings carries `kind`; pause, resume and delete reach the same audited RPCs as a screening
 * mapping. The screening POST /mappings is untouched (ashby-mission-control-route.test.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createAshbyMissionControlRouter } from '../routes/ashby-mission-control.js';
import type { MissionControlStore } from '../integrations/ashby/workflow-stores.js';

const UUID = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';

const DIRECTORY = [
  { id: 'job_open', title: 'Sales Associate', status: 'Open', openedAt: '2026-09-01T10:00:00Z', confidential: false },
  { id: 'job_closed', title: 'Analyst', status: 'Closed', openedAt: null, confidential: false },
  { id: 'job_draft', title: 'Draft role', status: 'Draft', openedAt: null, confidential: false },
  { id: 'job_archived', title: 'Old role', status: 'Archived', openedAt: null, confidential: false },
  { id: 'job_secret', title: 'Confidential role', status: 'Open', confidential: true },
];

function store(over: Partial<MissionControlStore> = {}) {
  const calls = {
    create: vi.fn(async () => ({ status: 'ok', id: UUID })),
    setStatus: vi.fn(async () => ({ status: 'ok', mappingStatus: 'paused' })),
    archive: vi.fn(async () => ({ status: 'ok', alreadyArchived: false })),
    upsert: vi.fn(async () => ({ status: 'ok', id: UUID })),
  };
  const s = {
    roleInterviewKind: async () => ({ interviewKind: null }),
    listMappings: async () => [
      { id: UUID, externalJobId: 'job_open', status: 'enabled', statusReason: null, deliveryMode: 'manual', hasAiStage: false,
        hasTaStage: false, label: 'Sales Associate', roleId: null, kind: 'r1_interview', updatedAt: '2026-12-01T00:00:00Z' },
    ],
    listMappedJobIds: async () => ['job_open'],
    listWorkflows: async () => [],
    setMappingStatus: calls.setStatus,
    archiveMapping: calls.archive,
    upsertMapping: calls.upsert,
    createInterviewMapping: calls.create,
    ...over,
  } as unknown as MissionControlStore;
  return { s, calls };
}

function app(role: string | null, s: MissionControlStore, jobs: unknown = DIRECTORY) {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    if (role) (req as unknown as { authUser: unknown }).authUser = { id: ACTOR, appRole: role };
    next();
  });
  const jobListReader = { jobList: vi.fn(async () => ({ results: jobs, moreDataAvailable: false })) };
  a.use('/mc', createAshbyMissionControlRouter({ store: s, jobListReader: jobListReader as never }));
  return { a, jobListReader };
}

describe('POST /mappings/interview', () => {
  it('creates a live AI Interview mapping for an Open job: no role, owner = the admin, the label passed through', async () => {
    const { s, calls } = store();
    const res = await request(app('admin', s).a).post('/mc/mappings/interview').send({ external_job_id: 'job_open', label: 'Sales Associate' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true, id: UUID, status: 'enabled', kind: 'r1_interview' });
    expect(calls.create).toHaveBeenCalledWith({ externalJobId: 'job_open', label: 'Sales Associate', ownerId: ACTOR, actorId: ACTOR });
    // Never the screening writer.
    expect(calls.upsert).not.toHaveBeenCalled();
  });

  it('a blank label is stored as none', async () => {
    const { s, calls } = store();
    await request(app('admin', s).a).post('/mc/mappings/interview').send({ external_job_id: 'job_open', label: '  ' });
    expect(calls.create).toHaveBeenCalledWith(expect.objectContaining({ label: null }));
  });

  it.each([
    ['job_closed', 'job_not_open'],
    ['job_draft', 'job_not_open'],
    ['job_archived', 'job_not_open'],
    ['job_secret', 'job_unknown'],
    ['job_nowhere', 'job_unknown'],
  ])('%s is refused (%s) and nothing is written', async (job, error) => {
    const { s, calls } = store();
    const res = await request(app('admin', s).a).post('/mc/mappings/interview').send({ external_job_id: job });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error });
    expect(calls.create).not.toHaveBeenCalled();
  });

  it('a job already live in either list: 409 already_mapped', async () => {
    const { s } = store({ createInterviewMapping: async () => ({ status: 'already_mapped' }) } as Partial<MissionControlStore>);
    const res = await request(app('admin', s).a).post('/mc/mappings/interview').send({ external_job_id: 'job_open' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'already_mapped' });
  });

  it.each([
    [{}, 'invalid_external_job_id'],
    [{ external_job_id: 'bad id with spaces' }, 'invalid_external_job_id'],
    [{ external_job_id: 'job_open', label: 'x'.repeat(121) }, 'invalid_label'],
    [{ external_job_id: 'job_open', label: 5 }, 'invalid_label'],
  ])('validates the body %#', async (body, error) => {
    const { s, calls } = store();
    const res = await request(app('admin', s).a).post('/mc/mappings/interview').send(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error });
    expect(calls.create).not.toHaveBeenCalled();
  });

  it.each(['interviewer', 'viewer', 'candidate', null])('a %s caller is refused before anything is read', async (role) => {
    const { s, calls } = store();
    const { a, jobListReader } = app(role, s);
    const res = await request(a).post('/mc/mappings/interview').send({ external_job_id: 'job_open' });
    expect([401, 403]).toContain(res.status);
    expect(calls.create).not.toHaveBeenCalled();
    expect(jobListReader.jobList).not.toHaveBeenCalled();
  });

  it('Ashby unreadable: 502 probe_unavailable, nothing written', async () => {
    const { s, calls } = store();
    const a = express();
    a.use(express.json());
    a.use((req: Request, _res: Response, next: NextFunction) => { (req as unknown as { authUser: unknown }).authUser = { id: ACTOR, appRole: 'admin' }; next(); });
    a.use('/mc', createAshbyMissionControlRouter({ store: s, jobListReader: { jobList: async () => { throw new Error('down'); } } as never }));
    const res = await request(a).post('/mc/mappings/interview').send({ external_job_id: 'job_open' });
    expect(res.status).toBe(502);
    expect(calls.create).not.toHaveBeenCalled();
  });
});

describe('GET /mappings and the actions on an AI Interview mapping', () => {
  it('lists the kind', async () => {
    const { s } = store();
    const res = await request(app('interviewer', s).a).get('/mc/mappings');
    expect(res.status).toBe(200);
    expect(res.body.mappings[0]).toMatchObject({ kind: 'r1_interview', roleId: null, hasAiStage: false });
  });

  it('pause, resume and delete reach the same audited RPCs (the database decides; no stage is demanded)', async () => {
    const { s, calls } = store();
    const { a } = app('admin', s);
    expect((await request(a).post(`/mc/mappings/${UUID}/pause`).send({})).status).toBe(200);
    calls.setStatus.mockResolvedValueOnce({ status: 'ok', mappingStatus: 'enabled' });
    const resumed = await request(a).post(`/mc/mappings/${UUID}/resume`).send({});
    expect(resumed.status).toBe(200);
    expect(resumed.body).toEqual({ ok: true, status: 'enabled' });
    expect(calls.setStatus.mock.calls.map((c) => (c as unknown[])[1])).toEqual(['paused', 'enabled']);
    expect((await request(a).post(`/mc/mappings/${UUID}/archive`).send({})).status).toBe(200);
    expect(calls.archive).toHaveBeenCalledTimes(1);
  });
});
