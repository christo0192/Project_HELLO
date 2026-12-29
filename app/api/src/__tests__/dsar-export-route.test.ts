/** Who receives what from a data export, which requests it refuses, and what the audit entry says about the file. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answeringDb } from './support/answering-db.js';

const { db, exportDSAR, getDSAR, recordAudit, releaseLegalHold } = vi.hoisted(() => ({
  db: { current: null as unknown as ReturnType<typeof import('./support/answering-db.js').answeringDb> },
  exportDSAR: vi.fn(), getDSAR: vi.fn(), recordAudit: vi.fn(), releaseLegalHold: vi.fn(),
}));
vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => db.current.client.from(t) } }));
vi.mock('../lib/audit.js', () => ({ recordAudit }));
vi.mock('../lib/dsar.js', async (original) => ({ ...(await original<object>()), exportDSAR, getDSAR }));
vi.mock('../lib/retention.js', async (original) => ({ ...(await original<object>()), releaseLegalHold }));
const { dsarRouter } = await import('../routes/dsar.js');

const REQUEST = '00000000-0000-4000-8000-000000000001';
const CANDIDATE = '00000000-0000-4000-8000-000000000002';
const STAFF = '00000000-0000-4000-8000-000000000003';
const FILE = {
  candidate: { id: CANDIDATE, name: 'Made Up', phone_e164: '+910000000000' },
  transcripts: [{ session_id: REQUEST, speaker: 'candidate', text: 'hello' }],
  resumes: [{ id: 'r', file_name: 'cv.pdf', text_extracted: 'the whole resume' }],
  recordingDataIncluded: false,
};
const as = (appRole: string) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: STAFF, email: 'made-up@example.com', aal: 'aal2', active: true, appRole, orgId: null } as never;
    next();
  });
  return request(app.use('/api/dsar', dsarRouter));
};
const stands = (requestStatus: string) => getDSAR.mockResolvedValue({ id: REQUEST, candidateId: CANDIDATE, requestType: 'export', requestStatus });

beforeEach(() => {
  db.current = answeringDb();
  db.current.on('read candidates', { owner_id: STAFF, consent_source: 'job_application' });
  exportDSAR.mockReset().mockResolvedValue(FILE);
  recordAudit.mockReset().mockResolvedValue(undefined);
  releaseLegalHold.mockReset();
  stands('pending');
});

describe('the file', () => {
  it('is complete for an admin', async () => {
    const res = await as('admin').post(`/api/dsar/${REQUEST}/export`).expect(200);
    expect(res.body.data).toEqual(FILE);
  });

  it.each([
    ['a new export', 'pending', () => as('interviewer').post(`/api/dsar/${REQUEST}/export`), 'data'],
    ['an export opened again', 'fulfilled', () => as('interviewer').get(`/api/dsar/${REQUEST}?include_export=true`), 'export'],
  ])('holds neither the number nor the resume text for the interviewer of the candidate: %s', async (_what, status, send, key) => {
    stands(status);
    const res = await send().expect(200);
    expect(res.body[key]).toEqual({
      ...FILE, candidate: { ...FILE.candidate, phone_e164: null }, resumes: [{ id: 'r', file_name: 'cv.pdf', text_extracted: null }],
    });
  });

  it.each(['rejected', 'cancelled'])('is not made for a %s request', async (status) => {
    stands(status);
    await as('admin').post(`/api/dsar/${REQUEST}/export`).expect(400);
    expect(exportDSAR).not.toHaveBeenCalled();
  });

  it('is described in the audit entries as it is: the words are in it, the recording files are not', async () => {
    await as('admin').post(`/api/dsar/${REQUEST}/export`).expect(200);
    const entries = recordAudit.mock.calls.map((c) => c[3].metadata);
    expect(entries).toEqual([
      expect.objectContaining({ note: 'Recording files excluded: insufficient consent' }),
      expect.objectContaining({ recording_data_included: false, call_words_included: true }),
    ]);
  });
});

it('a hold id of the wrong shape is a wrong request, not a failure', async () => {
  await as('admin').post('/api/dsar/legal-holds/nonsense/release').send({ release_reason: 'x' }).expect(400);
  expect(releaseLegalHold).not.toHaveBeenCalled();
});
