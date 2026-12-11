/**
 * M045 S9 trigger coverage and the shape of migration 0188.
 *
 * The set of tables that need a dirty trigger is DERIVED FROM THE CODE, not from the design: every
 * `.from('<table>')` and every embedded resource in a select of the list enrichment
 * (lib/candidate-list-enrichment.ts), the refresher's reads (lib/candidate-facts/compute.ts) and the
 * phone progress and review marks reads they call. Every such table must carry dirty triggers in
 * 0188 whose UPDATE clause watches every column the code reads, and must be part of the source stamp
 * the drift check compares. A new table read by the list, or a new column, fails this test until the
 * migration covers it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PHONE_PROGRESS_SELECT } from '../lib/candidate-phone-progress.js';
import { FACTS_CANDIDATE_COLUMNS } from '../lib/candidate-facts/compute.js';
import { PHONE_REVIEW_MARKS } from '../lib/review-marks.js';

const SRC = fileURLToPath(new URL('../', import.meta.url));
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0188_candidate_list_facts.sql';
const SQL = readFileSync(path.join(MIGRATIONS, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE_SQL = SQL.replace(/--[^\n]*/g, '');
const read = (rel: string): string => readFileSync(path.join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const READERS = [
  'lib/candidate-list-enrichment.ts',
  'lib/candidate-facts/compute.ts',
  'lib/candidate-phone-progress.ts',
  'lib/review-marks.ts',
];

/** Joined at query time, never stored, so it carries no trigger. */
const READ_AT_QUERY_TIME = new Set(['ashby_job_mappings']);

function tablesReadByTheList(): Set<string> {
  const tables = new Set<string>();
  for (const file of READERS) {
    const code = read(file);
    for (const m of code.matchAll(/\.from\(\s*'([a-z_]+)'\s*\)/g)) tables.add(m[1]);
    // Embedded resources inside a select string: `.select('..., ashby_resume_ingestions ( state )')`.
    for (const lit of code.matchAll(/\.select\(\s*'([^']*)'/g)) {
      for (const e of lit[1].matchAll(/([a-z_]+)\s*\(/g)) tables.add(e[1]);
    }
  }
  // The constants the reads go through.
  for (const e of PHONE_PROGRESS_SELECT.matchAll(/([a-z_]+)\s*\(/g)) tables.add(e[1]);
  if (read('lib/review-marks.ts').includes('db.from(table)')) tables.add(PHONE_REVIEW_MARKS);
  return tables;
}

/** The column tuple of a table's UPDATE dirty trigger (`when ((old.a, old.b) is distinct from ...)`). */
function watchedColumns(table: string): Set<string> {
  const at = CODE_SQL.indexOf(`create trigger trg_candidate_list_dirty_upd\n  after update on screening_v2.${table}\n`);
  expect(at, `${table} has no UPDATE dirty trigger`).toBeGreaterThan(-1);
  const clause = CODE_SQL.slice(at, CODE_SQL.indexOf('execute function', at));
  return new Set([...clause.matchAll(/\bold\.([a-z_]+)/g)].map((m) => m[1]));
}

const cols = (list: string): string[] => list.split(',').map((c) => c.trim()).filter(Boolean);
const topLevel = (select: string): string[] => cols(select.replace(/[a-z_]+\s*\([^)]*\)/g, ''));
const embedded = (select: string, name: string): string[] => cols(new RegExp(`${name}\\s*\\(([^)]*)\\)`).exec(select)?.[1] ?? '');

describe('every table the list enrichment reads has a dirty trigger', () => {
  const tables = tablesReadByTheList();

  it('the set derived from the code is the expected one (a new table fails here first)', () => {
    expect([...tables].sort()).toEqual([
      'ashby_application_links', 'ashby_job_mappings', 'ashby_resume_ingestions', 'assessments', 'call_sessions',
      'candidates', 'phone_call_attempts', 'phone_engagements', 'phone_review_marks',
    ]);
  });

  for (const table of ['ashby_application_links', 'ashby_resume_ingestions', 'assessments', 'call_sessions', 'candidates',
    'phone_call_attempts', 'phone_engagements', 'phone_review_marks']) {
    it(`${table}: triggers on the events that can change a fact, and part of the source stamp`, () => {
      expect(tables.has(table)).toBe(true);
      const events = [...CODE_SQL.matchAll(new RegExp(`create trigger trg_candidate_list_dirty_(ins|upd|del)\\n  after (insert|update|delete) on screening_v2\\.${table}\\n`, 'g'))]
        .map((m) => `${m[1]}:${m[2]}`).sort();
      const expected = table === 'call_sessions' ? ['upd:update']
        : table === 'candidates' ? ['ins:insert', 'upd:update']
          : ['del:delete', 'ins:insert', 'upd:update'];
      expect(events).toEqual(expected);
      const stamp = CODE_SQL.slice(CODE_SQL.indexOf('function screening_v2.candidate_list_source_stamps'), CODE_SQL.indexOf('function screening_v2.candidate_list_claim_dirty'));
      expect(stamp, `${table} is not in the stamp`).toContain(`screening_v2.${table}`);
    });
  }

  it('no table the list reads is left out except the one joined at query time', () => {
    for (const t of tables) {
      if (READ_AT_QUERY_TIME.has(t)) {
        expect(CODE_SQL).not.toMatch(new RegExp(`on screening_v2\\.${t}\\b`));
      } else {
        expect(CODE_SQL, t).toMatch(new RegExp(`after update on screening_v2\\.${t}\\n`));
      }
    }
  });
});

describe('each UPDATE trigger watches every column the code reads', () => {
  const enrichment = read('lib/candidate-list-enrichment.ts');
  const assessmentSelect = /from\('assessments'\)\s*\.select\('([^']+)'\)/.exec(enrichment)?.[1] ?? '';
  const linkSelect = /from\('ashby_application_links'\)\s*\.select\('([^']+)'\)/.exec(enrichment)?.[1] ?? '';
  const marksSelect = /readByIds\(db, PHONE_REVIEW_MARKS, 'session_id', '([^']+)'/.exec(read('lib/review-marks.ts'))?.[1] ?? '';

  it('found the selects it checks', () => {
    for (const s of [assessmentSelect, linkSelect, marksSelect]) expect(s.length).toBeGreaterThan(5);
  });

  const cases: Array<[string, string[]]> = [
    ['candidates', cols(FACTS_CANDIDATE_COLUMNS).filter((c) => c !== 'id')],
    ['assessments', cols(assessmentSelect)],
    ['ashby_application_links', [...topLevel(linkSelect), 'provider']],
    ['ashby_resume_ingestions', [...embedded(linkSelect, 'ashby_resume_ingestions'), 'application_link_id']],
    ['phone_engagements', topLevel(PHONE_PROGRESS_SELECT)],
    ['phone_call_attempts', [...embedded(PHONE_PROGRESS_SELECT, 'phone_call_attempts'), 'engagement_id']],
    ['phone_review_marks', [...cols(marksSelect), 'candidate_id']],
    ['call_sessions', ['interview_round_id', 'candidate_id']],
  ];
  for (const [table, columns] of cases) {
    it(`${table}: ${columns.join(', ')}`, () => {
      const watched = watchedColumns(table);
      for (const c of columns) expect(watched.has(c), `${table}.${c} is read by the list but not watched`).toBe(true);
    });
  }

  it('the R1 exclusion reads call_sessions.interview_round_id, the column its trigger watches', () => {
    expect(enrichment).toMatch(/from\('call_sessions'\)\s*\.select\('id'\)\s*\.not\('interview_round_id', 'is', null\)/);
  });
});

describe('0188 shape', () => {
  it('is the only 0188 migration', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0188_'))).toEqual([FILE]);
  });

  it('starts with a local lock timeout and ends with the one PostgREST reload', () => {
    expect(CODE_SQL.trimStart().startsWith("set local lock_timeout = '5s';")).toBe(true);
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
    expect(SQL.match(/notify pgrst/g)).toHaveLength(1);
  });

  it('creates exactly the three tables, and none holds a personal column', () => {
    const tables = [...CODE_SQL.matchAll(/create table if not exists screening_v2\.([a-z_]+) \(([\s\S]*?)\n\);/g)];
    expect(tables.map((t) => t[1])).toEqual(['candidate_list_facts', 'candidate_list_dirty', 'candidate_list_cube']);
    for (const [, , body] of tables) {
      expect(body).not.toMatch(/\b(name|email|phone_e164|phone_raw|skills|parsed|summary|transcript|text)\b\s+text/);
    }
  });

  it('turns on row level security and revokes everything from public, anon and authenticated', () => {
    for (const t of ['candidate_list_facts', 'candidate_list_dirty', 'candidate_list_cube']) {
      expect(CODE_SQL).toContain(`alter table screening_v2.${t} enable row level security;`);
      expect(CODE_SQL).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated, service_role;`);
      expect(CODE_SQL).toContain(`grant select on screening_v2.${t} to service_role;`);
    }
    expect(CODE_SQL).not.toMatch(/grant (insert|update|delete|all)[^;]*candidate_list_/);
    expect(CODE_SQL).not.toMatch(/create policy/);
  });

  it('every function runs as its owner with a pinned search_path, and is revoked from public', () => {
    const fns = [...CODE_SQL.matchAll(/create or replace function screening_v2\.([a-z_]+)\(/g)].map((m) => m[1]);
    expect(fns.length).toBeGreaterThanOrEqual(12);
    for (const fn of fns) {
      expect(CODE_SQL, fn).toMatch(new RegExp(`revoke all on function screening_v2\\.${fn}\\([^)]*\\) from public, anon, authenticated`));
    }
    const definers = CODE_SQL.split('security definer').length - 1;
    const pinned = CODE_SQL.split("set search_path = pg_catalog, screening_v2").length - 1;
    expect(pinned).toBe(definers);
  });

  it('the trigger body catches its own error and warns with codes only', () => {
    const start = SQL.indexOf('function screening_v2.candidate_list_dirty_trigger()');
    const end = SQL.indexOf('-- candidates: a new candidate');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = SQL.slice(start, end);
    expect(body).toContain('exception when others then');
    expect(body).toContain("raise warning 'candidate_list_dirty_failed table=% sqlstate=%', tg_table_name, sqlstate;");
    expect(body).toContain('return null;');
  });

  it('marks are append-only with no unique key on the candidate (a mark never waits on another)', () => {
    const dirty = /create table if not exists screening_v2\.candidate_list_dirty \(([\s\S]*?)\n\);/.exec(CODE_SQL)![1];
    expect(dirty).not.toMatch(/unique|references/);
    expect(CODE_SQL).not.toMatch(/on conflict[^;]*candidate_list_dirty|candidate_list_dirty[^;]*on conflict/);
  });

  it('backfills every existing candidate', () => {
    expect(CODE_SQL).toMatch(/\nselect screening_v2\.candidate_list_mark_all_dirty\(\);\n/);
  });
});
