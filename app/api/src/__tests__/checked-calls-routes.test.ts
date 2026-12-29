/**
 * The routes when the database answers with an error. A failed read must reach the person as "try again", never as
 * "there is none", "you did not agree" or "this link has expired"; a failed side write is logged and the answer stays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { FAIL, answeringDb } from './support/answering-db.js';

const { db, parseResume, structure, runModel } = vi.hoisted(() => ({
  db: { current: null as unknown as ReturnType<typeof import('./support/answering-db.js').answeringDb> },
  parseResume: vi.fn(), structure: vi.fn(), runModel: vi.fn(),
}));
vi.mock('../lib/supabase.js', () => ({
  RESUME_BUCKET: 'resumes_v2',
  supabase: {
    from: (t: string) => db.current.client.from(t),
    rpc: (n: string, a: unknown) => db.current.client.rpc(n, a),
    storage: { from: (b: string) => db.current.client.storage.from(b) },
  },
}));
vi.mock('../lib/env.js', async (original) => {
  const actual = await original<typeof import('../lib/env.js')>();
  return { ...actual, env: { ...actual.env, livekitUrl: 'wss://made-up.invalid', livekitApiKey: 'k', livekitApiSecret: 's'.repeat(32), recordingsBucket: 'recordings_v2' } };
});
vi.mock('../lib/room-provisioning.js', async (original) => ({
  ...(await original<object>()), provisionRoomForCreatedSession: vi.fn().mockResolvedValue({ ok: true, roomName: 'room', adopted: false }),
}));
vi.mock('../lib/audit.js', async (original) => ({ ...(await original<object>()), recordAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../lib/resume-parser.js', async (original) => ({ ...(await original<object>()), parseResume }));
vi.mock('../lib/resume-structurer.js', async (original) => ({ ...(await original<object>()), structureResumeWithModel: structure }));
vi.mock('../lib/claude.js', async (original) => ({ ...(await original<object>()), runClaudeJSON: runModel }));

const { finalErrorHandler } = await import('../lib/validation.js');
const { appealsRouter } = await import('../routes/appeals.js');
const { ashbyReviewRouter } = await import('../routes/ashby-review.js');
const { candidateConsentRouter } = await import('../routes/candidate-consent.js');
const { candidatesRouter } = await import('../routes/candidates.js');
const { consentRouter } = await import('../routes/consent.js');
const { exportRouter } = await import('../routes/export.js');
const { invitesRouter } = await import('../routes/invites.js');
const { livekitRouter } = await import('../routes/livekit.js');
const { notesRouter } = await import('../routes/notes.js');
const { r1Router } = await import('../routes/r1.js');
const { createResumesRouter } = await import('../routes/resumes.js');
const { rolesRouter } = await import('../routes/roles.js');
const { screeningRouter } = await import('../routes/screening.js');

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ADMIN, CANDIDATE, SESSION, APPEAL, LINK, ROUND, APPOINTMENT] = [1, 2, 3, 4, 5, 6, 7].map(id) as [string, string, string, string, string, string, string];
const TOKEN = 'a'.repeat(64);
const SOON = new Date(Date.now() + 3_600_000).toISOString();
const INVITE = { id: id(8), candidate_id: CANDIDATE, session_id: SESSION, expires_at: SOON, consumed_at: null, revoked_at: null };
const GRANT = { ...INVITE, room_name: 'room' };
const TEMPLATE = { version: '1', locale: 'en-IN', required_consents: ['recording'] };
const AGREED = { status: 'granted', consents: ['recording'], version: '1', expires_at: null };

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.authUser = { id: ADMIN, email: 'made-up@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: null } as never;
    next();
  });
  a.use('/api/appeals', appealsRouter);
  a.use('/api/review', ashbyReviewRouter);
  a.use('/api/candidate-consent', candidateConsentRouter);
  a.use('/api/candidates', candidatesRouter);
  a.use('/api/export', exportRouter);
  a.use('/api/livekit', invitesRouter);
  a.use('/api/livekit', livekitRouter);
  a.use('/api/notes', notesRouter);
  a.use('/api/resumes', createResumesRouter({ nodeEnv: 'test' }));
  a.use('/api/roles', rolesRouter);
  a.use('/api/screening', screeningRouter);
  a.use('/api', r1Router);
  a.use('/api', consentRouter);
  a.use(finalErrorHandler);
  return a;
}
const send = (method: 'get' | 'post' | 'put' | 'patch', url: string, body?: object) => {
  const r = request(app())[method](url);
  return body ? r.send(body) : r;
};

let lines: string[] = [];
const logged = (name: string) => lines.filter((l) => l.includes('"db_error"') && l.includes(name));

beforeEach(() => {
  db.current = answeringDb();
  lines = [];
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((l: unknown) => { lines.push(String(l)); });
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
  parseResume.mockReset().mockResolvedValue({ text: 'A readable plain text resume with more than twenty characters.' });
  structure.mockReset().mockResolvedValue({ name: 'Made Up', email: 'made-up@example.com', phone: null, skills: ['Sales'], experience_years: 2 });
  runModel.mockReset().mockResolvedValue({ message: 'Thank you.', done: true });
  const on = db.current.on;
  on('read candidates', { id: CANDIDATE, owner_id: ADMIN, role_id: null, resume_id: null, status: 'screened', decision_use_blocked_at: null });
  on('read ashby_application_links', { candidate_id: CANDIDATE });
  on('read candidate_invites', INVITE);
  on('read candidate_access_grants', GRANT);
  on('read appeal_grants', INVITE);
  on('read appeal_requests', { candidate_id: CANDIDATE });
  on('read consent_templates', TEMPLATE);
  on('read consent_records', AGREED);
  on('read system_config', { value: { enabled: false }, updated_at: SOON });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('a read that decides the answer: failed is an error to retry, not an answer', () => {
  const session = { id: SESSION, candidate_id: CANDIDATE, status: 'waiting', external_call_id: 'room', interview_round_id: null, recording_deleted_at: null, recording_quarantined: false, recording_revoked_at: null, recording_object_key: 'k' };
  it.each<[string, string, string, () => request.Test]>([
    // the staff pages
    ['a call page without its scorecard', 'read assessments', 'session_assessment_read_failed', () => send('get', `/api/screening/${SESSION}`)],
    ['the review page: calls', 'read call_sessions', 'review_sessions_read_failed', () => send('get', `/api/review/${LINK}`)],
    ['the review page: scorecards', 'read assessments', 'review_assessments_read_failed', () => send('get', `/api/review/${LINK}`)],
    ['the candidate page: calls', 'read call_sessions', 'candidate_sessions_read_failed', () => send('get', `/api/candidates/${CANDIDATE}`)],
    ['the candidate page: scorecards', 'read assessments', 'candidate_assessments_read_failed', () => send('get', `/api/candidates/${CANDIDATE}`)],
    ['notes of a candidate', 'read candidates', 'note_candidate_read_failed', () => send('get', `/api/notes?candidate_id=${CANDIDATE}`)],
    ['a status change', 'read candidates', 'status_candidate_read_failed', () => send('post', `/api/notes/${CANDIDATE}/status`, { status: 'advanced' })],
    ['the CSV export', 'read candidates', 'export_candidate_read_failed', () => send('get', `/api/export/${CANDIDATE}/csv`)],
    ['the report record', 'read candidates', 'export_candidate_read_failed', () => send('post', `/api/export/${CANDIDATE}/report-audit`, { format: 'html', planned_recordings: 0, transcript: true })],
    // appeals
    ['an appeal link: the candidate', 'read candidates', 'appeal_candidate_read_failed', () => send('post', '/api/appeals/grants', { candidate_id: CANDIDATE, session_id: SESSION, expires_in_hours: 1 })],
    ['an appeal link: the call', 'read call_sessions', 'appeal_session_read_failed', () => send('post', '/api/appeals/grants', { candidate_id: CANDIDATE, session_id: SESSION, expires_in_hours: 1 })],
    ['a candidate appeals', 'read assessments', 'appeal_assessment_read_failed', () => send('post', '/api/appeals', { appeal_grant_token: TOKEN, category: 'scoring', description: 'x' })],
    ['an appeal is reviewed', 'read appeal_requests', 'appeal_read_failed', () => send('post', `/api/appeals/${APPEAL}/review`, { to_status: 'under_review' })],
    // the candidate's own way in
    ['consent status: the template', 'read consent_templates', 'consent_status_template_read_failed', () => send('post', '/api/candidate-consent/status', { invite_token: TOKEN })],
    ['consent status: the record', 'read consent_records', 'consent_status_record_read_failed', () => send('post', '/api/candidate-consent/status', { invite_token: TOKEN })],
    ['the consent text', 'read consent_templates', 'consent_template_read_failed', () => send('get', '/api/candidate-consent/template')],
    ['the microphone check: the consent', 'read consent_records', 'preflight_consent_read_failed', () => send('post', '/api/livekit/preflight', { invite_token: TOKEN })],
    ['the microphone check: the template', 'read consent_templates', 'preflight_consent_template_read_failed', () => send('post', '/api/livekit/preflight', { invite_token: TOKEN })],
    ['the join: the consent', 'read consent_records', 'join_consent_read_failed', () => send('post', '/api/livekit/exchange', { token: TOKEN })],
    ['the join: the template', 'read consent_templates', 'join_consent_template_read_failed', () => send('post', '/api/livekit/exchange', { token: TOKEN })],
    ['the join: the session', 'read call_sessions', 'join_session_read_failed', () => send('post', '/api/livekit/exchange', { token: TOKEN })],
    ['a recording link: the gate', 'read call_sessions', 'grant_recording_gate_read_failed', () => send('post', '/api/livekit/grant/recording', { grant_token: TOKEN, session_id: SESSION })],
  ])('%s', async (_what, failing, name, act) => {
    db.current.on('read call_sessions', (call: { single: boolean }) => (call.single ? session : [session]));
    db.current.on(failing, FAIL);

    const res = await act();

    expect(res.status).toBe(500);
    expect(logged(name)).toHaveLength(1);
    // Nothing was written on the strength of an answer that never came.
    const reads = ['candidate_lead_lanes', 'candidate_session_word_counts']; // functions that only read
    expect(db.current.calls.filter((c) => c.op !== 'read' && !reads.includes(c.target))).toEqual([]);
  });

  it('a recording link: the file name is read after the gate', async () => {
    db.current.on('read call_sessions', session, FAIL);
    const res = await send('post', '/api/livekit/grant/recording', { grant_token: TOKEN, session_id: SESSION });
    expect(res.status).toBe(500);
    expect(logged('grant_recording_read_failed')).toHaveLength(1);
  });

  it('a typed screening does not go on with the general questions when the role cannot be read', async () => {
    db.current.on('read candidates', { id: CANDIDATE, name: 'Made Up', role_id: id(9), skills: [], parsed: {} });
    db.current.on('read roles', FAIL);
    const res = await send('post', '/api/screening/start', { candidate_id: CANDIDATE });
    expect(res.status).toBe(500);
    expect(logged('screening_role_read_failed')).toHaveLength(1);
    expect(db.current.of('insert', 'call_sessions')).toHaveLength(0);
  });

  it('the R1 round and the R1 role answer "service unavailable", as the other reads of that page do', async () => {
    db.current.on('read interview_rounds', FAIL);
    const cancel = await send('post', `/api/interview-rounds/${ROUND}/cancel`, {});
    expect([cancel.status, cancel.body.error]).toEqual([503, 'service_unavailable']);

    db.current.on('read roles', FAIL);
    const sent = await send('post', `/api/candidates/${CANDIDATE}/interview-rounds`, { india_location_attested: true });
    expect([sent.status, sent.body.error]).toEqual([503, 'service_unavailable']);
    expect(db.current.calls.some((c) => c.op === 'rpc')).toBe(false);
  });
});

describe('the join when the invite cannot be marked as used', () => {
  beforeEach(() => {
    db.current.on('read call_sessions', { id: SESSION, status: 'waiting', external_call_id: 'room', interview_round_id: null });
  });
  const join = () => send('post', '/api/livekit/exchange', { token: TOKEN });

  it('the write failed and the invite is still unused: an error to retry, no pass is handed out', async () => {
    db.current.on('update candidate_invites', FAIL);
    db.current.on('read candidate_invites', INVITE, { consumed_at: null, revoked_at: null });
    const res = await join();
    expect(res.status).toBe(500);
    expect(logged('invite_consume_failed')).toHaveLength(1);
    expect(db.current.of('insert', 'candidate_access_grants')).toHaveLength(0);
  });

  it('nor when the invite cannot be read again', async () => {
    db.current.on('update candidate_invites', []);
    db.current.on('read candidate_invites', INVITE, FAIL);
    const res = await join();
    expect(res.status).toBe(500);
    expect(logged('invite_state_read_failed')).toHaveLength(1);
    expect(db.current.of('insert', 'candidate_access_grants')).toHaveLength(0);
  });

  it('an invite somebody really used long ago is still "expired"', async () => {
    db.current.on('update candidate_invites', []);
    db.current.on('read candidate_invites', INVITE, { consumed_at: '2020-01-01T00:00:00.000Z', revoked_at: null });
    expect((await join()).status).toBe(404);
  });
});

describe('a side write that fails is logged, and the answer stays what it was', () => {
  it('a status change: the lost audit row', async () => {
    db.current.on('update candidates', [{ id: CANDIDATE }]);
    db.current.on('insert audit_events', FAIL);
    const res = await send('post', `/api/notes/${CANDIDATE}/status`, { status: 'advanced' });
    expect(res.status).toBe(200);
    expect(logged('status_change_audit')).toHaveLength(1);
  });

  it('the CSV export: the lost audit row', async () => {
    db.current.on('insert audit_events', FAIL);
    const res = await send('get', `/api/export/${CANDIDATE}/csv`);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(logged('export_audit')).toHaveLength(1));
  });

  it('a given consent: the lost audit row; and a text that cannot be read is told from one that is missing', async () => {
    const body = { invite_token: TOKEN, template_version: '1', locale: 'en-IN', consents: ['recording'], status: 'granted' };
    db.current.on('insert consent_records', { id: id(10), status: 'granted', consents: ['recording'], version: '1', created_at: SOON });
    db.current.on('insert audit_events', FAIL);
    expect((await send('post', '/api/candidate-consent/submit', body)).status).toBe(201);
    expect(logged('consent_audit')).toHaveLength(1);

    db.current.on('read consent_templates', FAIL);
    expect((await send('post', '/api/candidate-consent/submit', body)).status).toBe(503);
    expect(logged('consent_template_read_failed')).toHaveLength(1);
  });

  it('a declined consent entered by staff: the word on the list', async () => {
    db.current.on('insert consent_records', { id: id(10), candidate_id: CANDIDATE, status: 'declined', consents: [], version: '1.0.0', created_at: SOON });
    db.current.on('update candidates', FAIL);
    const res = await send('post', '/api/consent/submit', { candidate_id: CANDIDATE, version: '1.0.0', consents: ['recording'], status: 'declined' });
    expect(res.status).toBe(201);
    expect(logged('consent_declined_mark')).toHaveLength(1);
  });

  it('a call moved while it was cancelled: the undo that did not work', async () => {
    db.current.on('read phone_appointments', { id: APPOINTMENT, engagement_id: id(11), status: 'scheduled', version: 1 });
    db.current.on('read phone_engagements', { candidate_id: CANDIDATE });
    db.current.on('rpc schedule_phone_appointment', { status: 'ok', superseded_appointment_id: null, appointment_id: id(12), version: 1 });
    db.current.on('rpc cancel_phone_appointment', FAIL);
    const res = await send('patch', `/api/candidates/${CANDIDATE}/phone-appointments/${APPOINTMENT}`, { starts_at: '2030-01-01T05:00:00.000Z', ends_at: '2030-01-01T05:30:00.000Z', version: 1 });
    expect([res.status, res.body.error]).toEqual([409, 'version_conflict']);
    expect(logged('phone_appointment_undo_failed')).toHaveLength(1);
  });

  it('an edited agent: the old question sets that stayed', async () => {
    const template = [{ id: 'q1', question: 'Tell me about yourself?', weight: 1, category: 'introduction' }];
    db.current.on('read roles', { id: id(9), title: 'x', bot_type: null, is_active: true, interview_kind: null });
    db.current.on('update roles', { id: id(9), title: 'x', screening_template: template });
    db.current.on('delete candidate_screening_questions', FAIL);
    const res = await send('put', `/api/roles/${id(9)}`, { screening_template: template });
    expect(res.status).toBe(200);
    expect(logged('stale_question_sets_delete')).toHaveLength(1);
  });

  it('a transcript without its place on the recording is still the transcript', async () => {
    db.current.on('read call_sessions', { id: SESSION }, FAIL);
    db.current.on('read transcript_turns', [{ speaker: 'candidate', text: 'hello', turn_started_at_ms: null, is_gate: false }]);
    const res = await send('get', `/api/screening/${SESSION}`);
    expect(res.status).toBe(200);
    expect(res.body.transcript).toHaveLength(1);
    expect(logged('transcript_anchor_read_failed')).toHaveLength(1);
  });

  it('a typed screening goes on when the word on the list cannot be changed', async () => {
    db.current.on('read candidates', { id: CANDIDATE, name: 'Made Up', role_id: null, skills: [], parsed: {} });
    db.current.on('insert call_sessions', { id: SESSION });
    db.current.on('update call_sessions', [{ id: SESSION }]);
    db.current.on('update candidates', FAIL);
    const res = await send('post', '/api/screening/start', { candidate_id: CANDIDATE });
    expect(res.status).toBe(201);
    expect(logged('screening_status_mark')).toHaveLength(1);
  });

  it('nor does a started browser interview', async () => {
    db.current.on('insert call_sessions', { id: SESSION });
    db.current.on('update call_sessions', [{ id: SESSION }]);
    db.current.on('update candidates', FAIL);
    const res = await send('post', '/api/livekit/start', { candidate_id: CANDIDATE });
    expect(res.status).toBe(201);
    expect(logged('join_status_mark')).toHaveLength(1);
  });
});

it('a typed screening closed by somebody else in an unknown way promises no score', async () => {
  db.current.on('read candidates', { id: CANDIDATE, name: 'Made Up', role_id: null, skills: [], parsed: {} });
  db.current.on('read call_sessions', (call: { filters: unknown }) => (
    // The last read of the row asks for its end state; every one before it finds the call running.
    db.current.of('update', 'call_sessions').length > 0 ? FAIL : { data: { id: SESSION, candidate_id: CANDIDATE, status: 'in_progress', call }, error: null }));
  db.current.on('update call_sessions', []);
  const res = await send('post', `/api/screening/${SESSION}/turn`, { text: 'That was all.' });
  expect(res.status).toBe(200);
  expect([res.body.done, res.body.scoringStatus]).toEqual([true, 'error']);
});

describe('an uploaded resume that is refused', () => {
  const upload = () => request(app()).post('/api/resumes').attach('file', Buffer.from('A readable plain text resume with more than twenty characters.'), 'resume.txt');

  it('says so in the log when its file or its failure row could not be dealt with', async () => {
    parseResume.mockRejectedValue(Object.assign(new Error('unreadable'), { name: 'ParserError', code: 'PARSER_ERROR' }));
    db.current.on('remove resumes_v2', FAIL);
    db.current.on('insert resume_intake_failures', FAIL);
    expect((await upload()).status).toBe(422);
    expect(logged('resume_file_cleanup')).toHaveLength(1);
    expect(logged('resume_intake_failure_row')).toHaveLength(1);
  });

  it('and when the resume row stayed behind', async () => {
    db.current.on('insert resumes', { id: id(13) });
    db.current.on('insert candidates', FAIL);
    db.current.on('delete resumes', FAIL);
    expect((await upload()).status).toBe(502);
    expect(logged('resume_row_cleanup')).toHaveLength(1);
  });

  it('an accepted one without its consent record is still accepted', async () => {
    db.current.on('insert resumes', { id: id(13) });
    db.current.on('insert candidates', { id: CANDIDATE });
    db.current.on('insert consent_records', FAIL);
    expect((await upload()).status).toBe(201);
    await vi.waitFor(() => expect(logged('consent_record_insert')).toHaveLength(1));
  });
});
