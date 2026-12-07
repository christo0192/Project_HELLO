/**
 * A recruiter can now reorder screening questions, insert them mid-list and
 * move them between compartments in the agent editor. The array IS the call
 * (`phone_normalize_question_plan` copies it in order), so everything that
 * reads the template between the Save and the call has to honour that order —
 * and the per-candidate machinery has to treat a REORDER as a real change.
 *
 * Each test here would fail if order were not honoured:
 *   * the save path stores the array as sent, ids and compartments with it;
 *   * a reorder-only edit and a compartment-only edit both MOVE the
 *     fingerprint, so the route retires per-candidate sets built around the
 *     old order instead of calling candidates with it;
 *   * the projection the fingerprint and the generator read keeps order;
 *   * the generator copes with compartments that are split, empty or large,
 *     and never reorders, grows or shrinks the call.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequireAuth, mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { finalErrorHandler } from '../lib/validation.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/audit.js', () => ({ recordAudit: vi.fn().mockResolvedValue(undefined) }));

const { rolesRouter } = await import('../routes/roles.js');
const { supabase } = await import('../lib/supabase.js');
const { asCandidateTemplate } = await import('../lib/candidate-question-store.js');
const {
  CandidateQuestionsError,
  generateCandidateQuestions,
  spliceCandidateQuestions,
  templateFingerprint,
  variableSlots,
} = await import('../lib/candidate-questions.js');
const { updateRoleSchema } = await import('../schemas/roles.js');

type Q = {
  id: string;
  question: string;
  weight?: number;
  mandatory?: boolean;
  category?: 'introduction' | 'profile_relevance' | 'shift_fit' | 'stability' | 'compensation';
};

/** A role as the editor leaves it after moves: keys deliberately NOT in numeric order. */
const REORDERED: Q[] = [
  { id: 'q4', question: 'How do you feel about working nights regularly?', weight: 1, mandatory: true, category: 'introduction' },
  { id: 'q1', question: 'To start, could you tell me about yourself?', weight: 1, category: 'profile_relevance' },
  { id: 'custom-id', question: 'What is your current annual CTC?', weight: 2, mandatory: true, category: 'compensation' },
  { id: 'q7', question: 'How do you handle an unhappy customer?', weight: 1, category: 'profile_relevance' },
];

/** The same four questions in their original order and compartments. */
const ORIGINAL: Q[] = [
  { id: 'q1', question: 'To start, could you tell me about yourself?', weight: 1, category: 'profile_relevance' },
  { id: 'q4', question: 'How do you feel about working nights regularly?', weight: 1, mandatory: true, category: 'introduction' },
  { id: 'q7', question: 'How do you handle an unhappy customer?', weight: 1, category: 'profile_relevance' },
  { id: 'custom-id', question: 'What is your current annual CTC?', weight: 2, mandatory: true, category: 'compensation' },
];

describe('the fingerprint that retires per-candidate sets', () => {
  it('MOVES on a reorder alone — same ids, same text, same compartments', () => {
    const swapped = [ORIGINAL[1], ORIGINAL[0], ORIGINAL[2], ORIGINAL[3]];
    expect(templateFingerprint(swapped)).not.toBe(templateFingerprint(ORIGINAL));
  });

  it('MOVES on a compartment change alone — same order, same text', () => {
    const moved = ORIGINAL.map((q) => (q.id === 'q7' ? { ...q, category: 'stability' as const } : q));
    expect(templateFingerprint(moved)).not.toBe(templateFingerprint(ORIGINAL));
  });

  it('MOVES for every single adjacent swap of a realistic template', () => {
    // FNV over the canonical string is order-sensitive; prove it for each
    // pair a Move up / Move down press can produce, not just one lucky pair.
    const base = REORDERED;
    for (let i = 0; i < base.length - 1; i += 1) {
      const next = base.slice();
      [next[i], next[i + 1]] = [next[i + 1], next[i]];
      expect(templateFingerprint(next), `swap ${i}<->${i + 1}`).not.toBe(templateFingerprint(base));
    }
  });
});

describe('the stored-template projection keeps the call order', () => {
  it('asCandidateTemplate keeps order, ids, compartments, weight and [MUST ASK] with non-numeric key order', () => {
    const projected = asCandidateTemplate(REORDERED);
    expect(projected.map((q) => q.id)).toEqual(['q4', 'q1', 'custom-id', 'q7']);
    expect(projected.map((q) => q.category)).toEqual(['introduction', 'profile_relevance', 'compensation', 'profile_relevance']);
    expect(projected.map((q) => q.mandatory)).toEqual([true, undefined, true, undefined]);
    expect(projected.map((q) => q.weight)).toEqual([1, 1, 2, 1]);
  });
});

describe('the per-candidate generator with compartments the editor can now produce', () => {
  it('finds SPLIT variable compartments in template order', () => {
    expect(variableSlots(REORDERED)).toEqual({ profile_relevance: [1, 3], stability: [] });
  });

  it('splices into split slots one for one, without reordering, growing or shrinking the call', () => {
    const out = spliceCandidateQuestions(REORDERED, {
      profile_relevance: ['At Lumen Retail, what did you change first?', 'At Brightpath, how did you calm an upset buyer?'],
      stability: [],
    });
    expect(out.map((q) => q.id)).toEqual(REORDERED.map((q) => q.id));
    expect(out.map((q) => q.category)).toEqual(REORDERED.map((q) => q.category));
    expect(out[1].question).toBe('At Lumen Retail, what did you change first?');
    expect(out[3].question).toBe('At Brightpath, how did you calm an upset buyer?');
    expect(out[0].question).toBe(REORDERED[0].question);
    expect(out[2].question).toBe(REORDERED[2].question);
  });

  const resume = {
    current_role: 'Inside Sales Lead',
    recent_role: { title: 'Inside Sales Lead', employer: 'Lumen Retail', period: '2023-2026', highlights: ['Grew pipeline 40%'] },
    experience_years: 5,
    summary: 'Five years in inside sales.',
  };
  const allowAll = (qs: readonly string[]) => Promise.resolve([...qs]);

  it('refuses a template with NO variable compartment as a recorded reason (the call then runs the role template)', async () => {
    const fixedOnly = REORDERED.map((q) => ({ ...q, category: 'introduction' as const }));
    const infer = vi.fn();
    await expect(
      generateCandidateQuestions(
        { roleTitle: 'Advisor', jd: null, requiredSkills: [], template: fixedOnly, resume },
        { infer, judge: allowAll },
      ),
    ).rejects.toMatchObject({ name: 'CandidateQuestionsError', reason: 'no_variable_slots' });
    expect(infer).not.toHaveBeenCalled();
  });

  it('copes with a LARGE, interleaved variable compartment: same length, same order, never throws', async () => {
    const big: Q[] = Array.from({ length: 40 }, (_, i) => ({
      id: `k${(i * 7) % 40}`,
      question: `Placeholder question number ${i} about your work?`,
      weight: 1,
      category: i % 3 === 0 ? 'profile_relevance' : i % 3 === 1 ? 'compensation' : 'stability',
    }));
    const infer = vi.fn().mockResolvedValue({
      profile_relevance: ['At Lumen Retail, what was the hardest deal you closed?'],
      stability: [],
    });
    const result = await generateCandidateQuestions(
      { roleTitle: 'Advisor', jd: null, requiredSkills: [], template: big, resume },
      { infer, judge: allowAll },
    );
    expect(result.questions).toHaveLength(big.length);
    expect(result.questions.map((q) => q.id)).toEqual(big.map((q) => q.id));
    expect(result.questions.map((q) => q.category)).toEqual(big.map((q) => q.category));
    // The first relevance slot (index 0) took the one generated question.
    expect(result.questions[0].question).toBe('At Lumen Retail, what was the hardest deal you closed?');
    expect(result.fingerprint).toBe(templateFingerprint(big));
  });

  it('is an Error the job records, not a crash, for every refusal', () => {
    expect(new CandidateQuestionsError('x', 'no_variable_slots')).toBeInstanceOf(Error);
  });
});

describe('the role schema accepts any order and still refuses duplicate ids', () => {
  it('accepts a template in non-numeric key order with compartments interleaved', () => {
    const parsed = updateRoleSchema.safeParse({ screening_template: REORDERED });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.screening_template?.map((q) => q.id)).toEqual(['q4', 'q1', 'custom-id', 'q7']);
    }
  });

  it('refuses a duplicate id compared case-insensitively — what the editor now never sends', () => {
    const dup = [...REORDERED, { id: 'Q4', question: 'Anything else you would like to add?', weight: 1 }];
    expect(updateRoleSchema.safeParse({ screening_template: dup }).success).toBe(false);
  });
});

// ── The route: PUT stores the order as sent and retires stale sets ──────────

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = { Authorization: `Bearer ${JWT}` };
const ROLE = '11111111-1111-4111-8111-111111111111';
const OWNER = '00000000-0000-4000-8000-0000000000ff';

interface Call {
  table: string;
  op: 'select' | 'update' | 'delete';
  patch: Record<string, unknown> | null;
  negations: Array<[string, unknown]>;
}
let calls: Call[];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function chain(table: string): any {
  if (!['roles', 'candidate_screening_questions'].includes(table)) {
    throw new Error(`PGRST205: relation "screening_v2.${table}" does not exist`);
  }
  const call: Call = { table, op: 'select', patch: null, negations: [] };
  calls.push(call);
  const api = {
    update: (patch: Record<string, unknown>) => { call.op = 'update'; call.patch = patch; return api; },
    delete: () => { call.op = 'delete'; return api; },
    select: () => api,
    eq: () => api,
    neq: (c: string, v: unknown) => { call.negations.push([c, v]); return api; },
    single: () => Promise.resolve({ data: { id: ROLE, title: 'Advisor', screening_template: call.patch?.screening_template ?? [] }, error: null }),
    then: (resolve: (r: { error: null }) => void) => resolve({ error: null }),
  };
  return api;
}

function app() {
  const user: AuthUser = { id: OWNER, email: 'r@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: null };
  const a = express();
  a.use(express.json());
  a.use(createRequireAuth({ getUser: mockAuthGetUser(user, JWT) }));
  a.use('/api/roles', rolesRouter);
  a.use(finalErrorHandler);
  return a;
}

describe('PUT /api/roles/:id with a reordered template', () => {
  beforeEach(() => {
    calls = [];
    (supabase.from as ReturnType<typeof vi.fn>).mockImplementation(chain);
  });

  it('stores the array EXACTLY in the order sent, ids and compartments with it', async () => {
    const res = await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ screening_template: REORDERED });
    expect(res.status).toBe(200);
    const write = calls.find((c) => c.table === 'roles' && c.op === 'update');
    const stored = write?.patch?.screening_template as Q[];
    expect(stored.map((q) => q.id)).toEqual(['q4', 'q1', 'custom-id', 'q7']);
    expect(stored.map((q) => q.category)).toEqual(['introduction', 'profile_relevance', 'compensation', 'profile_relevance']);
    expect(stored.map((q) => q.mandatory)).toEqual([true, undefined, true, undefined]);
  });

  it('retires per-candidate sets built around ANY other order: the kept hash is the new order\'s', async () => {
    const send = async (template: Q[]) => {
      calls = [];
      await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ screening_template: template });
      const purge = calls.find((c) => c.table === 'candidate_screening_questions');
      expect(purge?.op).toBe('delete');
      return purge?.negations[0]?.[1];
    };
    const kept = await send(REORDERED);
    expect(kept).toBe(templateFingerprint(asCandidateTemplate(REORDERED)));
    // A set generated around the ORIGINAL order carries a different hash, so
    // `neq(template_hash, kept)` deletes it and the next call runs the
    // recruiter's new order from the role template.
    expect(kept).not.toBe(templateFingerprint(asCandidateTemplate(ORIGINAL)));
  });
});
