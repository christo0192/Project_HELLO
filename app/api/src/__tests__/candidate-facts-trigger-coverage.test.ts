/**
 * M045 S9 trigger coverage and the shape of migrations 0188 and 0189.
 *
 * The set of tables whose changes must mark a candidate dirty is DERIVED FROM THE CODE, not from the
 * design: every `.from('<table>')` and every embedded resource in a select of the list enrichment
 * (lib/candidate-list-enrichment.ts), the refresher's reads (lib/candidate-facts/compute.ts) and the
 * phone progress and review marks reads they call. Each such table is covered in ONE of two ways, and
 * is part of the source stamp the drift check compares:
 *   - a dirty trigger in 0188 whose UPDATE clause watches every value the code derives a fact from;
 *   - phone_review_marks only: NO trigger (0171: nothing may stand in the way of writing or erasing a
 *     mark), and an explicit mark at the write site: every handler that writes the table calls
 *     markCandidateFactsDirty at least once per write, and no other source file writes it.
 * A new table read by the list, a new column, or a new write site of the review marks fails this test
 * until it is covered.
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
const SEARCH_FILE = '0189_candidate_list_search.sql';
const SEARCH_SQL = readFileSync(path.join(MIGRATIONS, SEARCH_FILE), 'utf8').replace(/\r\n/g, '\n');
const read = (rel: string): string => readFileSync(path.join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const READERS = [
  'lib/candidate-list-enrichment.ts',
  'lib/candidate-facts/compute.ts',
  'lib/candidate-phone-progress.ts',
  'lib/review-marks.ts',
];

/** Joined at query time, never stored, so it carries no trigger. */
const READ_AT_QUERY_TIME = new Set(['ashby_job_mappings']);
/** Covered by an explicit mark at its write site instead of a trigger (0171). */
const MARKED_AT_WRITE_SITE = new Set(['phone_review_marks']);
const TRIGGER_TABLES = ['ashby_application_links', 'ashby_resume_ingestions', 'assessments', 'call_sessions', 'candidates',
  'phone_call_attempts', 'phone_engagements'];

function apiSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : apiSourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

/** Writes (insert / upsert / update / delete) to the review marks table in a piece of code. */
const MARK_WRITE = /\.from\(\s*(?:PHONE_REVIEW_MARKS|'phone_review_marks')\s*\)\s*\.(?:insert|upsert|update|delete)\(/g;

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

  for (const table of TRIGGER_TABLES) {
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

  it('no table the list reads is left out: a trigger, a write-site mark, or joined at query time', () => {
    for (const t of tables) {
      if (READ_AT_QUERY_TIME.has(t) || MARKED_AT_WRITE_SITE.has(t)) {
        expect(CODE_SQL, t).not.toMatch(new RegExp(`create trigger [a-z_]+\\n  after [a-z ]+ on screening_v2\\.${t}\\n`));
      } else {
        expect(CODE_SQL, t).toMatch(new RegExp(`after update on screening_v2\\.${t}\\n`));
      }
    }
    expect([...tables].filter((t) => !READ_AT_QUERY_TIME.has(t) && !MARKED_AT_WRITE_SITE.has(t)).sort()).toEqual([...TRIGGER_TABLES].sort());
  });
});

describe('the review marks: no trigger, a mark at every write site', () => {
  it('0188 puts no trigger on phone_review_marks, and its stamp covers the marks (the drift backstop)', () => {
    expect(CODE_SQL).not.toMatch(/on screening_v2\.phone_review_marks\b/);
    const stamp = CODE_SQL.slice(CODE_SQL.indexOf('function screening_v2.candidate_list_source_stamps'), CODE_SQL.indexOf('function screening_v2.candidate_list_claim_dirty'));
    expect(stamp).toContain('from screening_v2.phone_review_marks m');
  });

  it('only routes/review-marks.ts writes the table', () => {
    const writers = apiSourceFiles(SRC)
      .filter((f) => [...read(path.relative(SRC, f)).matchAll(MARK_WRITE)].length > 0)
      .map((f) => path.relative(SRC, f).split(path.sep).join('/'));
    expect(writers).toEqual(['routes/review-marks.ts']);
  });

  it('every handler that writes it marks the candidate dirty at least once per write', () => {
    const code = read('routes/review-marks.ts');
    const handlers = code.split(/\nreviewMarksRouter\./).slice(1);
    let writes = 0;
    for (const handler of handlers) {
      const n = [...handler.matchAll(MARK_WRITE)].length;
      if (n === 0) continue;
      writes += n;
      expect([...handler.matchAll(/markCandidateFactsDirty\(/g)].length, handler.slice(0, 60)).toBeGreaterThanOrEqual(n);
    }
    expect(writes).toBeGreaterThanOrEqual(4);
    expect(code).toContain("import { markCandidateFactsDirty } from '../lib/candidate-facts/mark.js';");
  });

  it('no migration writes the review marks (a write there would bypass the mark)', () => {
    for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql'))) {
      const sql = readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/--[^\n]*/g, '');
      expect(sql, f).not.toMatch(/(insert into|update|delete from) screening_v2\.phone_review_marks\b/);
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
    // `id` (read since the rubric filter, 0183) is the primary key: it never changes in an update.
    ['assessments', cols(assessmentSelect).filter((c) => c !== 'id')],
    ['ashby_application_links', [...topLevel(linkSelect), 'provider']],
    ['ashby_resume_ingestions', [...embedded(linkSelect, 'ashby_resume_ingestions'), 'application_link_id']],
    ['phone_engagements', topLevel(PHONE_PROGRESS_SELECT)],
    ['call_sessions', ['interview_round_id', 'candidate_id']],
  ];
  for (const [table, columns] of cases) {
    it(`${table}: ${columns.join(', ')}`, () => {
      const watched = watchedColumns(table);
      for (const c of columns) expect(watched.has(c), `${table}.${c} is read by the list but not watched`).toBe(true);
    });
  }

  it('the stamp covers the review-mark columns the list reads', () => {
    const stamp = CODE_SQL.slice(CODE_SQL.indexOf('function screening_v2.candidate_list_source_stamps'), CODE_SQL.indexOf('function screening_v2.candidate_list_claim_dirty'));
    for (const c of cols(marksSelect)) expect(stamp, c).toContain(`m.${c}`);
  });

  it('phone_call_attempts: only what can change a dial fact, and the code reads nothing else', () => {
    // The code: isReachedDial reads abandoned + its reason, the outcome, whether answered; the last
    // dial reads admitted_at. Pinned here so a new read fails until the trigger watches it.
    const progress = read('lib/candidate-phone-progress.ts');
    const reached = progress.slice(progress.indexOf('export function isReachedDial('), progress.indexOf('export function projectPhoneStateReason('));
    expect([...reached.matchAll(/\ba\.([a-z_]+)/g)].map((m) => m[1]).sort()).toEqual(
      ['abandon_reason', 'answered_at', 'answered_at', 'kind', 'outcome_class', 'outcome_class', 'outcome_class', 'state'].sort());
    expect(reached).toContain("a.state === 'abandoned'");
    expect(reached).toMatch(/a\.answered_at === null \|\| a\.answered_at === undefined/);
    // 0256 adds two reads the trigger need not watch: `kind` never changes after the insert (which marks the
    // row), and `inbound_note` is only written by the event that ends the attempt, in the same transaction as
    // the watched outcome (asserted in app/supabase/tests/m065_pr1a_assert.sql).
    expect(embedded(PHONE_PROGRESS_SELECT, 'phone_call_attempts').sort()).toEqual(
      ['abandon_reason', 'admitted_at', 'answered_at', 'inbound_note', 'kind', 'outcome_class', 'state']);
    // The trigger and the stamp watch exactly those.
    const at = CODE_SQL.indexOf('create trigger trg_candidate_list_dirty_upd\n  after update on screening_v2.phone_call_attempts\n');
    const clause = CODE_SQL.slice(at, CODE_SQL.indexOf('execute function', at)).replace(/\s+/g, ' ');
    expect(clause).toContain("(old.engagement_id, old.state = 'abandoned', old.abandon_reason, old.outcome_class, old.answered_at is null, old.admitted_at)");
    expect(clause).toContain("(new.engagement_id, new.state = 'abandoned', new.abandon_reason, new.outcome_class, new.answered_at is null, new.admitted_at)");
    const stamp = CODE_SQL.slice(CODE_SQL.indexOf('function screening_v2.candidate_list_source_stamps'), CODE_SQL.indexOf('function screening_v2.candidate_list_claim_dirty')).replace(/\s+/g, ' ');
    expect(stamp).toContain("row(t.id, t.state = 'abandoned', t.abandon_reason, t.outcome_class, t.answered_at is not null, t.admitted_at)");
  });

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
    expect(CODE_SQL.trimStart().startsWith("set local lock_timeout = '3s';")).toBe(true);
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
    const end = SQL.indexOf('-- §5 stamps and the refresher RPCs');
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
    // No insert into the marks has an ON CONFLICT (no key to conflict on), and the only lock a writer
    // takes on an existing mark is FOR KEY SHARE.
    expect(CODE_SQL).not.toMatch(/insert into screening_v2\.candidate_list_dirty[^;]*on conflict/);
    const mark = CODE_SQL.slice(CODE_SQL.indexOf('function screening_v2.candidate_list_mark_dirty'), CODE_SQL.indexOf('function screening_v2.candidate_list_dirty_trigger'));
    expect(mark).toMatch(/for key share of d;/);
    expect(mark).not.toMatch(/for (no key )?update|for share/);
  });

  it('backfills every existing candidate', () => {
    expect(CODE_SQL).toMatch(/\nselect screening_v2\.candidate_list_mark_all_dirty\(\);\n/);
  });

  it('locks the shared tables last, all at once with NOWAIT, phone tables before candidates', () => {
    const lock = CODE_SQL.indexOf('lock table screening_v2.ashby_application_links');
    expect(lock).toBeGreaterThan(-1);
    const statement = CODE_SQL.slice(lock, CODE_SQL.indexOf(';', lock)).replace(/\s+/g, ' ');
    expect(statement).toBe('lock table screening_v2.ashby_application_links, screening_v2.ashby_resume_ingestions, '
      + 'screening_v2.phone_engagements, screening_v2.phone_call_attempts, screening_v2.call_sessions, '
      + 'screening_v2.assessments, screening_v2.candidates in share row exclusive mode nowait');
    // Nothing before it touches a shared table: every dirty trigger, the facts key and the backfill come after.
    const before = CODE_SQL.slice(0, lock);
    expect(before).not.toMatch(/create trigger trg_candidate_list_dirty_/);
    expect(before).not.toMatch(/references screening_v2\.candidates/);
    expect(before).not.toMatch(/\nselect screening_v2\.candidate_list_mark_all_dirty/);
    expect(CODE_SQL.indexOf('add constraint fk_candidate_list_facts_candidate')).toBeGreaterThan(lock);
    expect(CODE_SQL).toContain("exception when lock_not_available then");
    expect(CODE_SQL).toContain("raise exception 'candidate_list_lock_busy'");
    // The only table locked in the lock phase are the seven trigger tables.
    for (const t of TRIGGER_TABLES) expect(statement).toContain(`screening_v2.${t}`);
  });

  it('0188 builds no extension and no index on candidates: search is 0189', () => {
    expect(CODE_SQL).not.toMatch(/create extension/);
    expect(CODE_SQL).not.toMatch(/on screening_v2\.candidates using/);
    expect(CODE_SQL).not.toMatch(/fold_search_text/);
  });
});

describe('0189 shape (search for S10)', () => {
  const code = SEARCH_SQL.replace(/--[^\n]*/g, '');

  it('is the only 0189 migration, with a 3 s lock timeout and the one reload', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0189_'))).toEqual([SEARCH_FILE]);
    expect(code.trimStart().startsWith("set local lock_timeout = '3s';")).toBe(true);
    expect(SEARCH_SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('adds the two extensions, the fold function and the two trigram indexes, and nothing else', () => {
    expect([...code.matchAll(/create extension if not exists ([a-z_]+)/g)].map((m) => m[1])).toEqual(['pg_trgm', 'unaccent']);
    expect([...code.matchAll(/create index if not exists ([a-z_]+)/g)].map((m) => m[1])).toEqual(
      ['idx_candidates_search_text_trgm', 'idx_candidates_phone_digits_trgm']);
    expect(code).not.toMatch(/create table|create trigger|alter table/);
    expect(code).toContain('revoke all on function screening_v2.fold_search_text(text) from public, anon, authenticated;');
    expect(SEARCH_SQL).toMatch(/Dropping or altering the unaccent extension/);
  });
});

describe('0194 (the stored rubric): the assessments trigger and the stamp cover what the ratings are read from', () => {
  const RUBRIC_FILE = '0194_candidate_list_rubric.sql';
  const code = readFileSync(path.join(MIGRATIONS, RUBRIC_FILE), 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
  // 0183's assessment_rubric reads these columns of the assessment row.
  const RUBRIC_INPUTS = ['schema_version', 'score_scale_max', 'scorecard_version_id', 'metric_results'];

  it('replaces the assessments UPDATE trigger with 0188\'s columns and the rubric inputs', () => {
    const at = code.indexOf('create or replace trigger trg_candidate_list_dirty_upd\n  after update on screening_v2.assessments\n');
    expect(at).toBeGreaterThan(-1);
    const clause = code.slice(at, code.indexOf('execute function', at));
    const watched = new Set([...clause.matchAll(/\bold\.([a-z_]+)/g)].map((m) => m[1]));
    for (const c of [...watchedColumns('assessments'), ...RUBRIC_INPUTS]) expect(watched.has(c), c).toBe(true);
  });

  it('stamps each assessment\'s xmin, so a re-scored one (even with triggers off) is never taken for unchanged', () => {
    const stamp = code.slice(code.indexOf('function screening_v2.candidate_list_source_stamps'), code.indexOf('$$;', code.indexOf('function screening_v2.candidate_list_source_stamps')));
    expect(stamp).toContain('a.xmin');
    // Everything 0188's stamp held is still there.
    const old = CODE_SQL.slice(CODE_SQL.indexOf('function screening_v2.candidate_list_source_stamps'), CODE_SQL.indexOf('function screening_v2.candidate_list_claim_dirty'));
    for (const t of TRIGGER_TABLES) expect(stamp, t).toContain(`screening_v2.${t}`);
    expect(old.length).toBeGreaterThan(100);
  });

  it('never drops a trigger (ACCESS EXCLUSIVE, queued behind every reader): CREATE OR REPLACE only', () => {
    expect(code).not.toMatch(/drop trigger/i);
    // Every trigger it creates is CREATE OR REPLACE, and only on a table its first statement locked.
    const triggers = [...code.matchAll(/create (or replace )?trigger [a-z_]+\n  after [a-z ]+ on (screening_v2\.[a-z_]+)/g)];
    expect(triggers.length).toBeGreaterThan(0);
    for (const t of triggers) {
      expect(t[1], t[0]).toBe('or replace ');
      expect(['screening_v2.assessments']).toContain(t[2]);
    }
  });

  it('takes every table lock first, all or none with NOWAIT, before any statement that needs one', () => {
    const lockAt = code.indexOf('lock table screening_v2.candidate_list_facts in access exclusive mode nowait;');
    const lock2At = code.indexOf('lock table screening_v2.assessments in share row exclusive mode nowait;');
    expect(lockAt).toBeGreaterThan(-1);
    expect(lock2At).toBeGreaterThan(lockAt);
    // The two locks are taken in one subtransaction (one begin ... exception block).
    expect(code.slice(lockAt, lock2At)).not.toMatch(/exception|end;/);
    for (const needs of ['alter table screening_v2.candidate_list_facts', 'create or replace trigger']) {
      const at = code.indexOf(needs);
      expect(at, needs).toBeGreaterThan(lock2At);
    }
    // Nothing else alters or indexes a shared table.
    expect(code).not.toMatch(/alter table screening_v2\.(?!candidate_list_facts\b)/);
    expect(code).not.toMatch(/create (unique )?index|drop index|alter index/);
  });

  it('adds the column, nullable, in no index', () => {
    expect(code).toContain('alter table screening_v2.candidate_list_facts add column if not exists rubric jsonb null;');
    expect(code).not.toMatch(/create (unique )?index[^;]*rubric/);
  });
});

describe('0198 (the TA decision): Ashby progress marks the candidate dirty, the stamp holds the decision itself', () => {
  const TA_FILE = '0198_candidate_ta_decision.sql';
  const code = readFileSync(path.join(MIGRATIONS, TA_FILE), 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
  const stampOf = (sql: string) =>
    sql.slice(sql.indexOf('function screening_v2.candidate_list_source_stamps'), sql.indexOf('$$;', sql.indexOf('function screening_v2.candidate_list_source_stamps')));
  // What the decision is read from, and how a change to each reaches the facts.
  const MARKED_BY_TRIGGER = ['ashby_application_progress'];
  // Changed rarely, by staff or the stage sync, and reached only through the hourly drift check: the stamp
  // hashes the decision `candidate_ta_decisions` gives, so any of these that changes it changes the stamp.
  const DRIFT_COVERED = ['ashby_stage_catalog', 'ashby_job_mappings', 'data_subject_requests', 'ashby_erased_application_links'];

  it('puts insert, update and delete triggers on ashby_application_progress, CREATE OR REPLACE, never a drop', () => {
    for (const table of MARKED_BY_TRIGGER) {
      const events = [...code.matchAll(new RegExp(`create or replace trigger trg_candidate_list_dirty_(ins|upd|del)\\n  after (insert|update|delete) on screening_v2\\.${table}\\n`, 'g'))]
        .map((m) => `${m[1]}:${m[2]}`).sort();
      expect(events).toEqual(['del:delete', 'ins:insert', 'upd:update']);
    }
    expect(code).not.toMatch(/drop trigger/i);
    // Only on the progress table: 0188's triggers elsewhere are untouched.
    const triggers = [...code.matchAll(/create (or replace )?trigger [a-z_]+\n  after [a-z ]+ on (screening_v2\.[a-z_]+)/g)];
    for (const t of triggers) {
      expect(t[1], t[0]).toBe('or replace ');
      expect(t[2]).toBe('screening_v2.ashby_application_progress');
    }
  });

  it('watches what the rule reads (status, stage, link) and never the worker\'s schedule; a seed row marks nothing', () => {
    const upd = code.slice(code.indexOf('trg_candidate_list_dirty_upd\n  after update on screening_v2.ashby_application_progress'));
    const clause = upd.slice(0, upd.indexOf('execute function'));
    const watched = new Set([...clause.matchAll(/\bold\.([a-z_]+)/g)].map((m) => m[1]));
    expect([...watched].sort()).toEqual(['application_link_id', 'current_stage_id', 'status']);
    const ins = code.slice(code.indexOf('trg_candidate_list_dirty_ins\n  after insert on screening_v2.ashby_application_progress'));
    expect(ins.slice(0, ins.indexOf('execute function'))).toContain('when (new.status is not null or new.current_stage_id is not null)');
  });

  it('the stamp keeps everything 0194\'s held and adds the decision of every assessment session, in one call', () => {
    const rubric = readFileSync(path.join(MIGRATIONS, '0194_candidate_list_rubric.sql'), 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
    const stamp = stampOf(code);
    for (const t of TRIGGER_TABLES) expect(stamp, t).toContain(`screening_v2.${t}`);
    expect(stamp).toContain('a.xmin');
    expect(stampOf(rubric).length).toBeGreaterThan(100);
    expect(stamp.match(/candidate_ta_decisions\(/g)?.length).toBe(1);
    expect(stamp).toContain('ta.ta_decision');
  });

  it('the rule reads the drift-covered tables only inside candidate_ta_decisions, which the stamp calls', () => {
    const fn = code.slice(code.indexOf('function screening_v2.candidate_ta_decisions'), code.indexOf('$$;', code.indexOf('function screening_v2.candidate_ta_decisions')));
    for (const t of [...DRIFT_COVERED, ...MARKED_BY_TRIGGER, 'ashby_application_links', 'phone_engagements']) {
      expect(fn, t).toContain(`screening_v2.${t}`);
    }
    // Coverage is inlined (0139's predicate), not the non-inlinable function.
    expect(fn).not.toContain('ashby_progress_covered_links(');
  });

  it('takes both table locks first, all or none with NOWAIT, before any statement that needs one; no index', () => {
    const lockAt = code.indexOf('lock table screening_v2.candidate_list_facts in access exclusive mode nowait;');
    const lock2At = code.indexOf('lock table screening_v2.ashby_application_progress in share row exclusive mode nowait;');
    expect(lockAt).toBeGreaterThan(-1);
    expect(lock2At).toBeGreaterThan(lockAt);
    expect(code.slice(lockAt, lock2At)).not.toMatch(/exception|end;/);
    for (const needs of ['alter table screening_v2.candidate_list_facts', 'create or replace trigger']) {
      expect(code.indexOf(needs), needs).toBeGreaterThan(lock2At);
    }
    expect(code).not.toMatch(/alter table screening_v2\.(?!candidate_list_facts\b)/);
    expect(code).not.toMatch(/create (unique )?index|drop index|alter index/);
    expect(code).toContain('alter table screening_v2.candidate_list_facts add column if not exists ta_decision text null;');
  });
});
