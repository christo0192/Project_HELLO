/**
 * Calibration (0206) and the TA feedback status route (0205): routes/calibration.ts, lib/calibration.ts
 * and the /api/me flag.
 *
 * Zero network: the 0206 functions are behind an injected store (their SQL is proven on real Postgres by
 * app/supabase/tests/calibration_reads_assert.sql).
 *
 * Pins: CALIBRATION_PAGE off answers 404 calibration_disabled on the four calibration routes (the status
 * route is not behind it); roles (admin; interviewer, viewer, no user and a shared view-only principal
 * 403; admin only for the status route); an interviewer reads every candidate, as an admin does (M056);
 * every query parameter validated before the store is asked (400 invalid_filter); the source rule
 * (CHALLENGE M10: list mode shadow or server, the TA decision on, no stale rows) answers 503
 * calibration_source_unavailable; Cache-Control no-store; audit rows with counts only, never text; the
 * shapes match the OpenAPI schemas; none of these paths is on the shared-viewer list; /api/me sends
 * `calibration` only for staff interviewers and admins while the page is on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createCalibrationRouters } from '../routes/calibration.js';
import { meRouter } from '../routes/me.js';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import {
  calibrationPageEnabled,
  calibrationSource,
  shapeCalibrationDetail,
  shapeCalibrationRow,
  type CalibrationDetail,
  type CalibrationRow,
  type CalibrationStore,
} from '../lib/calibration.js';
import { SHARED_VIEWER_ROUTES, isSharedViewerRoute } from '../lib/shared-viewer-routes.js';
import { parseHealth } from '../integrations/ashby/ta-feedback-worker.js';
import { loadAshbyTaFeedbackConfig } from '../integrations/ashby/config.js';
import { parseYamlDocument, validateNamed } from './support/openapi-schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC = parseYamlDocument(readFileSync(resolve(HERE, '../../openapi/openapi.yaml'), 'utf8'));

const ADMIN = '44444444-4444-4444-8444-444444444444';
const INTERVIEWER = '55555555-5555-4555-8555-555555555555';
const CAND = '66666666-6666-4666-8666-666666666666';
const LINK = '77777777-7777-4777-8777-777777777777';
const JOB = '88888888-8888-4888-8888-888888888888';

const ROW: CalibrationRow = shapeCalibrationRow({
  candidate_id: CAND, link_id: LINK, candidate_name: 'Made Up Candidate', job_mapping_id: JOB, job_name: 'Made up job',
  bot: 'advance', ta: 'rejected', agreement: 'disagree', archive_reason_type: 'rejected_by_org',
  archive_reason_text: 'Made up reason', ashby_status: 'Archived', archived_at: '2026-12-10T00:00:00Z',
  stage_reached: { stage: { title: 'R1', milestone: 'r1', entered_at: '2026-12-03T00:00:00Z' }, furthest_milestone: 'r1' },
  ta_cards: 1, newest_card: { overall_label: 'Strong No', submitted_at: '2026-12-02T12:00:00Z', stage_title: 'TA Screen' },
  ta_notes: 2, last_ta_activity: '2026-12-10T00:00:00Z',
  read: { last_read_at: '2026-12-14T00:00:00Z', feedback_complete: true, notes_complete: false, error_code: 'missing_endpoint_permission' },
})!;

const DETAIL: CalibrationDetail = shapeCalibrationDetail({
  ...ROW,
  stage_reached: { stage: ROW.stage_reached, furthest_milestone: 'r1' },
  stages: [{ title: 'Hello Christy', milestone: 'christy', entered_at: '2026-12-01T00:00:00Z', left_at: '2026-12-02T00:00:00Z' }],
  cards: [{
    form_title: 'Made up form', author_name: 'Made Up Reviewer', submitted_at: '2026-12-02T12:00:00Z', overall_label: 'Strong No',
    stage_title: 'TA Screen', truncated: false,
    answers: [{ title: 'Why', type: 'RichText', text: 'Made up TA reason <img src=x onerror=alert(1)>' }, { title: 'Email', type: 'Email' }],
  }],
  bot_cards: [{ kind: 'bot_christy', submitted_at: '2026-12-01T12:00:00Z' }],
  notes: [{ noted_at: '2026-12-04T00:00:00Z', author_kind: 'ta', author_name: 'Made Up Reviewer', is_private: true, text: 'Made up private note', truncated: false }],
})!;

type RowsArg = Parameters<CalibrationStore['rows']>[0];
type FacetsArg = Parameters<CalibrationStore['facets']>[0];
type DetailArg = Parameters<CalibrationStore['detail']>[0];
type CandidateArg = Parameters<CalibrationStore['candidate']>[0];

function store(over: Partial<{ [K in keyof CalibrationStore]: CalibrationStore[K] }> = {}) {
  const base = {
    rows: vi.fn(async (_input: RowsArg) => ({ total: 1, staleRows: 0, rows: [ROW] })),
    facets: vi.fn(async (_input: FacetsArg) => ({ total: 1, staleRows: 0, by: [{ agreement: 'disagree' as const, bot: 'advance' as const, ta: 'rejected' as const, count: 1 }] })),
    detail: vi.fn(async (_input: DetailArg): Promise<CalibrationDetail | null> => DETAIL),
    candidate: vi.fn(async (_input: CandidateArg) => ({ staleRows: 0, items: [DETAIL] })),
  };
  return { ...base, ...over } as typeof base;
}

type Who = { role: 'admin' | 'interviewer' | 'viewer'; id?: string; shared?: boolean } | null;

function appWith(who: Who, s: CalibrationStore, opts: { page?: boolean; source?: { ok: boolean; factsVersion: number } } = {}) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (who) (req as unknown as { authUser: unknown }).authUser = { id: who.id ?? ADMIN, appRole: who.role, active: true, shared: who.shared === true };
    next();
  });
  const health = parseHealth({ covered_links: 3, read: 2, errors_by_code: { missing_endpoint_permission: 1 } });
  const routers = createCalibrationRouters({
    store: s,
    pageEnabled: () => opts.page ?? true,
    source: () => opts.source ?? { ok: true, factsVersion: 19 },
    taFeedbackStore: { health: vi.fn(async () => health) },
    taFeedbackConfig: () => loadAshbyTaFeedbackConfig({ ASHBY_TA_FEEDBACK_ENABLED: 'true', ASHBY_TA_FEEDBACK_MAX_LINKS: '5' }),
    now: () => new Date('2026-12-15T10:00:00Z'),
  });
  app.use('/api/calibration', routers.calibration);
  app.use('/api/candidates', routers.candidates);
  app.use('/api/integrations/ashby/mission-control', routers.missionControl);
  return app;
}

let restoreSink: (() => void) | null = null;
function captureAudits(): AuditEntry[] {
  const entries: AuditEntry[] = [];
  const previous = getAuditSink();
  setAuditSink(async (entry) => { entries.push(entry); });
  restoreSink = () => setAuditSink(previous);
  return entries;
}
afterEach(() => {
  restoreSink?.();
  restoreSink = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const PAGE_ROUTES = ['/api/calibration/rows', '/api/calibration/facets', `/api/calibration/applications/${LINK}`, `/api/candidates/${CAND}/ta-feedback`];
const STATUS = '/api/integrations/ashby/mission-control/ta-feedback/status';

describe('the page switch', () => {
  it.each(PAGE_ROUTES)('off: %s answers 404 calibration_disabled, the store is never asked', async (path) => {
    const s = store();
    const res = await request(appWith({ role: 'admin' }, s, { page: false })).get(path);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: 'calibration_disabled' });
    expect(validateNamed(res.body, 'CalibrationError', SPEC)).toEqual([]);
    for (const fn of Object.values(s)) expect(fn).not.toHaveBeenCalled();
  });
  it('the status route is not behind the page switch', async () => {
    captureAudits();
    const res = await request(appWith({ role: 'admin' }, store(), { page: false })).get(STATUS);
    expect(res.status).toBe(200);
  });
  it('CALIBRATION_PAGE: only on (any case, trimmed) shows the page', () => {
    expect(calibrationPageEnabled(undefined)).toBe(false);
    expect(calibrationPageEnabled('true')).toBe(false);
    expect(calibrationPageEnabled(' ON ')).toBe(true);
  });
});

describe('who may read', () => {
  it.each(PAGE_ROUTES)('%s: no user, a viewer and a shared view-only principal get 403', async (path) => {
    for (const who of [null, { role: 'viewer' as const }, { role: 'viewer' as const, shared: true }, { role: 'interviewer' as const, shared: true }]) {
      const s = store();
      const res = await request(appWith(who, s)).get(path);
      expect(res.status, JSON.stringify(who)).toBe(403);
      expect(res.body).toEqual({ ok: false, error: 'forbidden' });
      for (const fn of Object.values(s)) expect(fn).not.toHaveBeenCalled();
    }
  });
  it.each(PAGE_ROUTES.slice(0, 3))('%s: an interviewer gets a viewer\'s 403, the store never asked: the page is hidden from them (M056)', async (path) => {
    const s = store();
    const res = await request(appWith({ role: 'interviewer', id: INTERVIEWER }, s)).get(path);
    const asViewer = await request(appWith({ role: 'viewer' }, s)).get(path);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'forbidden' });
    expect(res.body).toEqual(asViewer.body);
    for (const fn of Object.values(s)) expect(fn).not.toHaveBeenCalled();
  });
  it('an admin reads every candidate, with no owner passed down', async () => {
    captureAudits();
    const s = store();
    await request(appWith({ role: 'admin', id: ADMIN }, s)).get('/api/calibration/rows');
    expect(s.rows.mock.calls.map((c) => c[0].ownerId)).toEqual([null]);
    await request(appWith({ role: 'admin', id: ADMIN }, s)).get(`/api/calibration/applications/${LINK}`);
    expect(s.detail.mock.calls[0][0]).toMatchObject({ ownerId: null, linkId: LINK, factsVersion: 19 });
    await request(appWith({ role: 'admin', id: ADMIN }, s)).get('/api/calibration/facets');
    expect(s.facets.mock.calls[0][0]).toMatchObject({ ownerId: null });
  });
  it('the candidate page\'s TA feedback stays open to an interviewer, for every candidate (M056)', async () => {
    captureAudits();
    const s = store();
    const res = await request(appWith({ role: 'interviewer', id: INTERVIEWER }, s)).get(`/api/candidates/${CAND}/ta-feedback`);
    expect(res.status).toBe(200);
    expect(s.candidate.mock.calls[0][0]).toMatchObject({ ownerId: null, candidateId: CAND });
  });
  it('the status route is admin only', async () => {
    for (const who of [{ role: 'interviewer' as const }, { role: 'viewer' as const }, { role: 'admin' as const, shared: true }, null]) {
      const res = await request(appWith(who, store())).get(STATUS);
      expect(res.status).toBe(403);
    }
  });
  it('none of these paths is on the shared-viewer list', () => {
    for (const path of [...PAGE_ROUTES, STATUS]) expect(isSharedViewerRoute('GET', path), path).toBe(false);
    expect(JSON.stringify(SHARED_VIEWER_ROUTES)).not.toMatch(/calibration|ta-feedback/);
  });
});

describe('the list', () => {
  it('answers the page with the documented shape, no-store', async () => {
    const res = await request(appWith({ role: 'admin' }, store())).get('/api/calibration/rows');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ ok: true, total: 1, page: 1, page_size: 50 });
    expect(validateNamed(res.body, 'CalibrationRowsResponse', SPEC)).toEqual([]);
  });
  it('passes the filters and the page to the store', async () => {
    const s = store();
    await request(appWith({ role: 'admin' }, s)).get(`/api/calibration/rows?job=${JOB.toUpperCase()}&agreement=disagree&bot=advance&ta=rejected,pending&page=3&page_size=20`);
    expect(s.rows.mock.calls[0][0]).toEqual({
      ownerId: null, factsVersion: 19, jobMappingId: JOB, agreement: 'disagree', bot: ['advance'], ta: ['rejected', 'pending'], limit: 20, offset: 40,
    });
    await request(appWith({ role: 'admin' }, s)).get('/api/calibration/rows?agreement=all');
    expect(s.rows.mock.calls[1][0]).toMatchObject({ agreement: null, bot: [], ta: [], limit: 50, offset: 0 });
  });
  it.each([
    'unknown=1', 'job=not-a-uuid', 'agreement=maybe', 'bot=select', 'bot=advance,advance', 'ta=accepted,rejected,pending,accepted',
    'page=0', 'page_size=101', 'page=abc', 'agreement=agree&agreement=disagree', 'bot=',
  ])('%s is 400 invalid_filter before the store is asked', async (q) => {
    const s = store();
    const res = await request(appWith({ role: 'admin' }, s)).get(`/api/calibration/rows?${q}`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_filter' });
    expect(s.rows).not.toHaveBeenCalled();
  });
  it('facets: the documented shape; a job filter; 400 for anything else', async () => {
    const s = store();
    const ok = await request(appWith({ role: 'admin' }, s)).get(`/api/calibration/facets?job=${JOB}`);
    expect(ok.status).toBe(200);
    expect(validateNamed(ok.body, 'CalibrationFacetsResponse', SPEC)).toEqual([]);
    expect(s.facets.mock.calls[0][0]).toEqual({ ownerId: null, factsVersion: 19, jobMappingId: JOB });
    const bad = await request(appWith({ role: 'admin' }, s)).get('/api/calibration/facets?agreement=agree');
    expect(bad.status).toBe(400);
  });
});

describe('the source rule (M10)', () => {
  it.each(PAGE_ROUTES)('%s: 503 when the facts cannot answer', async (path) => {
    const s = store();
    const res = await request(appWith({ role: 'admin' }, s, { source: { ok: false, factsVersion: 19 } })).get(path);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: 'calibration_source_unavailable' });
  });
  it('503 when rows in scope carry another facts version', async () => {
    const s = store({
      rows: vi.fn(async () => ({ total: 1, staleRows: 2, rows: [ROW] })),
      facets: vi.fn(async () => ({ total: 1, staleRows: 2, by: [] })),
      candidate: vi.fn(async () => ({ staleRows: 1, items: [] })),
    });
    for (const path of ['/api/calibration/rows', '/api/calibration/facets', `/api/candidates/${CAND}/ta-feedback`]) {
      const res = await request(appWith({ role: 'admin' }, s)).get(path);
      expect(res.status, path).toBe(503);
    }
  });
  it('calibrationSource: list mode shadow or server and the TA decision on; the version moves with the switches', () => {
    // Facts derivation version 6 (0207): 6 * 4 + 2 (TA decision on) + 1 (phone on) = 27; TA decision off = 25.
    vi.stubEnv('CANDIDATE_LIST_MODE', 'legacy');
    vi.stubEnv('CANDIDATE_TA_DECISION', 'on');
    vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
    expect(calibrationSource()).toEqual({ ok: false, factsVersion: 27 });
    vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
    expect(calibrationSource()).toEqual({ ok: true, factsVersion: 27 });
    vi.stubEnv('CANDIDATE_LIST_MODE', 'shadow');
    expect(calibrationSource().ok).toBe(true);
    vi.stubEnv('CANDIDATE_TA_DECISION', 'off');
    expect(calibrationSource()).toEqual({ ok: false, factsVersion: 25 });
  });
  it('a store failure is 500 calibration_read_error, sanitized', async () => {
    const s = store({ rows: vi.fn(async () => { throw new Error('connection to 10.0.0.1 refused'); }) });
    const res = await request(appWith({ role: 'admin' }, s)).get('/api/calibration/rows');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'calibration_read_error' });
  });
});

describe('the detail and the candidate section', () => {
  it('the detail: the documented shape, no-store, one audit row with counts only', async () => {
    const audits = captureAudits();
    const res = await request(appWith({ role: 'admin' }, store())).get(`/api/calibration/applications/${LINK}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(validateNamed(res.body, 'CalibrationDetailResponse', SPEC)).toEqual([]);
    expect(res.body.application.cards[0].answers[0].text).toBe('Made up TA reason <img src=x onerror=alert(1)>');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toMatchObject({ resource: 'calibration_detail', cards: 1, notes: 1 });
    expect(JSON.stringify(audits)).not.toMatch(/Made up/);
  });
  it('not a uuid, or outside the scope: 404 not_found', async () => {
    const s = store({ detail: vi.fn(async () => null) });
    expect((await request(appWith({ role: 'admin' }, s)).get('/api/calibration/applications/nope')).status).toBe(404);
    const res = await request(appWith({ role: 'admin' }, s)).get(`/api/calibration/applications/${LINK}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: 'not_found' });
  });
  it('the candidate section: the documented shape and an audit row; an empty answer writes none', async () => {
    const audits = captureAudits();
    const res = await request(appWith({ role: 'interviewer', id: INTERVIEWER }, store())).get(`/api/candidates/${CAND}/ta-feedback`);
    expect(res.status).toBe(200);
    expect(validateNamed(res.body, 'CandidateTaFeedbackResponse', SPEC)).toEqual([]);
    expect(audits[0].metadata).toMatchObject({ resource: 'candidate_ta_feedback', applications: 1, cards: 1, notes: 1 });
    const empty = await request(appWith({ role: 'admin' }, store({ candidate: vi.fn(async () => ({ staleRows: 0, items: [] })) })))
      .get(`/api/candidates/${CAND}/ta-feedback`);
    expect(empty.body).toEqual({ ok: true, items: [] });
    expect(audits).toHaveLength(1);
  });
});

describe('the status route', () => {
  it('counts only, the documented shape, audited', async () => {
    const audits = captureAudits();
    const res = await request(appWith({ role: 'admin' }, store())).get(STATUS);
    expect(res.status).toBe(200);
    expect(validateNamed(res.body, 'AshbyTaFeedbackStatusResponse', SPEC)).toEqual([]);
    expect(res.body.worker).toMatchObject({ enabled: true, maxLinks: 5, privateNotes: 'store', dexUserConfigured: false });
    expect(res.body.health.errorsByCode).toEqual([{ code: 'missing_endpoint_permission', count: 1 }]);
    expect(audits[0].metadata).toMatchObject({ resource: 'ashby_ta_feedback_status', covered_links: 3, read: 2, worker_enabled: true });
  });
});

describe('the shapers drop what 0206 does not mean to send', () => {
  it('a row with an unknown agreement or a missing id is dropped; unknown keys never pass', () => {
    expect(shapeCalibrationRow({ ...ROW, agreement: 'maybe' })).toBeNull();
    expect(shapeCalibrationRow({ ...ROW, candidate_id: 'x' })).toBeNull();
    expect(Object.keys(shapeCalibrationRow({ ...ROW, secret: 'x', stage_reached: { stage: ROW.stage_reached } }) ?? {})).not.toContain('secret');
  });
  it('a bot note never passes the detail shaper; answers keep only their documented keys', () => {
    const d = shapeCalibrationDetail({
      ...DETAIL, stage_reached: { stage: null },
      notes: [{ author_kind: 'bot', text: 'x' }, { author_kind: 'system', text: 'Made up system', noted_at: null }],
      cards: [{ answers: [{ title: 't', type: 'String', text: 'y', email: 'a@b.test' }] }],
    })!;
    expect(d.notes.map((n) => n.author_kind)).toEqual(['system']);
    expect(Object.keys(d.cards[0].answers[0])).toEqual(['title', 'type', 'text']);
  });
});

describe('/api/me', () => {
  function meApp(who: { role: 'admin' | 'interviewer' | 'viewer'; shared?: boolean }) {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id: ADMIN, email: null, appRole: who.role, active: true, shared: who.shared === true };
      next();
    });
    app.use('/api/me', meRouter);
    return app;
  }
  it('sends calibration only for a staff interviewer or admin while the page is on', async () => {
    vi.stubEnv('CANDIDATE_LIST_MODE', 'legacy');
    vi.stubEnv('CALIBRATION_PAGE', 'on');
    expect((await request(meApp({ role: 'admin' })).get('/api/me')).body.calibration).toBe(true);
    expect((await request(meApp({ role: 'interviewer' })).get('/api/me')).body.calibration).toBe(true);
    expect((await request(meApp({ role: 'viewer' })).get('/api/me')).body).not.toHaveProperty('calibration');
    expect((await request(meApp({ role: 'viewer', shared: true })).get('/api/me')).body).not.toHaveProperty('calibration');
    const res = await request(meApp({ role: 'admin' })).get('/api/me');
    expect(validateNamed(res.body, 'MeResponse', SPEC)).toEqual([]);
    vi.stubEnv('CALIBRATION_PAGE', 'off');
    expect((await request(meApp({ role: 'admin' })).get('/api/me')).body).not.toHaveProperty('calibration');
  });
});
