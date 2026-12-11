/**
 * The rubric filter's e2e cohort (0183): made-up candidates on the "Senior Backend Engineer" job, each
 * with the per-metric ratings the list API would send for its latest phone scorecard (a level and the
 * fingerprint of the metric definition it was scored under). The base fixture scores only two of that
 * job's candidates on the four-level rubric, too few to filter.
 *
 * Two candidates must never match a backend tick:
 *   * "Noor Siddiqui" sits on the backend job but was scored on the DATA agent's rubric, which shares
 *     the `communication_clarity` and `problem_solving` keys;
 *   * "Ines Moreau" was scored on the backend agent's rubric, but under an EARLIER definition of
 *     Communication clarity (an older rubric text): that rating is not counted, and the panel says so.
 * Every name and address here is made up.
 */
import type { Candidate, CandidateRubric, ScorecardRubric } from '../../src/types';
import type { Dataset } from './data';

/**
 * The fixture's stand-in for screening_v2.rubric_metric_def: 12 hex digits from the normalised
 * instruction and the rubric text (FNV-1a, 48 bits). Equal definitions give equal values.
 */
export function fixtureDef(instruction: string, rubric: ScorecardRubric | Record<string, string>): string {
  const levels = [1, 2, 3, 4].map((l) => (rubric as Record<string, string>)[l]);
  const text = `${instruction.trim().replace(/\s+/g, ' ')}\n${JSON.stringify(levels)}`;
  let hash = 0xcbf29ce484222325n;
  for (const ch of new TextEncoder().encode(text)) {
    hash ^= BigInt(ch);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return (hash & 0xffffffffffffn).toString(16).padStart(12, '0');
}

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

export const RUBRIC_COHORT_NAMES = [...COHORT.map((c) => c[0]), 'Noor Siddiqui', 'Ines Moreau'];

const email = (name: string) =>
  `${name.toLowerCase().normalize('NFD').replace(/[^a-z ]/g, '').replace(' ', '.')}@example.com`;

/** Adds the cohort to the dataset (newest first, so it fills page 1). Returns the backend and data role ids. */
export function addRubricCohort(db: Dataset): { backendRoleId: string; dataRoleId: string } {
  const backend = db.roles.find((r) => r.agent_name === 'Asha · backend screens')!;
  const data = db.roles.find((r) => r.agent_name === 'Meera · analytics')!;
  const card = db.roleScorecards[backend.id]!;
  const dataCard = db.roleScorecards[data.id]!;
  const defOf = (metrics: typeof card.metrics, key: string) => {
    const m = metrics.find((x) => x.key === key)!;
    return fixtureDef(m.instruction, m.rubric);
  };
  const template = db.candidates.find((c) => c.role_id === backend.id)!;
  const keys = ['communication_clarity', 'technical_depth', 'problem_solving', 'role_motivation', 'ownership'];
  const rows: Candidate[] = COHORT.map(([name, rec, score, status, ...levels], i) => {
    const ratings: CandidateRubric['ratings'] = {};
    keys.forEach((key, k) => { ratings[key] = [levels[k] ?? null, defOf(card.metrics, key)]; });
    return {
      ...template,
      id: `9f000000-0000-4000-8000-0000000000${10 + i}`,
      name,
      email: email(name),
      status,
      latest_recommendation: rec,
      latest_score: score,
      created_at: new Date(Date.now() - (i + 1) * 3_600_000).toISOString(),
      rubric: { role_id: backend.id, ratings },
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
    rubric: {
      role_id: data.id,
      ratings: Object.fromEntries(dataCard.metrics.map((m) => [m.key, [4, fixtureDef(m.instruction, m.rubric)]])) as CandidateRubric['ratings'],
    },
  });
  // Scored on the backend rubric, but Communication clarity under an earlier wording of its rubric.
  const clarity = card.metrics.find((m) => m.key === 'communication_clarity')!;
  const earlier = fixtureDef(clarity.instruction, { ...clarity.rubric, 3: 'An earlier wording of level three' });
  rows.push({
    ...template,
    id: '9f000000-0000-4000-8000-000000000098',
    name: 'Ines Moreau',
    email: email('Ines Moreau'),
    status: 'screened',
    latest_recommendation: 'advance',
    latest_score: 92,
    created_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    rubric: {
      role_id: backend.id,
      ratings: Object.fromEntries(
        keys.map((key) => [key, [4, key === 'communication_clarity' ? earlier : defOf(card.metrics, key)]]),
      ) as CandidateRubric['ratings'],
    },
  });
  db.candidates.unshift(...rows);
  return { backendRoleId: backend.id, dataRoleId: data.id };
}
