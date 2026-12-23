/**
 * The review priority changes nothing (M058, migration 0244). The tag is an order-of-review hint for a TA: it must
 * never feed a scorecard, a recommendation, a status, a stage, a dial decision or an Ashby field. How that is held,
 * on the text of the source (like hiku-review-readers.test.ts):
 *
 *   1. The files that may name the table (candidate_ta_priorities) or its functions (candidate_ta_priority_band,
 *      candidate_ta_priority_bands, candidate_ta_priority_inputs, candidate_ta_priority_store) are listed by name.
 *   2. In the API's production code, the field (`ta_priority`) and the code's names for it (`taPriorit...`) appear
 *      only in the listed files: the agent itself, the list's query, read, enrichment and route, the facts
 *      comparison that skips it, the export, and the start-up that registers the agent (ruling minor 10).
 *   3. The agent's own folder reaches the database only by `.rpc(` of the 0244 functions and the existing TA
 *      decision read, never `.from(` a table, never an insert, update, upsert or delete.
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

/** The table and the functions (`candidate_ta_priority_band` also catches `candidate_ta_priority_bands`). */
const OBJECT_NAMES = [
  'candidate_ta_priorities',
  'candidate_ta_priority_band',
  'candidate_ta_priority_inputs',
  'candidate_ta_priority_store',
] as const;

/** Who may name them (repository paths; a trailing slash is a folder). */
const ALLOWED_OBJECT_READERS: readonly string[] = [
  // The agent, and the data-subject export of the rows.
  'app/api/src/lib/ta-priority/',
  'app/api/src/lib/dsar.ts',
  // The migration and the SQL that asserts it (and the list functions' assert, which reads the field's source).
  'app/supabase/migrations/0244_candidate_ta_priority.sql',
  'app/supabase/tests/candidate_ta_priority_assert.sql',
  'app/supabase/tests/candidate_list_reads_assert.sql',
  // The tests about these objects.
  'app/api/src/__tests__/ta-priority-readers.test.ts',
  'app/api/src/__tests__/candidate-ta-priority-migration.test.ts',
  'app/api/src/__tests__/candidate-list-server-parity.test.ts',
  'app/api/src/__tests__/candidate-list-routes.test.ts',
  // The access matrix's test world: it answers the list's batch read, so the matrix records the call for each role.
  'app/api/src/__tests__/support/access-matrix-world.ts',
  // The five migration lists name the file and say what it adds.
  'app/api/src/__tests__/ashby-business-impact-migration.test.ts',
  'app/api/src/__tests__/ashby-pipeline-progress-migration.test.ts',
  'app/api/src/__tests__/phone-0114-scaffold.test.ts',
  'app/api/src/__tests__/phone-0125-scaffold.test.ts',
  'app/api/src/__tests__/phone-0130-intake.test.ts',
  // The drift script's check list (names the store function among the appended checks).
  'app/api/src/__tests__/r1-lk-liveness-release-gate.test.ts',
];

/** API production files that may carry the field or the code's names for it (ruling minor 10). */
const FIELD_PATTERNS = ['ta_priority', 'taPriorit'] as const;
const ALLOWED_FIELD_FILES: readonly string[] = [
  'app/api/src/lib/ta-priority/',
  'app/api/src/lib/candidate-list-query.ts',
  'app/api/src/lib/candidate-list-read.ts',
  'app/api/src/lib/candidate-list-enrichment.ts',
  // M059: the TA-pending assistant may narrow its list by the review priority filter (the list's own filter; read only).
  'app/api/src/lib/ta-pending-agent/filters.ts',
  'app/api/src/routes/candidates.ts',
  'app/api/src/lib/candidate-facts/facts.ts',
  'app/api/src/lib/dsar.ts',
  'app/api/src/index.ts',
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

type Source = { path: string; text: string };

const textOf = (file: string): string => (statSync(file).size > 1_500_000 ? '' : readFileSync(file, 'utf8'));
const relative = (file: string): string => path.relative(REPO, file).split(path.sep).join('/');
const allowedBy = (list: readonly string[]) => (file: string): boolean => list.some((a) => (a.endsWith('/') ? file.startsWith(a) : file === a));
const isTestFile = (file: string): boolean => /(^|\/)__tests__\//.test(file) || /\.test\.(ts|tsx|mjs|js)$/.test(file);

/** Files that name a 0244 object and are not on the list. */
function unlistedObjectReaders(files: readonly Source[]): string[] {
  const ok = allowedBy(ALLOWED_OBJECT_READERS);
  return files.filter((f) => !ok(f.path) && OBJECT_NAMES.some((n) => f.text.includes(n))).map((f) => f.path).sort();
}

/** API production files that carry the field and are not on the list. */
function unlistedFieldFiles(files: readonly Source[]): string[] {
  const ok = allowedBy(ALLOWED_FIELD_FILES);
  return files
    .filter((f) => f.path.startsWith('app/api/src/') && !isTestFile(f.path) && !ok(f.path))
    .filter((f) => FIELD_PATTERNS.some((n) => f.text.includes(n)))
    .map((f) => f.path)
    .sort();
}

const AGENT_RPCS = new Set(['candidate_ta_priority_inputs', 'candidate_ta_priority_store', 'candidate_ta_priority_bands']);

/** In the agent's production files: every `.rpc('name'` must be an allowed name; no table access or write verb. */
function agentDatabaseBreaches(files: readonly Source[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (!f.path.startsWith('app/api/src/lib/ta-priority/') || isTestFile(f.path)) continue;
    for (const m of f.text.matchAll(/\.rpc\(\s*['"`]([a-z0-9_]+)['"`]/g)) {
      if (!AGENT_RPCS.has(m[1]!)) out.push(`${f.path}: rpc ${m[1]}`);
    }
    if (/\.from\(\s*['"`]/.test(f.text)) out.push(`${f.path}: .from(`);
    for (const verb of ['insert', 'update', 'upsert', 'delete']) {
      if (new RegExp(`\\.${verb}\\(`).test(f.text)) out.push(`${f.path}: .${verb}(`);
    }
    // Never Ashby: the only Ashby module it imports is the progress worker (for the scanner-pressure read).
    for (const m of f.text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      if (/ashby/i.test(m[1]!) && m[1] !== '../../integrations/ashby/progress-worker.js') out.push(`${f.path}: imports ${m[1]}`);
    }
    if (/\bfetch\(|ashbyhq\.com/.test(f.text)) out.push(`${f.path}: network call`);
  }
  return out.sort();
}

describe('the review priority changes no scorecard, verdict, status or Ashby field', () => {
  const files = ROOTS.flatMap(([root, extensions]) => walk(path.join(REPO, root), extensions)).map((file) => ({ path: relative(file), text: textOf(file) }));

  it('only the listed files name the table or its functions', () => {
    expect(files.length).toBeGreaterThan(1500);
    expect(unlistedObjectReaders(files)).toEqual([]);
  }, 60_000);

  it('only the listed API files carry the field', () => {
    expect(unlistedFieldFiles(files)).toEqual([]);
  });

  it('the agent reaches the database only through its own functions and never writes a table', () => {
    expect(agentDatabaseBreaches(files)).toEqual([]);
  });

  it('the lists are not lists of nothing', () => {
    expect(textOf(path.join(REPO, 'app/api/src/lib/ta-priority/rpc.ts'))).toContain('candidate_ta_priority_store');
    expect(textOf(path.join(REPO, 'app/api/src/lib/dsar.ts'))).toContain('candidate_ta_priorities');
    expect(textOf(path.join(REPO, 'app/supabase/migrations/0244_candidate_ta_priority.sql'))).toContain('candidate_ta_priority_inputs');
    for (const f of ALLOWED_FIELD_FILES.filter((a) => !a.endsWith('/'))) {
      expect(FIELD_PATTERNS.some((n) => textOf(path.join(REPO, f)).includes(n)), f).toBe(true);
    }
  });

  it('the scanners flag planted readers and let the listed files through', () => {
    const planted: Source[] = [
      { path: 'app/api/src/lib/scorecards/scorer.ts', text: "await supabase.from('candidate_ta_priorities').select('*')" },
      { path: 'app/api/src/lib/ashby/sync.ts', text: "await supabase.rpc('candidate_ta_priority_bands', {})" },
      { path: 'app/voice-livekit/agent/prompt.py', text: 'SELECT band FROM screening_v2.candidate_ta_priorities' },
      { path: 'app/web/src/pages/CandidatePage.tsx', text: "rpc('candidate_ta_priority_store')" },
    ];
    expect(unlistedObjectReaders(planted)).toEqual(planted.map((p) => p.path).sort());
    expect(unlistedObjectReaders([{ path: 'app/api/src/lib/ta-priority/rpc.ts', text: 'candidate_ta_priority_store' }])).toEqual([]);
    // A sibling folder of an allowed one is not allowed.
    expect(unlistedObjectReaders([{ path: 'app/api/src/lib/ta-priority-extra/x.ts', text: 'candidate_ta_priorities' }])).toEqual(['app/api/src/lib/ta-priority-extra/x.ts']);

    const fieldPlants: Source[] = [
      { path: 'app/api/src/lib/scorecards/recommend.ts', text: "if (row.ta_priority === 'high') advance()" },
      { path: 'app/api/src/workers/dialer.ts', text: 'const p = taPriorityOf(candidate)' },
    ];
    expect(unlistedFieldFiles(fieldPlants)).toEqual(fieldPlants.map((p) => p.path).sort());
    expect(unlistedFieldFiles([{ path: 'app/api/src/lib/scorecards/__tests__/x.test.ts', text: 'ta_priority' }])).toEqual([]);
    expect(unlistedFieldFiles([{ path: 'app/web/src/types.ts', text: 'ta_priority' }])).toEqual([]);

    const agentPlants: Source[] = [
      { path: 'app/api/src/lib/ta-priority/extra.ts', text: "await client.rpc('candidate_status_set', {})" },
      { path: 'app/api/src/lib/ta-priority/extra2.ts', text: "await supabase.from('candidates').update({ status: 'x' })" },
    ];
    agentPlants.push({ path: 'app/api/src/lib/ta-priority/extra3.ts', text: "import { ashbyClient } from '../../integrations/ashby/client.js';\nawait fetch('https://api.ashbyhq.com/x')" });
    expect(agentDatabaseBreaches(agentPlants)).toEqual([
      'app/api/src/lib/ta-priority/extra.ts: rpc candidate_status_set',
      'app/api/src/lib/ta-priority/extra2.ts: .from(',
      'app/api/src/lib/ta-priority/extra2.ts: .update(',
      'app/api/src/lib/ta-priority/extra3.ts: imports ../../integrations/ashby/client.js',
      'app/api/src/lib/ta-priority/extra3.ts: network call',
    ]);
  });
});
