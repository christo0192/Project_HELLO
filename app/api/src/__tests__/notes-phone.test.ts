/**
 * Phone screening notes (0171): a recruiter_notes row with no round and a phone session.
 *
 * What this pins: the API takes a phone note only on one of the candidate's phone screenings and never
 * on an R1 attempt; an R1 note never names a phone session as its attempt; a round's notes never include
 * a phone note; a phone screening's notes are that screening's alone; and the candidate's full list
 * (GET /api/notes?candidate_id=, the Profile tab's "every note on the candidate") does include it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { tableDb } = await import('./support/table-fake-db.js');
  return { supabase: tableDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { viewerReadOnly } from '../lib/rbac.js';
import { finalErrorHandler } from '../lib/validation.js';
import { isSharedViewerRoute } from '../lib/shared-viewer-routes.js';
import { notesRouter } from '../routes/notes.js';
import { tableDb, type Row } from './support/table-fake-db.js';

const OWNER = '40000000-0000-4000-8000-00000000000a';
const OTHER = '50000000-0000-4000-8000-00000000000b';
const CANDIDATE = '10000000-0000-4000-8000-00000000000c';
const OTHER_CANDIDATE = '10000000-0000-4000-8000-00000000000d';
const PHONE = '30000000-0000-4000-8000-0000000000a1';
const OTHER_PHONE = '30000000-0000-4000-8000-0000000000a2';
const R1_ATTEMPT = '30000000-0000-4000-8000-0000000000b1';
/** An R1 attempt whose session row does not name its round: the attempt row alone makes it R1. */
const BARE_ATTEMPT = '30000000-0000-4000-8000-0000000000b2';
const ROUND = '20000000-0000-4000-8000-0000000000c1';
const MISSING = '90000000-0000-4000-8000-0000000000ff';

const SEED: Record<string, Row[]> = {
  candidates: [{ id: CANDIDATE, owner_id: OWNER }, { id: OTHER_CANDIDATE, owner_id: OTHER }],
  call_sessions: [
    { id: PHONE, candidate_id: CANDIDATE, interview_round_id: null },
    { id: OTHER_PHONE, candidate_id: OTHER_CANDIDATE, interview_round_id: null },
    { id: R1_ATTEMPT, candidate_id: CANDIDATE, interview_round_id: ROUND },
    { id: BARE_ATTEMPT, candidate_id: CANDIDATE, interview_round_id: null },
  ],
  interview_rounds: [{ id: ROUND, candidate_id: CANDIDATE }],
  interview_round_attempts: [{ session_id: R1_ATTEMPT, round_id: ROUND }, { session_id: BARE_ATTEMPT, round_id: ROUND }],
  recruiter_notes: [
    { id: 'n-cand', candidate_id: CANDIDATE, author_id: OWNER, note: 'on the candidate', created_at: '2026-12-01T00:00:00Z', round_id: null, session_id: null, media_ms: null },
    { id: 'n-r1', candidate_id: CANDIDATE, author_id: OWNER, note: 'at an R1 moment', created_at: '2026-12-02T00:00:00Z', round_id: ROUND, session_id: R1_ATTEMPT, media_ms: 462000 },
    { id: 'n-phone', candidate_id: CANDIDATE, author_id: OWNER, note: 'on the phone screening', created_at: '2026-12-03T00:00:00Z', round_id: null, session_id: PHONE, media_ms: 90000 },
  ],
};

type Role = 'admin' | 'interviewer' | 'viewer';

function appFor(role: Role, id = OWNER) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = { id, appRole: role, active: true };
    next();
  });
  app.use(viewerReadOnly, express.json());
  app.use('/api/notes', notesRouter);
  app.use(finalErrorHandler);
  return app;
}

const ids = (body: { notes: Row[] }) => body.notes.map((note) => note.id);
const post = (body: Row, role: Role = 'admin', id = OWNER) => request(appFor(role, id)).post('/api/notes').send(body);

beforeEach(() => {
  tableDb.reset(SEED);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('writing a phone note', () => {
  it('takes a note on one of the candidate\'s phone screenings, at a time, with no round', async () => {
    const res = await post({ candidate_id: CANDIDATE, note: 'Clear on targets.', session_id: PHONE, media_ms: 66000 });
    expect(res.status).toBe(201);
    expect(tableDb.tables.recruiter_notes!.at(-1)).toMatchObject({ candidate_id: CANDIDATE, author_id: OWNER, round_id: null, session_id: PHONE, media_ms: 66000 });
  });

  it('refuses an R1 attempt as a phone note, whether or not its session names the round', async () => {
    for (const session of [R1_ATTEMPT, BARE_ATTEMPT]) {
      const res = await post({ candidate_id: CANDIDATE, note: 'x', session_id: session });
      expect(res.status, session).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_note_anchor' });
    }
  });

  it('refuses another candidate\'s session and one that does not exist, alike', async () => {
    expect((await post({ candidate_id: CANDIDATE, note: 'x', session_id: OTHER_PHONE })).body).toEqual({ error: 'invalid_note_anchor' });
    expect((await post({ candidate_id: CANDIDATE, note: 'x', session_id: MISSING })).body).toEqual({ error: 'invalid_note_anchor' });
  });

  it('refuses an R1 note whose attempt is a phone session', async () => {
    const res = await post({ candidate_id: CANDIDATE, note: 'x', round_id: ROUND, session_id: PHONE, media_ms: 0 });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_note_anchor' });
  });

  it('still refuses a time with no session', async () => {
    expect((await post({ candidate_id: CANDIDATE, note: 'x', media_ms: 5 })).status).toBe(400);
  });

  it('keeps the R1 note rule: a viewer writes nothing, an interviewer on any candidate (M056)', async () => {
    expect((await post({ candidate_id: CANDIDATE, note: 'x', session_id: PHONE }, 'viewer')).status).toBe(403);
    expect((await post({ candidate_id: CANDIDATE, note: 'x', session_id: PHONE }, 'interviewer', OTHER)).status).toBe(201);
    expect(tableDb.tables.recruiter_notes!.at(-1)).toMatchObject({ author_id: OTHER, session_id: PHONE });
    expect((await post({ candidate_id: CANDIDATE, note: 'x', session_id: PHONE }, 'interviewer', OWNER)).status).toBe(201);
    expect(tableDb.tables.recruiter_notes).toHaveLength(SEED.recruiter_notes!.length + 2);
  });

  it('answers 500, never a guess, when the session check cannot be read', async () => {
    tableDb.fail.add('call_sessions:select');
    expect((await post({ candidate_id: CANDIDATE, note: 'x', session_id: PHONE })).status).toBe(500);
    expect(tableDb.tables.recruiter_notes).toHaveLength(SEED.recruiter_notes!.length);
  });
});

describe('reading notes', () => {
  it('never lists a phone note among a round\'s notes', async () => {
    const res = await request(appFor('admin')).get(`/api/notes/rounds/${ROUND}`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['n-r1']);
  });

  it('lists a phone screening\'s notes and nothing else', async () => {
    const res = await request(appFor('viewer')).get(`/api/notes/sessions/${PHONE}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(ids(res.body)).toEqual(['n-phone']);
  });

  it('lists every note on the candidate, the phone note included, on the candidate\'s full list', async () => {
    const res = await request(appFor('admin')).get(`/api/notes?candidate_id=${CANDIDATE}`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['n-cand', 'n-r1', 'n-phone']);
  });

  it('reads an R1 attempt as no phone screening, and a missing one alike', async () => {
    expect((await request(appFor('admin')).get(`/api/notes/sessions/${R1_ATTEMPT}`)).status).toBe(404);
    expect((await request(appFor('admin')).get(`/api/notes/sessions/${MISSING}`)).status).toBe(404);
  });

  it('follows the round read\'s rule: any interviewer reads, whoever owns the candidate; missing is 404 (M056)', async () => {
    expect((await request(appFor('interviewer', OWNER)).get(`/api/notes/sessions/${PHONE}`)).status).toBe(200);
    const other = await request(appFor('interviewer', OTHER)).get(`/api/notes/sessions/${PHONE}`);
    expect(other.status).toBe(200);
    expect(ids(other.body)).toEqual(['n-phone']);
    expect((await request(appFor('interviewer', OWNER)).get(`/api/notes/sessions/${MISSING}`)).status).toBe(404);
  });

  it('is a read a shared viewer may make, as a round\'s notes are', () => {
    expect(isSharedViewerRoute('GET', `/api/notes/sessions/${PHONE}`)).toBe(true);
    expect(isSharedViewerRoute('POST', '/api/notes')).toBe(false);
  });

  it('answers 400 for an id that is not a uuid', async () => {
    expect((await request(appFor('admin')).get('/api/notes/sessions/nope')).status).toBe(400);
  });
});
