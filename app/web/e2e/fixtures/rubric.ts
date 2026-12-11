/**
 * The rubric filter's e2e cohort (0183): made-up candidates on the "Senior Backend Engineer" job, each
 * with the per-metric ratings the list API would send for its latest phone scorecard. The base fixture
 * scores only two of that job's candidates on the four-level rubric, too few to filter.
 *
 * One candidate ("Noor Siddiqui") sits on the backend job but was scored on the DATA agent's rubric,
 * which shares the `communication_clarity` and `problem_solving` keys: it must never match a backend
 * metric. Every name and address here is made up.
 */
import type { Candidate, CandidateRubric } from '../../src/types';
import type { Dataset } from './data';

type Rec = 'advance' | 'hold' | 'reject';
type Level = 1 | 2 | 3 | 4;

/** [name, recommendation, score, status, communication_clarity, technical_depth, problem_solving, role_motivation, ownership] */
const COHORT: Array<[string, Rec, number, string, Level, Level, Level, Level, Level | null]> = [
  ['Priya Raman', 'advance', 84, 'screened', 4, 4, 3, 3, 4],
  ['Tomás Silva', 'advance', 77, 'screened', 3, 3, 3, 2, 3],
  ['Aisha Khan', 'advance', 88, 'advanced', 4, 4, 4, 3, 3],
  ['Daniel Brooks', 'hold', 58, 'screened', 2, 3, 2, 2, null],
  ['Kavya Nair', 'advance', 71, 'screened', 3, 4, 2, 3, 3],
  ['Omar Haddad', 'reject', 38, 'rejected', 1, 2, 1, 2, 1],
  ['Lena Fischer', 'advance', 95, 'advanced', 4, 4, 4, 4, 4],
  ['Arjun Mehta', 'advance', 80, 'screened', 2, 4, 3, 3, 2],
];

export const RUBRIC_COHORT_NAMES = [...COHORT.map((c) => c[0]), 'Noor Siddiqui'];

const email = (name: string) =>
  `${name.toLowerCase().normalize('NFD').replace(/[^a-z ]/g, '').replace(' ', '.')}@example.com`;

/** Adds the cohort to the dataset (newest first, so it fills page 1). Returns the backend and data role ids. */
export function addRubricCohort(db: Dataset): { backendRoleId: string; dataRoleId: string } {
  const backend = db.roles.find((r) => r.agent_name === 'Asha · backend screens')!;
  const data = db.roles.find((r) => r.agent_name === 'Meera · analytics')!;
  const template = db.candidates.find((c) => c.role_id === backend.id)!;
  const keys = ['communication_clarity', 'technical_depth', 'problem_solving', 'role_motivation', 'ownership'];
  const rows: Candidate[] = COHORT.map(([name, rec, score, status, ...levels], i) => {
    const scores: CandidateRubric['scores'] = {};
    keys.forEach((key, k) => { scores[key] = levels[k] ?? null; });
    return {
      ...template,
      id: `9f000000-0000-4000-8000-0000000000${10 + i}`,
      name,
      email: email(name),
      status,
      latest_recommendation: rec,
      latest_score: score,
      created_at: new Date(Date.now() - (i + 1) * 3_600_000).toISOString(),
      rubric: { role_id: backend.id, scores },
    };
  });
  rows.push({
    ...template,
    id: '9f000000-0000-4000-8000-000000000099',
    name: 'Noor Siddiqui',
    email: email('Noor Siddiqui'),
    status: 'screened',
    latest_recommendation: 'advance',
    latest_score: 90,
    created_at: new Date(Date.now() - 30 * 60_000).toISOString(),
    rubric: { role_id: data.id, scores: { communication_clarity: 4, problem_solving: 4, english_proficiency: 4, role_motivation: 4 } },
  });
  db.candidates.unshift(...rows);
  return { backendRoleId: backend.id, dataRoleId: data.id };
}
