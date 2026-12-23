/**
 * Bot knowledge (M057) test data: invented jobs, items and an overview in the API's shapes, and an
 * error like the API client's (status, code, parsed body).
 */
import type { KnowledgeItem, KnowledgeOverview } from '../lib/bot-knowledge-types';

export const JOB_A = '00000000-0000-4000-8000-00000000000a';
export const JOB_B = '00000000-0000-4000-8000-00000000000b';

export type ArmedOverview = Extract<KnowledgeOverview, { armed: true }>;

export function makeOverview(over: Partial<ArmedOverview> = {}): ArmedOverview {
  return {
    armed: true,
    deployed: true,
    role: 'admin',
    settings: { enabled: true, pay_allowed: false, website: null, ta_access: false, version: 3, updated_at: '2026-12-22T10:00:00.000Z', updated_by_name: 'Sample Admin' },
    counts: { draft: 1, live: 2, live_with_changes: 0, archived: 0 },
    jobs: [
      { id: JOB_A, name: 'Inside Sales Associate', status: 'active' },
      { id: JOB_B, name: 'Business Development Associate', status: 'active' },
    ],
    pools: [],
    limits: { max_items: 40, max_chars: 8000, body_max: 1200, pay_body_max: 400, question_max: 300 },
    open_questions: 0,
    ...over,
  };
}

let n = 0;
export function makeItem(over: Partial<KnowledgeItem> = {}): KnowledgeItem {
  n += 1;
  return {
    id: `00000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`,
    bot: 'christy',
    job_mapping_id: JOB_A,
    job_title: 'Inside Sales Associate',
    heading: 'timings',
    kind: 'note',
    question: null,
    body: 'The working day is 10 am to 7 pm.',
    status: 'draft',
    version: 1,
    live: null,
    has_changes: false,
    needs_admin: false,
    source_question_id: null,
    created_at: '2026-12-22T09:00:00.000Z',
    updated_at: '2026-12-22T09:00:00.000Z',
    updated_by_name: 'Sample Admin',
    ...over,
  };
}

/** An error shaped like `ApiError` (status, code, the parsed body). */
export function apiError(status: number, body: Record<string, unknown> = {}): Error {
  const code = typeof body.error === 'string' ? body.error : null;
  return Object.assign(new Error(code ?? String(status)), { name: 'ApiError', status, code, body });
}
