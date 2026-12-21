/**
 * Ask Hiku's own reviews change nothing. A review of a candidate's call is Hiku's opinion, stored in three
 * tables (migration 0229: hiku_candidate_reviews, hiku_review_criteria, hiku_review_runs), read through two
 * views (hiku_read.candidate_reviews, hiku_read.candidate_review_criteria) and written through one function
 * (screening_v2.hiku_review_store). It must never feed a scorecard, a recommendation, a status, a dial decision
 * or an Ashby field. The way that is held: the files that may name any of those six objects are listed below, by
 * name. A scorer, a prompt builder, a worker, a route or a page that wanted them would have to appear in this
 * list, which is a decision, not an accident. A fence on the text of the source, like notes-stay-human.test.ts.
 *
 * Scanned (text of .ts .tsx .js .mjs .py, plus the migrations and SQL tests): app/api/src, app/api/scripts,
 * app/web/src, app/hiku-brain, app/r1-watch, app/voice-livekit, the repository's scripts/, app/supabase/migrations
 * and app/supabase/tests. Not scanned: node_modules, virtual environments, build output, files over 1.5 MB.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '../../../..');

/** The three tables, the two views and the function (`candidate_reviews` also catches `hiku_candidate_reviews`). */
const REVIEW_NAMES = [
  'hiku_candidate_reviews', 'hiku_review_criteria', 'hiku_review_runs',
  'candidate_reviews', 'candidate_review_criteria',
  'hiku_review_store',
] as const;

/** Who may name them (repository paths; a trailing slash is a folder). */
const ALLOWED: readonly string[] = [
  // The review code of the later slices, the read catalogue of the views, the data-subject export.
  'app/api/src/lib/hiku/review/',
  'app/api/src/lib/hiku/reads/',
  'app/api/src/lib/dsar.ts',
  // The migration and the SQL that asserts it.
  'app/supabase/migrations/0229_hiku_candidate_reviews.sql',
  'app/supabase/tests/hiku_tables_assert.sql',
  'app/supabase/tests/hiku_read_assert.sql',
  // The tests of this slice (the five migration lists name the file; the other three are about these objects).
  'app/api/src/__tests__/hiku-review-readers.test.ts',
  'app/api/src/__tests__/hiku-review-dsar.test.ts',
  'app/api/src/lib/hiku/__tests__/reads.test.ts',
  'app/api/src/__tests__/ashby-business-impact-migration.test.ts',
  'app/api/src/__tests__/ashby-pipeline-progress-migration.test.ts',
  'app/api/src/__tests__/phone-0114-scaffold.test.ts',
  'app/api/src/__tests__/phone-0125-scaffold.test.ts',
  'app/api/src/__tests__/phone-0130-intake.test.ts',
  // The offline evaluation and the replay of later slices.
  'app/api/scripts/hiku-eval/',
  'app/api/scripts/hiku-review-replay/',
  'scripts/hiku-eval/',
  'scripts/hiku-review-replay/',
];

const SKIP_DIRS = new Set(['node_modules', '.venv', 'venv', 'dist', 'build', '__pycache__', '.git', '.vite-theme', '.next']);
const CODE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.py'];
const ROOTS: Array<[string, readonly string[]]> = [
  ['app/api/src', CODE_EXTENSIONS],
  ['app/api/scripts', CODE_EXTENSIONS],
  ['app/web/src', CODE_EXTENSIONS],
  ['app/hiku-brain', CODE_EXTENSIONS],
  ['app/r1-watch', CODE_EXTENSIONS],
  ['app/voice-livekit', CODE_EXTENSIONS],
  ['scripts', CODE_EXTENSIONS],
  ['app/supabase/migrations', ['.sql']],
  ['app/supabase/tests', ['.sql']],
];

function walk(dir: string, extensions: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP_DIRS.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, extensions);
    return extensions.some((e) => entry.name.endsWith(e)) ? [full] : [];
  });
}

/** A source file's text, or '' for one too large to be source (a fixture or a binary the extension fooled). */
const textOf = (file: string): string => (statSync(file).size > 1_500_000 ? '' : readFileSync(file, 'utf8'));
const relative = (file: string): string => path.relative(REPO, file).split(path.sep).join('/');
const isAllowed = (file: string): boolean => ALLOWED.some((a) => (a.endsWith('/') ? file.startsWith(a) : file === a));

/** The files (by path) that name a review object and are not on the list. */
function unlistedReaders(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files.filter((f) => !isAllowed(f.path) && REVIEW_NAMES.some((n) => f.text.includes(n))).map((f) => f.path).sort();
}

describe('Hiku reviews change no scorecard, verdict or Ashby field', () => {
  it('only the listed files name the review tables, views or function', () => {
    const files = ROOTS.flatMap(([root, extensions]) => walk(path.join(REPO, root), extensions)).map((file) => ({ path: relative(file), text: textOf(file) }));
    expect(files.length).toBeGreaterThan(1500);
    expect(unlistedReaders(files)).toEqual([]);
  }, 60_000);

  it('the export and the migration really do name them (the list is not a list of nothing)', () => {
    expect(REVIEW_NAMES.some((n) => textOf(path.join(REPO, 'app/api/src/lib/dsar.ts')).includes(n))).toBe(true);
    expect(textOf(path.join(REPO, 'app/supabase/migrations/0229_hiku_candidate_reviews.sql'))).toContain('hiku_review_store');
  });

  it('the scanner flags a planted reader of each object and lets the listed files through', () => {
    const planted = [
      { path: 'app/api/src/lib/scorecards/scorer.ts', text: "await supabase.from('hiku_candidate_reviews').select('*')" },
      { path: 'app/api/src/routes/candidates.ts', text: 'from hiku_read.candidate_review_criteria' },
      { path: 'app/web/src/pages/CandidatePage.tsx', text: "const rows = await rpc('hiku_review_store')" },
      { path: 'app/voice-livekit/agent/prompt.py', text: 'SELECT * FROM screening_v2.hiku_review_runs' },
      { path: 'app/api/src/lib/ashby/sync.ts', text: 'select * from hiku_read.candidate_reviews' },
    ];
    expect(unlistedReaders(planted)).toEqual(planted.map((p) => p.path).sort());
    const listed = [
      { path: 'app/api/src/lib/hiku/review/store.ts', text: "supabase.rpc('hiku_review_store')" },
      { path: 'app/api/src/lib/dsar.ts', text: "from('hiku_candidate_reviews')" },
      { path: 'app/supabase/migrations/0229_hiku_candidate_reviews.sql', text: 'create table screening_v2.hiku_candidate_reviews' },
    ];
    expect(unlistedReaders(listed)).toEqual([]);
    // A sibling folder of an allowed one is not allowed.
    expect(unlistedReaders([{ path: 'app/api/src/lib/hiku/reviewer.ts', text: 'hiku_review_runs' }])).toEqual(['app/api/src/lib/hiku/reviewer.ts']);
  });
});
