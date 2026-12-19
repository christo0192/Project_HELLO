/**
 * Ask Hiku's own reviews change nothing. A review of a candidate's call is Hiku's opinion, stored in three
 * tables (migration 0229): hiku_candidate_reviews, hiku_review_criteria and hiku_review_runs. It must never
 * feed a scorecard, a recommendation, a status, a dial decision or an Ashby field. The way that is held: the
 * code that may name those tables is the review code itself (lib/hiku/review/, written in a later slice), the
 * read catalogue of the hiku_read views (lib/hiku/reads/) and the data-subject export (lib/dsar.ts). A scorer,
 * a prompt builder, a worker, a route or a page that wanted them would have to appear in this list, which is a
 * decision, not an accident. A fence on the text of the source, like notes-stay-human.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const API = path.resolve(here, '../..');
const REPO = path.resolve(API, '../..');
const SRC = path.join(API, 'src');

const TABLES = ['hiku_candidate_reviews', 'hiku_review_criteria', 'hiku_review_runs'];

/** The code that may name a review table (paths from app/api/src). */
const ALLOWED_PREFIXES = ['lib/hiku/review/', 'lib/hiku/reads/'];
const ALLOWED_FILES = ['lib/dsar.ts'];

function sourceFiles(dir: string, extensions: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', '__tests__', '.venv', 'tests', '__pycache__', 'dist', 'build', 'e2e'].includes(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full, extensions);
    return extensions.some((e) => entry.name.endsWith(e)) && !/\.(test|spec)\.[a-z]+$/.test(entry.name) ? [full] : [];
  });
}

/** A source file's text, or '' for one too large to be source (a fixture or a binary the extension fooled). */
const textOf = (file: string): string => (statSync(file).size > 1_500_000 ? '' : readFileSync(file, 'utf8'));
const names = (text: string): boolean => TABLES.some((t) => text.includes(t));
const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

describe('Hiku reviews change no scorecard, verdict or Ashby field', () => {
  it('the API names the review tables only in the review code, the read catalogue and the export', () => {
    const readers = sourceFiles(SRC, ['.ts'])
      .filter((file) => names(textOf(file)))
      .map((file) => relative(SRC, file))
      .filter((file) => !ALLOWED_FILES.includes(file) && !ALLOWED_PREFIXES.some((p) => file.startsWith(p)));
    expect(readers).toEqual([]);
  });

  it('the export reads them (and nothing else of the API does outside the allowed folders)', () => {
    expect(names(readFileSync(path.join(SRC, 'lib/dsar.ts'), 'utf8'))).toBe(true);
  });

  it('no API script, web page, voice worker or other migration names them', () => {
    const roots: Array<[string, readonly string[]]> = [
      [path.join(API, 'scripts'), ['.ts', '.mjs', '.js', '.json', '.sh']],
      [path.join(REPO, 'app/web/src'), ['.ts', '.tsx']],
      [path.join(REPO, 'app/voice-livekit'), ['.py']],
    ];
    for (const [root, extensions] of roots) {
      const found = sourceFiles(root, extensions).filter((file) => names(textOf(file))).map((file) => relative(REPO, file));
      expect(found, root).toEqual([]);
    }
    const migrations = path.join(REPO, 'app/supabase/migrations');
    const named = readdirSync(migrations).filter((file) => file.endsWith('.sql') && names(textOf(path.join(migrations, file))));
    expect(named).toEqual(['0229_hiku_candidate_reviews.sql']);
  }, 60_000);

  it('never reach a scorer, a prompt builder, the phone or Lexy runtime, the Ashby sync or the status code', () => {
    const fenced = sourceFiles(SRC, ['.ts'])
      .map((file) => relative(SRC, file))
      .filter((file) => !file.startsWith('lib/hiku/'))
      .filter((file) => /^(lib\/(scor|r1|phone|assess|prompt|ai|llm|resume|interview|ashby|candidate)|lib\/.*(scor|prompt)|routes\/)/i.test(file));
    expect(fenced.length).toBeGreaterThan(20);
    for (const file of fenced) expect(names(textOf(path.join(SRC, file))), file).toBe(false);
  });
});
