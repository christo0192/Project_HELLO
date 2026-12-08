/**
 * Fix round 2, G3: ONE wire contract for the plan parts, tested from both
 * sides. This test produces the real `/assessment/consent-start` body (the
 * real router, `sanitizeAssessmentState` and the attach) for a plan with parts
 * and fails if `config/question-parts-wire.json` differs from it. The worker
 * test `tests/test_m036_question_parts_wire.py` feeds the SAME file through
 * `PhoneAssessmentState.parse`. A change on either side that breaks the
 * hand-off fails CI.
 *
 * To regenerate after an intended change: QUESTION_PARTS_WIRE_UPDATE=1 and run
 * this file once, then commit the fixture with the change that caused it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createPhoneWorkerRouter } from '../routes/phone-worker.js';
import { resetQuestionPartsCacheForTests } from '../lib/question-parts-cache.js';
import { questionTextHash } from '../lib/question-parts.js';
import type { QuestionPartsStore, StoredPartsRow } from '../lib/question-parts-jobs.js';
import type { PhoneAssessmentState, PhoneStores } from '../lib/phone-screening/index.js';

vi.mock('../lib/session-lifecycle.js', () => ({ transitionSession: vi.fn(async () => ({ ok: true })) }));
vi.mock('../services/assessment.js', () => ({ runAssessment: vi.fn(async () => ({ id: 'a1' })) }));
vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(() => { throw new Error('no database in this test'); }), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(HERE, '../../../../config/question-parts-wire.json');
const SECRET = 'phone-worker-secret-0123456789abcdefghij';
const SESSION = '99999999-8888-4777-8666-555555555555';

const Q10 = 'Have you sold tech courses in your current or past roles, and if so, which courses did you sell and what was the average ticket size for each?';
const Q4 = 'This role requires night shifts, so do you have past experience working night shifts, and would you be comfortable working from the Koramangala, Bangalore office?';
const Q6 = 'What is your current yearly fixed CTC without any variable pay or incentives?';
const ROWS = new Map<string, StoredPartsRow>([
  [questionTextHash(Q10), { status: 'ready', parts: [
    { label: 'whether they have sold tech courses in current or past roles', kind: 'yes_no', hints: { cues: ['tech courses'] } },
    { label: 'which courses they sold', kind: 'named', when: { part: 1, answer: 'yes' }, hints: { category: ['courses'] } },
    { label: 'what was the average ticket size for each course', kind: 'figure', when: { part: 1, answer: 'yes' },
      hints: { units: ['lakh', 'k', 'thousand'], cues: ['ticket', 'average'] } },
  ] }],
  [questionTextHash(Q4), { status: 'ready', parts: [
    { label: 'whether they have past experience working night shifts', kind: 'yes_no' },
    { label: 'whether they would be comfortable working from the Koramangala, Bangalore office', kind: 'yes_no' },
  ], version: 'qp2' }],  // K8: an older row served while the current one is derived
  [questionTextHash(Q6), { status: 'single', parts: null }],
]);

function state(): PhoneAssessmentState {
  return {
    status: 'ok', sessionId: SESSION, sessionStatus: 'in_progress', terminalReason: null, candidateName: 'Asha',
    roleTitle: 'Sales Program Advisor', planSource: 'role_template', questionCount: 3,
    questions: [
      { key: 'q10', text: Q10, mandatory: false, hint: null },
      { key: 'q4', text: Q4, mandatory: true, hint: null },
      { key: 'q6', text: Q6, mandatory: true, hint: null },
    ],
    cursor: 0, nextKey: 'q10', completedKeys: [], turns: [], assessmentExists: false, alreadyScored: false,
    planComplete: false, gateRecorded: true,
  };
}

let savedSecret: string | undefined;
beforeEach(() => {
  savedSecret = process.env.WORKER_CONTEXT_SECRET;
  process.env.WORKER_CONTEXT_SECRET = SECRET;
  process.env.QUESTION_PARTS_AUTO = 'on';
  resetQuestionPartsCacheForTests();
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.WORKER_CONTEXT_SECRET;
  else process.env.WORKER_CONTEXT_SECRET = savedSecret;
  delete process.env.QUESTION_PARTS_AUTO;
  resetQuestionPartsCacheForTests();
});

describe('the plan-parts wire contract (shared with the worker)', () => {
  it('the real consent-start body equals config/question-parts-wire.json', async () => {
    const db = { readRows: async (hashes: readonly string[]) =>
      new Map([...ROWS].filter(([h]) => hashes.includes(h))) } as unknown as QuestionPartsStore;
    const stores = { consentAndStart: vi.fn(async () => ({ status: 'ok', state: state() })) } as unknown as PhoneStores;
    const app = express();
    app.use(express.json());
    app.use('/api/internal/phone', createPhoneWorkerRouter({
      stores, configSource: { PHONE_SCREENING_ENABLED: 'true' } as NodeJS.ProcessEnv,
      markCandidateScreening: async () => {}, now: () => new Date('2026-12-08T06:00:00.000Z'),
      questionPartsStore: db,
    }));
    const res = await request(app).post('/api/internal/phone/assessment/consent-start')
      .set('Authorization', `Bearer ${SECRET}`)
      .send({ attempt_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', session_id: SESSION, epoch: 1 });
    expect(res.status).toBe(200);
    if (process.env.QUESTION_PARTS_WIRE_UPDATE === '1') {
      writeFileSync(FIXTURE, `${JSON.stringify(res.body, null, 2)}\n`);
    }
    const stored = JSON.parse(readFileSync(FIXTURE, 'utf8')) as unknown;
    expect(res.body).toEqual(stored);
    // The contract carries parts on exactly the two ready questions.
    const withParts = (res.body.plan.questions as Array<{ key: string; parts?: unknown }>)
      .filter((q) => q.parts).map((q) => q.key);
    expect(withParts).toEqual(['q10', 'q4']);
  });
});
