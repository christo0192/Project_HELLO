/**
 * Static guarantees for migration 0150 (owner decision 2026-12-01): a new
 * communication instruction and 1-4 rubric for every role, new calls only.
 *
 * The behavioural cases (library updated and bumped once, one max+1 version
 * per role carrying communication, every other metric byte-identical, old
 * versions / assessments / roles without communication untouched, idempotent,
 * a re-apply never undoes a later recruiter save) run against real Postgres in
 * scripts/test-scorecard-communication.sh. These checks keep the TEXT honest:
 *
 *   - it passes the API's own validators (instruction <= 1000 chars, four
 *     rubric levels of <= 500 chars), so a recruiter can re-save it unchanged;
 *   - it states every rule the owner approved, in plain words;
 *   - it is channel-neutral and never leans on a level label (the labels
 *     Poor / Average / Good / Excellent are unchanged and out of scope);
 *   - the migration never edits an immutable row, an assessment or a weight.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCORE_LABELS, type RoleScorecardMetric } from '../lib/scorecards/contracts.js';
import { validateRoleMetrics, validateRubric } from '../lib/scorecards/domain.js';
import { buildScorecardPrompt } from '../lib/scorecards/prompt.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const sql = readFileSync(path.join(migrations, '0150_scorecard_communication_rubric.sql'), 'utf8').replace(/\r\n/g, '\n');

/** The SQL string literals between two markers, '' unescaped and concatenated. */
function literals(from: string, to: string): string[] {
  const start = sql.indexOf(from);
  const end = sql.indexOf(to, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return [...sql.slice(start + from.length, end).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
}

const instruction = literals('v_instruction constant text :=', ';\n  v_rubric').join('');
const rubricParts = literals('v_rubric constant jsonb := jsonb_build_object(', ');\n  v_marker');
const rubric = Object.fromEntries(
  Array.from({ length: rubricParts.length / 2 }, (_, i) => [rubricParts[2 * i], rubricParts[2 * i + 1]]),
) as Record<string, string>;

describe('0150 communication text', () => {
  it('passes the API validators a recruiter save applies', () => {
    expect(Object.keys(rubric)).toEqual(['1', '2', '3', '4']);
    expect(() => validateRubric(rubric)).not.toThrow();
    const metric: RoleScorecardMetric = { id: 'm1', libraryMetricId: 'l1', key: 'communication', name: 'Communication',
      instruction, rubric: validateRubric(rubric), weightBps: 10000, displayOrder: 0 };
    expect(() => validateRoleMetrics([metric])).not.toThrow();
    expect(instruction.length).toBeLessThanOrEqual(1000);
    for (const level of Object.values(rubric)) expect(level.length).toBeLessThanOrEqual(500);
  });

  it('states every owner-approved rule in plain words', () => {
    expect(instruction).toContain('clarity, grammar and fluency, staying on the question, structure, and professional manner');
    expect(instruction).toContain('Do not penalise accent.');
    expect(instruction).toContain('The amount of speech does not count: a short, direct answer to a closed question is a good answer, and length earns nothing.');
    expect(instruction).toContain('The text is machine speech-to-text');
    for (const noise of ['mis-heard or misspelt words', 'odd fragments', 'fillers', '"hello?" line checks', 'requests to repeat',
      'repetition or cut-offs caused by the interviewer or the line']) expect(instruction).toContain(noise);
    expect(instruction).toContain("are not the candidate's communication faults");
    expect(instruction).toContain('Count poor grammar only as a pattern across several answers, never from one garbled phrase.');
    // Round 2 (owner, 2026-12-01): scored only on real answers to several questions; a lone
    // sentence, refusal or withdrawal is not scored. Brief answers to many questions still count.
    expect(instruction).toContain('Score communication only when the candidate gave substantive answers to at least three screening questions; brief answers count.');
    expect(instruction).toContain('A single sentence, a refusal to take part, a withdrawal such as "not interested", a callback request, a dropped line or greetings alone are insufficient evidence, never a score.');
    expect(instruction.endsWith('never a score.')).toBe(true);
  });

  it('keeps the owner-approved meaning of each level', () => {
    expect(rubric['4']).toMatch(/^Very clear, well organised and articulate/);
    expect(rubric['4']).toContain('specifics');
    expect(rubric['3']).toContain('Speaks clearly in decent English');
    expect(rubric['3']).toContain('on the question and easy to follow');
    expect(rubric['3']).toContain('Minor slips are fine.');
    expect(rubric['2']).toMatch(/^Understandable, but with frequent grammar errors/);
    expect(rubric['2']).toMatch(/unclear, rambling or off the question/);
    expect(rubric['1']).toMatch(/^Very poor grammar or broken sentences throughout/);
    expect(rubric['1']).toContain('hard to follow');
  });

  it('is channel-neutral and does not depend on a level label', () => {
    const all = [instruction, ...Object.values(rubric)].join(' ');
    expect(instruction).toContain('in the recorded conversation');
    expect(all).not.toMatch(/\bphone\b|\bscreening call\b|\bbrowser\b/i);
    expect(all).not.toMatch(/\b(Poor|Average|Good|Excellent)\b/);
    expect(all).not.toMatch(/\bmedian\b|\bword count\b|\bnumber of words\b/i);
  });

  it('renders under the unchanged labels in the scorer prompt', () => {
    expect(SCORE_LABELS).toEqual({ 1: 'Poor', 2: 'Average', 3: 'Good', 4: 'Excellent' });
    const prompt = buildScorecardPrompt({
      metrics: [{ id: 'm1', libraryMetricId: 'l1', key: 'communication', name: 'Communication', instruction,
        rubric: validateRubric(rubric), weightBps: 10000, displayOrder: 0 }],
      roleTitle: 'Role', candidateName: null, transcript: [],
    });
    expect(prompt).toContain(`  What to assess: ${instruction}`);
    for (const level of [1, 2, 3, 4] as const) {
      expect(prompt).toContain(`    ${level} (${SCORE_LABELS[level]}): ${rubric[String(level)]}`);
    }
  });
});

describe('0150 migration shape', () => {
  const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

  it('never edits an immutable configuration row, an assessment, a weight or a label', () => {
    expect(code).not.toMatch(/update\s+screening_v2\.role_scorecard_version_metrics/i);
    expect(code).not.toMatch(/update\s+screening_v2\.role_scorecard_versions/i);
    expect(code).not.toMatch(/\bdelete\s+from\b/i);
    expect(code).not.toMatch(/screening_v2\.assessments/i);
    expect(code).not.toMatch(/alter\s+table|drop\s+|create\s+or\s+replace/i);
    // Weight and order are copied verbatim; only communication's text changes.
    expect(code).toContain('m.weight_bps, m.display_order');
    expect(code).toContain("case when m.metric_key = 'communication' then v_instruction else m.instruction end");
    expect(code).toContain("case when m.metric_key = 'communication' then v_rubric else m.rubric end");
  });

  it('creates max+1 marker versions, copies every metric in one statement, then repoints only while newest', () => {
    expect(code).toContain("v_marker constant text := '|communication-rubric-2026-12-01';");
    expect(code).toMatch(/select max\(v2\.version\) from screening_v2\.role_scorecard_versions v2 where v2\.role_id = r\.id\) \+ 1/);
    expect(code.match(/insert into screening_v2\.role_scorecard_version_metrics/g)).toHaveLength(1);
    expect(code).toContain('join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = r.active_scorecard_version_id');
    expect(code).toContain("and nv.version = (select max(v3.version) from screening_v2.role_scorecard_versions v3 where v3.role_id = r.id)");
    expect(code).toContain("m.metric_key = 'communication'");
  });

  it('is idempotent by construction (text-differs guard, one marker version, empty-version copy, distinct repoint)', () => {
    expect(code).toMatch(/where key = 'communication'\s+and \(default_instruction is distinct from v_instruction or rubric is distinct from v_rubric\)/);
    expect(code).toMatch(/and not exists \(\s+select 1 from screening_v2\.role_scorecard_versions nv/);
    expect(code).toMatch(/and not exists \(\s+select 1 from screening_v2\.role_scorecard_version_metrics existing/);
    expect(code).toContain('and r.active_scorecard_version_id is distinct from nv.id;');
    expect(code).toContain('version = version + 1');
  });
});
