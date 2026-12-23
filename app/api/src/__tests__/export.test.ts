/**
 * Phase 9 L3 — /api/export (invariant 6) + lib/export-csv.
 * Authenticated GET, ownership scope, scorecard data minimization, RFC4180
 * quoting, UTF-8 BOM, fixed UUID-derived filename, formula-injection
 * neutralization (including leading whitespace/TAB/CR), non-Latin preserved.
 * No PDF claim.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequireAuth, mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { exportRouter } from '../routes/export.js';
import {
  csvEscape,
  neutralizeFormulaCell,
  toCsv,
  csvFilename,
  CSV_BOM,
} from '../lib/export-csv.js';
import { finalErrorHandler } from '../lib/validation.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));

const JWT_AAL2 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const CANDIDATE_ID = '00000000-0000-4000-8000-000000000001';
const RECRUITER_ID = '00000000-0000-4000-8000-0000000000ff';
const OTHER_RECRUITER_ID = '00000000-0000-4000-8000-0000000000ee';

let inserted: any[] = [];

function chainable(value: any): any {
  const fn = function () { return chainable(value); };
  fn.then = (resolve: (v: any) => any) => Promise.resolve(value).then(resolve);
  fn.catch = (reject: (e: unknown) => unknown) => Promise.resolve(value).catch(reject);
  fn.eq = () => chainable(value);
  fn.order = () => chainable(value);
  fn.limit = () => chainable(value);
  fn.select = () => chainable(value);
  fn.maybeSingle = () => chainable(value);
  fn.single = () => chainable(value);
  fn.is = () => chainable(value);
  fn.in = () => chainable(value);
  fn.range = () => chainable(value);
  fn.insert = (...args: any[]) => { inserted.push(args); return chainable(value); };
  fn.update = () => chainable(value);
  return fn;
}

function makeUser(role: AuthUser['appRole'], overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: RECRUITER_ID,
    email: 'recruiter@example.com',
    aal: 'aal2',
    active: true,
    appRole: role,
    orgId: null,
    ...overrides,
  };
}

let mockFrom: any;

beforeEach(async () => {
  const mod = await import('../lib/supabase.js');
  mockFrom = (mod.supabase as any).from;
  mockFrom.mockReset();
  inserted = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeApp(user: AuthUser) {
  const app = express();
  app.use(express.json());
  app.use(createRequireAuth({ getUser: mockAuthGetUser(user, JWT_AAL2) }));
  app.use('/api/export', exportRouter);
  app.use(finalErrorHandler);
  return app;
}

const AUTH = { Authorization: `Bearer ${JWT_AAL2}` };

const ASSESSMENT_ROW = {
  id: '00000000-0000-4000-8000-0000000000d1',
  english: { band: 'B2', grammar: 7, vocabulary: 8, fluency: 7, coherence: 8 },
  tone: { clarity: 8, confidence: 7, professionalism: 9 },
  communication: { score: 7.5, clarity: 7 },
  motivation: { score: 8 },
  role_fit: { score: 6 },
  overall_score: 76,
  recommendation: 'advance',
  created_at: '2025-01-01T00:00:00.000Z',
};

describe('GET /api/export/:candidateId/csv — auth/ownership', () => {
  it('401 without auth', async () => {
    const res = await request(makeApp(makeUser('admin'))).get(`/api/export/${CANDIDATE_ID}/csv`);
    expect(res.status).toBe(401);
  });

  it('viewer is not an exporter → 403', async () => {
    const res = await request(makeApp(makeUser('viewer', { aal: 'aal1' })))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(403);
  });

  it('non-owner interviewer denied (403)', async () => {
    mockFrom.mockReturnValueOnce(chainable({ data: { owner_id: OTHER_RECRUITER_ID, status: 'screened' }, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(403);
    expect(mockFrom).not.toHaveBeenCalledWith('assessments');
  });

  it('unknown candidate → 404', async () => {
    mockFrom.mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(404);
  });

  it('400 non-UUID path param', async () => {
    const res = await request(makeApp(makeUser('interviewer')))
      .get('/api/export/not-a-uuid/csv')
      .set(AUTH);
    expect(res.status).toBe(400);
  });
});

describe('GET /api/export/:candidateId/csv — content contract', () => {
  it('owner interviewer → 200 CSV with BOM, RFC4180, fixed filename, audit', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID, status: 'screened' }, error: null }))
      .mockReturnValueOnce(chainable({ data: [ASSESSMENT_ROW], error: null }))
      .mockReturnValueOnce(chainable({ data: [{ id: '00000000-0000-4000-8000-0000000000aa', created_at: '2025-01-01T00:00:00.000Z' }], error: null }))
      .mockReturnValueOnce(
        chainable({
          data: [
            { session_id: '00000000-0000-4000-8000-0000000000aa', turn_index: 0, speaker: 'bot', text: 'Welcome to the screening.', created_at: '2025-01-01T00:00:00.000Z' },
            { session_id: '00000000-0000-4000-8000-0000000000aa', turn_index: 1, speaker: 'candidate', text: 'Thanks!', created_at: '2025-01-01T00:00:01.000Z' },
          ],
          error: null,
        }),
      )
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-type']).toContain('charset=utf-8');
    expect(res.headers['content-disposition']).toContain(
      `attachment; filename="screening-export-${CANDIDATE_ID}.csv"`,
    );
    expect(res.text.startsWith(CSV_BOM)).toBe(true);
    // Header row present with the record_type discriminator (v1 columns
    // unchanged, v2 scorecard columns appended at the end).
    expect(res.text).toContain(
      'record_type,candidate_id,candidate_status,session_id,assessment_id,turn_index,speaker,transcript_text,english,tone,communication,motivation,role_fit,overall_score,recommendation,created_at,schema_version,weighted_score_5,scoring_status,metric_scores',
    );
    // Scorecard row present.
    expect(res.text).toContain('scorecard');
    expect(res.text).toContain('advance');
    // Transcript rows present with speaker + text.
    expect(res.text).toContain('transcript');
    expect(res.text).toContain('Welcome to the screening.');
    expect(res.text).toContain('Thanks!');
    // No PII/raw/recording columns.
    expect(res.text).not.toContain('email');
    expect(res.text).not.toContain('phone');
    expect(res.text).not.toContain('resume');
    expect(res.text).not.toContain('recording');
    expect(res.text).not.toContain('raw');
    expect(res.text).not.toContain('model');
    // Best-effort export audit row written.
    expect(inserted.some((a) => JSON.stringify(a).includes('export_completed'))).toBe(true);
  });

  it('labels an R1 interview result and its transcript as R1, never as a screening scorecard (0156)', async () => {
    const PHONE_SESSION = '00000000-0000-4000-8000-0000000000aa';
    const R1_SESSION = '00000000-0000-4000-8000-0000000000bb';
    const LEGACY_R1_SESSION = '00000000-0000-4000-8000-0000000000cc';
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID, status: 'screened' }, error: null }))
      .mockReturnValueOnce(chainable({
        data: [
          { ...ASSESSMENT_ROW, id: '00000000-0000-4000-8000-0000000000d1', session_id: PHONE_SESSION, source: 'phone' },
          { ...ASSESSMENT_ROW, id: '00000000-0000-4000-8000-0000000000d2', session_id: R1_SESSION, source: 'r1', recommendation: 'reject' },
          // An R1 row still tagged `browser` (written before the backfill): its round session says R1.
          { ...ASSESSMENT_ROW, id: '00000000-0000-4000-8000-0000000000d3', session_id: LEGACY_R1_SESSION, source: 'browser', recommendation: 'hold' },
        ],
        error: null,
      }))
      .mockReturnValueOnce(chainable({
        data: [
          { id: PHONE_SESSION, created_at: '2025-01-01T00:00:00.000Z', interview_round_id: null },
          { id: R1_SESSION, created_at: '2025-01-02T00:00:00.000Z', interview_round_id: '00000000-0000-4000-8000-0000000000e1' },
          { id: LEGACY_R1_SESSION, created_at: '2025-01-03T00:00:00.000Z', interview_round_id: '00000000-0000-4000-8000-0000000000e2' },
        ],
        error: null,
      }))
      .mockReturnValueOnce(chainable({
        data: [
          { session_id: PHONE_SESSION, turn_index: 0, speaker: 'bot', text: 'Phone hello', created_at: '2025-01-01T00:00:00.000Z' },
          { session_id: R1_SESSION, turn_index: 0, speaker: 'bot', text: 'R1 hello', created_at: '2025-01-02T00:00:00.000Z' },
        ],
        error: null,
      }))
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    const lines = res.text.replace(CSV_BOM, '').split('\r\n').filter((l) => l.length > 0);
    const byAssessment = (id: string) => lines.find((l) => l.includes(id))!;
    expect(byAssessment('00000000-0000-4000-8000-0000000000d1').startsWith('scorecard,')).toBe(true);
    expect(byAssessment('00000000-0000-4000-8000-0000000000d2').startsWith('r1_interview_scorecard,')).toBe(true);
    expect(byAssessment('00000000-0000-4000-8000-0000000000d3').startsWith('r1_interview_scorecard,')).toBe(true);
    expect(lines.find((l) => l.includes('Phone hello'))!.startsWith('transcript,')).toBe(true);
    expect(lines.find((l) => l.includes('R1 hello'))!.startsWith('r1_interview_transcript,')).toBe(true);
    // Exactly one screening scorecard row: the R1 results are not counted as screening scorecards.
    expect(lines.filter((l) => l.startsWith('scorecard,'))).toHaveLength(1);
    // The column set is unchanged; the label is the record type.
    expect(lines[0]).toBe(
      'record_type,candidate_id,candidate_status,session_id,assessment_id,turn_index,speaker,transcript_text,english,tone,communication,motivation,role_fit,overall_score,recommendation,created_at,schema_version,weighted_score_5,scoring_status,metric_scores',
    );
  });

  it('admin can export any candidate (including empty transcript/assessment)', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: OTHER_RECRUITER_ID, status: 'rejected' }, error: null }))
      .mockReturnValueOnce(chainable({ data: [], error: null }))
      .mockReturnValueOnce(chainable({ data: [], error: null }))
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('admin')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    // Empty candidate → header-only CSV (no fabricated rows).
    expect(res.text.startsWith(CSV_BOM)).toBe(true);
    expect(res.text).toContain('record_type,candidate_id');
    // No data rows at all: no scorecard/transcript record_type values.
    expect(res.text.match(/^scorecard,/gm)).toBeNull();
    expect(res.text.match(/^transcript,/gm)).toBeNull();
    const lines = res.text.replace(CSV_BOM, '').split('\r\n');
    expect(lines.filter((l) => l.length > 0)).toHaveLength(1); // header only
  });

  it('formula payloads in transcript text AND scorecard fields are neutralized', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID, status: '=HYPERLINK("http://evil")' }, error: null }))
      .mockReturnValueOnce(chainable({ data: [{ ...ASSESSMENT_ROW, recommendation: '=cmd|' }], error: null }))
      .mockReturnValueOnce(chainable({ data: [{ id: '00000000-0000-4000-8000-0000000000aa', created_at: '2025-01-01T00:00:00.000Z' }], error: null }))
      .mockReturnValueOnce(
        chainable({
          data: [
            { session_id: '00000000-0000-4000-8000-0000000000aa', turn_index: 0, speaker: 'bot', text: '  =HYPERLINK("http://evil")', created_at: '2025-01-01T00:00:00.000Z' },
            { session_id: '00000000-0000-4000-8000-0000000000aa', turn_index: 1, speaker: 'candidate', text: '\t+cmd', created_at: '2025-01-01T00:00:01.000Z' },
          ],
          error: null,
        }),
      )
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    expect(res.text).toContain("'=HYPERLINK");
    expect(res.text).toContain("'=cmd");
    // Leading-whitespace formula payload neutralized (apostrophe prefix).
    expect(res.text).toContain("'  =HYPERLINK");
    expect(res.text).toContain("'	+cmd");
  });

  it('non-Latin transcript text survives with the BOM (byte-level fidelity)', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID, status: 'screened' }, error: null }))
      .mockReturnValueOnce(chainable({ data: [], error: null }))
      .mockReturnValueOnce(chainable({ data: [{ id: '00000000-0000-4000-8000-0000000000aa', created_at: '2025-01-01T00:00:00.000Z' }], error: null }))
      .mockReturnValueOnce(
        chainable({
          data: [
            { session_id: '00000000-0000-4000-8000-0000000000aa', turn_index: 0, speaker: 'candidate', text: 'मैं हिन्दी बोलता हूँ और 日本語も話せます', created_at: '2025-01-01T00:00:00.000Z' },
          ],
          error: null,
        }),
      )
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    expect(res.text.startsWith(CSV_BOM)).toBe(true);
    expect(res.text).toContain('मैं हिन्दी बोलता हूँ');
    expect(res.text).toContain('日本語も話せます');
    const roundTrip = Buffer.from(res.text, 'utf-8').toString('utf-8');
    expect(roundTrip).toBe(res.text);
  });
});

describe('GET /api/export/:candidateId/csv — v2 scorecard columns (Phase 6)', () => {
  // A schema_version=1 assessment (v1 dimension scores present, DB carries
  // schema_version=1 and NULL v2 columns) and a schema_version=2 assessment
  // (v1 dimension columns NULL, scores live in weighted_score_5 + metric_results)
  // in one export. Deterministic order: created_at asc → v1 first, v2 second.
  const V1_ID = '00000000-0000-4000-8000-0000000000c1';
  const V2_ID = '00000000-0000-4000-8000-0000000000c2';

  const V1_ROW = {
    id: V1_ID,
    session_id: '00000000-0000-4000-8000-0000000000a1',
    english: { band: 'B2', grammar: 7, vocabulary: 8, fluency: 7, coherence: 8 },
    tone: { clarity: 8, confidence: 7, professionalism: 9 },
    communication: { score: 7.5, clarity: 7 },
    motivation: { score: 8 },
    role_fit: { score: 6 },
    overall_score: 76,
    recommendation: 'advance',
    created_at: '2025-01-01T00:00:00.000Z',
    schema_version: 1,
    weighted_score_5: null,
    scoring_status: 'complete', // DB default even for v1 — the export must still blank it
    metric_results: null,
  };

  const V2_ROW = {
    id: V2_ID,
    session_id: null, // v2 rescore rows may not carry session_id in this projection
    english: null,
    tone: null,
    communication: null,
    motivation: null,
    role_fit: null,
    overall_score: 77,
    recommendation: 'advance',
    created_at: '2025-02-01T00:00:00.000Z',
    schema_version: 2,
    weighted_score_5: 4.2,
    scoring_status: 'complete',
    metric_results: [
      {
        configMetricId: '00000000-0000-4000-8000-0000000000m1',
        score: 4,
        evidenceStatus: 'scored',
        rationale: 'clear and structured',
        evidenceRefs: [],
        metric: { id: '00000000-0000-4000-8000-0000000000m1', key: 'communication' },
      },
      {
        configMetricId: '00000000-0000-4000-8000-0000000000m2',
        score: null,
        evidenceStatus: 'insufficient_evidence',
        rationale: '',
        evidenceRefs: [],
        metric: { id: '00000000-0000-4000-8000-0000000000m2', key: 'problem_solving' },
      },
    ],
  };

  /** Header-indexed CSV parse. Safe here: no fixture cell contains a comma or
   * quote (metric_scores uses ";" as its separator, not ","). */
  function parseScorecardRows(text: string): Array<Record<string, string>> {
    const lines = text.replace(CSV_BOM, '').split('\r\n').filter((l) => l.length > 0);
    const header = lines[0].split(',');
    return lines
      .slice(1)
      .map((line) => {
        const cells = line.split(',');
        const obj: Record<string, string> = {};
        header.forEach((h, i) => (obj[h] = cells[i] ?? ''));
        return obj;
      })
      .filter((r) => r.record_type === 'scorecard');
  }

  it('exports v2 scorecard fields and leaves v1 rows unchanged', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID, status: 'screened' }, error: null }))
      .mockReturnValueOnce(chainable({ data: [V1_ROW, V2_ROW], error: null }))
      .mockReturnValueOnce(chainable({ data: [], error: null })) // no sessions → no transcript query
      .mockReturnValueOnce(chainable({ data: null, error: null })); // audit insert
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    // Header carries the appended v2 columns.
    expect(res.text).toContain(',created_at,schema_version,weighted_score_5,scoring_status,metric_scores');

    const rows = parseScorecardRows(res.text);
    const v1 = rows.find((r) => r.assessment_id === V1_ID)!;
    const v2 = rows.find((r) => r.assessment_id === V2_ID)!;
    expect(v1).toBeTruthy();
    expect(v2).toBeTruthy();

    // v1 row: existing columns intact; v2-specific columns empty; discriminator = 1.
    expect(v1.english).toBe('7.5'); // mean of numeric sub-scores, unchanged
    expect(v1.overall_score).toBe('76');
    expect(v1.recommendation).toBe('advance');
    expect(v1.schema_version).toBe('1');
    expect(v1.weighted_score_5).toBe('');
    expect(v1.scoring_status).toBe(''); // blanked even though the DB column defaults to 'complete'
    expect(v1.metric_scores).toBe('');

    // v2 row: v1 dimension columns empty (no invented sub-scores); v2 columns populated.
    expect(v2.english).toBe('');
    expect(v2.tone).toBe('');
    expect(v2.communication).toBe('');
    expect(v2.overall_score).toBe('77'); // v2 scorer still writes overall_score + recommendation
    expect(v2.recommendation).toBe('advance');
    expect(v2.schema_version).toBe('2');
    expect(v2.weighted_score_5).toBe('4.2');
    expect(v2.scoring_status).toBe('complete');
    // Compact per-metric representation: key=score pairs; unscored → n/a.
    expect(v2.metric_scores).toBe('communication=4; problem_solving=n/a');
  });

  it('exports the supplementary integrity role_fit score for a v2 row (fourth-carrier guard)', async () => {
    // Since the v2 scorer was extended, a v2 row can carry an integrity-derived
    // role_fit. The export's role_fit column is populated for BOTH versions, so
    // this asserts that behavior is intentional: the v2 role_fit fit-score exports
    // while the true v1-only dimensions (english/tone/…) stay empty.
    const V2_WITH_ROLEFIT = {
      ...V2_ROW,
      role_fit: { score: 4, matched_skills: ['Python'], gaps: [], red_flags: ['x'], notes: 'weak' },
    };
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID, status: 'screened' }, error: null }))
      .mockReturnValueOnce(chainable({ data: [V2_WITH_ROLEFIT], error: null }))
      .mockReturnValueOnce(chainable({ data: [], error: null }))
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer')))
      .get(`/api/export/${CANDIDATE_ID}/csv`)
      .set(AUTH);
    expect(res.status).toBe(200);
    const v2 = parseScorecardRows(res.text).find((r) => r.assessment_id === V2_ID)!;
    expect(v2.schema_version).toBe('2');
    expect(v2.role_fit).toBe('4'); // integrity fit-score exported for v2
    expect(v2.english).toBe(''); // true v1-only dimensions remain empty for v2
    expect(v2.tone).toBe('');
  });
});

describe('lib/export-csv — formula injection neutralization', () => {
  it('prefixes = + - @ TAB CR and leading-whitespace variants with apostrophe', () => {
    expect(csvEscape('=SUM(A1:A9)')).toBe("'=SUM(A1:A9)");
    expect(csvEscape('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(csvEscape('-2+3')).toBe("'-2+3");
    expect(csvEscape('@import')).toBe("'@import");
    expect(csvEscape('\t=1+1')).toBe("'\t=1+1");
    // CR is both a formula trigger AND an RFC4180 quoting trigger: the
    // apostrophe prefix is applied, then the cell is quoted.
    expect(csvEscape('\r=2')).toBe("\"'\r=2\"");
    expect(csvEscape('  =1+1')).toBe("'  =1+1");
    expect(csvEscape('   @cmd')).toBe("'   @cmd");
  });

  it('leaves ordinary text and numeric-safe cells untouched', () => {
    expect(csvEscape('safe text')).toBe('safe text');
    expect(csvEscape('007')).toBe('007');
    expect(csvEscape('a+b')).toBe('a+b');
    expect(csvEscape('')).toBe('');
  });

  it('neutralizeFormulaCell keeps the original cell intact (leading whitespace preserved)', () => {
    expect(neutralizeFormulaCell(' \t=1')).toBe("' \t=1");
    expect(neutralizeFormulaCell('plain')).toBe('plain');
  });
});

describe('lib/export-csv — RFC4180 quoting', () => {
  it('quotes fields with comma/quote/CRLF and doubles embedded quotes', () => {
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape('line1\r\nline2')).toBe('"line1\r\nline2"');
  });

  it('serializes CRLF rows with a header row', () => {
    const csv = toCsv(
      [{ name: 'Alice', score: 8 }, { name: 'Bob, Jr.', score: '=1+1' }],
      ['name', 'score'],
    );
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('name,score');
    expect(lines[1]).toBe('Alice,8');
    expect(lines[2]).toBe('"Bob, Jr.",\'=1+1');
    expect(csv.endsWith('\r\n')).toBe(true);
  });
});

describe('lib/export-csv — non-Latin preservation', () => {
  it('Hindi/Japanese synthetic text round-trips in UTF-8', () => {
    const hindi = 'हिन्दी परीक्षण';
    const japanese = '日本語テスト';
    const csv = CSV_BOM + toCsv([{ note: `${hindi} ${japanese}` }], ['note']);
    expect(csv.startsWith(CSV_BOM)).toBe(true);
    expect(csv).toContain(hindi);
    expect(csv).toContain(japanese);
    // Round-trip through Buffer UTF-8 to prove byte-level fidelity.
    const roundTrip = Buffer.from(csv, 'utf-8').toString('utf-8');
    expect(roundTrip).toBe(csv);
  });
});

describe('lib/export-csv — safe filename', () => {
  it('filename is fixed and UUID-derived (malicious filenames impossible)', () => {
    // The route validates candidateId with uuidSchema BEFORE calling
    // csvFilename (non-UUID → 400, covered above), so only UUIDs reach it.
    // The name truthfully reflects scorecard + transcript content.
    expect(csvFilename(CANDIDATE_ID)).toBe(`screening-export-${CANDIDATE_ID}.csv`);
    expect(/^screening-export-[0-9a-f-]{36}\.csv$/.test(csvFilename(CANDIDATE_ID))).toBe(true);
  });
});

describe('POST /api/export/:candidateId/report-audit', () => {
  const BODY = { format: 'html', planned_recordings: 3, transcript: true };
  const url = `/api/export/${CANDIDATE_ID}/report-audit`;

  it('401 without auth', async () => {
    const res = await request(makeApp(makeUser('admin'))).post(url).send(BODY);
    expect(res.status).toBe(401);
  });

  it('viewer is denied (403) and nothing is written', async () => {
    const res = await request(makeApp(makeUser('viewer', { aal: 'aal1' }))).post(url).set(AUTH).send(BODY);
    expect(res.status).toBe(403);
    expect(inserted).toHaveLength(0);
  });

  it('400 on a non-UUID candidate id', async () => {
    const res = await request(makeApp(makeUser('interviewer')))
      .post('/api/export/not-a-uuid/report-audit')
      .set(AUTH)
      .send(BODY);
    expect(res.status).toBe(400);
  });

  it('400 on an invalid body (unknown key, wrong format, out-of-range count)', async () => {
    const app = makeApp(makeUser('admin'));
    for (const bad of [
      { ...BODY, extra: 'x' },
      { ...BODY, format: 'pdf' },
      { ...BODY, planned_recordings: -1 },
      { ...BODY, planned_recordings: 101 },
      { format: 'html', recordings: 3, transcript: true },
      { ...BODY, transcript: 'yes' },
      {},
    ]) {
      const res = await request(app).post(url).set(AUTH).send(bad);
      expect(res.status).toBe(400);
    }
    expect(inserted).toHaveLength(0);
  });

  it('unknown candidate -> 404', async () => {
    mockFrom.mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer'))).post(url).set(AUTH).send(BODY);
    expect(res.status).toBe(404);
    expect(inserted).toHaveLength(0);
  });

  it("an interviewer's report on a candidate somebody else owns -> 204, recorded in their own name (M056)", async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: OTHER_RECRUITER_ID }, error: null }))
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer'))).post(url).set(AUTH).send(BODY);
    expect(res.status).toBe(204);
    expect(inserted).toHaveLength(1);
    expect(inserted[0][0]).toMatchObject({ actor_id: RECRUITER_ID, action: 'export_completed', target_id: CANDIDATE_ID });
  });

  it('owner interviewer -> 204 with an export_completed row carrying counts only', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: RECRUITER_ID }, error: null }))
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('interviewer'))).post(url).set(AUTH).send(BODY);
    expect(res.status).toBe(204);
    expect(inserted).toHaveLength(1);
    expect(inserted[0][0]).toMatchObject({
      actor_id: RECRUITER_ID,
      action: 'export_completed',
      target_type: 'candidate',
      target_id: CANDIDATE_ID,
      result: 'success',
      metadata: { format: 'html', planned_recordings: 3, transcript: true },
    });
  });

  it('admin may audit any candidate', async () => {
    mockFrom
      .mockReturnValueOnce(chainable({ data: { owner_id: OTHER_RECRUITER_ID }, error: null }))
      .mockReturnValueOnce(chainable({ data: null, error: null }));
    const res = await request(makeApp(makeUser('admin')))
      .post(url)
      .set(AUTH)
      .send({ format: 'html', planned_recordings: 0, transcript: false });
    expect(res.status).toBe(204);
    expect(inserted[0][0].metadata).toEqual({ format: 'html', planned_recordings: 0, transcript: false });
  });
});
