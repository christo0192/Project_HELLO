/**
 * Invented fixtures for the review core's tests. No real names, numbers or addresses. Not a test file.
 */

import { buildPacket, type BuiltPacket, type ReviewPacketInput } from '../packet.js';

export const BOUNDARY = 'abcdef0123456789abcdef0123456789';

const rubric = { 1: 'Poor: hard to follow.', 2: 'Average: frequent slips.', 3: 'Good: clear and on the question.', 4: 'Excellent: very clear with specifics.' };

export function metric(key: string, weightBps: number, order: number, level: number | null, extra: Record<string, unknown> = {}): ReviewPacketInput['assessment']['metrics'][number] {
  return {
    configMetricId: `cfg-${key}`,
    key,
    name: key.replace(/_/g, ' '),
    instruction: `Assess ${key.replace(/_/g, ' ')} from the call.`,
    rubric,
    weightBps,
    displayOrder: order,
    level: level as 1 | 2 | 3 | 4 | null,
    evidenceStatus: level === null ? 'insufficient_evidence' : 'scored',
    rationale: `The scorer's reason for ${key}.`,
    evidenceRefs: [`ref for ${key}`],
    ...extra,
  } as ReviewPacketInput['assessment']['metrics'][number];
}

export const TURN_TEXTS = [
  ['bot', 'Hello, this call may be recorded for hiring. Is it fine to continue?', true],
  ['candidate', 'Yes please go ahead with the call', true],
  ['bot', 'What is your notice period and when could you join?', false],
  ['candidate', 'I can join in fifteen days after my notice period ends', false],
  ['bot', 'What pay are you expecting and is it negotiable?', false],
  ['candidate', 'My current pay is six lakhs and I am open to negotiate on this', false],
  ['bot', 'Are you fine with night shifts?', false],
  ['candidate', 'Night shifts are fine with me, I have done them before', false],
  ['bot', 'Tell me about your domain experience.', false],
  ['candidate', 'I worked two years at an edtech company handling admissions counselling', false],
  ['bot', 'Are you interested in this role?', false],
  ['candidate', 'Yes I am interested in this role very much', false],
] as const;

export function baseInput(over: Partial<ReviewPacketInput> = {}): ReviewPacketInput {
  return {
    assessment: {
      recommendation: 'hold',
      overall: 55,
      scoringStatus: 'complete',
      partial: false,
      evidenceAnswered: 5,
      evidencePlanned: 5,
      scoreScaleMax: 4,
      metrics: [
        metric('communication', 4000, 0, 3),
        metric('compensation_fit', 2000, 1, 2),
        metric('profile_relevance', 2000, 2, 2),
        metric('shift_fitment', 2000, 3, 3),
      ],
    },
    resume: { summary: 'Admissions counsellor with two years in education.', currentRole: 'Counsellor', experienceYears: 2, skills: ['counselling', 'crm'], roles: [], careerHighlights: [], education: [], certifications: [] },
    questions: [{ question: 'What is your notice period?', mandatory: true }, { question: 'Are you fine with night shifts?' }],
    session: { status: 'completed', channel: 'phone', legs: 1 },
    turns: TURN_TEXTS.map(([speaker, text, isConsent], i) => ({
      speaker: speaker as 'bot' | 'candidate',
      text,
      isConsent,
      startOffsetSec: speaker === 'candidate' ? 10 + i * 12 : null,
    })),
    criteria: [{ key: 'notice_ready_to_join', label: 'Ready to join (notice period)' }, { key: 'night_shift_ok', label: 'Okay with night shifts' }],
    ...over,
  };
}

export function packetOf(over: Partial<ReviewPacketInput> = {}): BuiltPacket {
  const r = buildPacket(baseInput(over), { boundary: BOUNDARY });
  if (!r.ok) throw new Error(`fixture packet failed: ${r.code} ${r.path ?? ''}`);
  return r;
}

/** A reviewer output that quotes real candidate turns of `baseInput`. Turn numbers: T4 notice, T6 pay, T8 night, T10 domain. */
export function goodOutput(): {
  metrics: Array<{ key: string; level: number | null; finding: string; evidence: Array<{ turn: number; quote: string }> }>;
  criteria: Array<{ key: string; result: 'meets' | 'does_not_meet' | 'answered' | 'unclear' | 'not_asked'; finding: string; evidence: Array<{ turn: number; quote: string }> }>;
  cannot_judge: null;
  summary: string;
  injection_seen: boolean;
} {
  return {
    metrics: [
      { key: 'communication', level: 3, finding: 'Clear and on the question.', evidence: [{ turn: 4, quote: 'join in fifteen days' }, { turn: 8, quote: 'Night shifts are fine' }] },
      { key: 'compensation_fit', level: 2, finding: 'Open to negotiate.', evidence: [{ turn: 6, quote: 'open to negotiate' }] },
      { key: 'profile_relevance', level: 2, finding: 'Edtech experience.', evidence: [{ turn: 10, quote: 'edtech company' }] },
      { key: 'shift_fitment', level: 3, finding: 'Fine with nights.', evidence: [{ turn: 8, quote: 'done them before' }] },
    ],
    criteria: [
      { key: 'notice_ready_to_join', result: 'meets', finding: 'Fifteen days.', evidence: [{ turn: 4, quote: 'fifteen days' }] },
      { key: 'night_shift_ok', result: 'meets', finding: 'Fine with nights.', evidence: [{ turn: 8, quote: 'Night shifts are fine' }] },
    ],
    cannot_judge: null,
    summary: 'A clear candidate who can join soon and accepts night shifts.',
    injection_seen: false,
  };
}
