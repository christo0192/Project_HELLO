/**
 * Notes are human words. They are never scored and never labelled AI. Since owner ruling R73 ("No use
 * recruiter notes. it can be used by ai") Ask Hiku may read them, and only Hiku: the code that may name
 * `recruiter_notes` is the two routes that hand them back to staff and the named Hiku readers below
 * (candidate.brief through GET /api/notes with the user's own session; the admin-only read views). A
 * scorer, a prompt builder or a worker that wanted them would have to appear in one of these lists, which
 * is a decision, not an accident. A fence on the text of the source, like `r1-room-isolation.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..');
const WORKER = path.resolve(here, '../../../voice-livekit');

function sourceFiles(dir: string, extension: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', '__tests__', '.venv', 'tests', '__pycache__'].includes(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full, extension);
    return entry.name.endsWith(extension) ? [full] : [];
  });
}

const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

/** The routes that hand notes back to staff. */
const STAFF_ROUTES = ['routes/ashby-review.ts', 'routes/notes.ts'];
/** R73: the Ask Hiku readers (candidate.brief's route and shaper; the admin-only read views' catalogue, types and relations). */
const HIKU_READERS = [
  'lib/hiku/reads/catalog.ts', 'lib/hiku/reads/query.ts', 'lib/hiku/reads/types.ts',
  'lib/hiku/tools/candidate-shapers.ts', 'lib/hiku/tools/monitor-tools.ts',
];

describe('recruiter notes stay human', () => {
  it('are read only by the routes that give them back to staff', () => {
    const readers = sourceFiles(SRC, '.ts')
      .filter((file) => readFileSync(file, 'utf8').includes('recruiter_notes'))
      .map((file) => relative(SRC, file))
      .sort();
    expect(readers).toEqual([...STAFF_ROUTES, ...HIKU_READERS].sort());
  });

  it('reach Hiku only from its own folder, and never a scorer, a prompt builder or the phone or Lexy runtime', () => {
    for (const file of HIKU_READERS) expect(file.startsWith('lib/hiku/'), file).toBe(true);
    const fenced = sourceFiles(SRC, '.ts')
      .map((file) => relative(SRC, file))
      .filter((file) => /^(lib\/(scor|r1|phone|assess|prompt|ai|llm|resume|interview)|lib\/.*(scor|prompt))/i.test(file));
    expect(fenced.length).toBeGreaterThan(0);
    for (const file of fenced) expect(readFileSync(path.join(SRC, file), 'utf8').includes('recruiter_notes'), file).toBe(false);
  });

  it('never reach the voice worker', () => {
    const readers = sourceFiles(WORKER, '.py').filter((file) => readFileSync(file, 'utf8').includes('recruiter_notes'));
    expect(readers).toEqual([]);
  });

  it('leave the notes routes with no AI client in reach', () => {
    const imports = [...readFileSync(path.join(SRC, 'routes/notes.ts'), 'utf8').matchAll(/from '([^']+)'/g)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const name of imports) expect(name).not.toMatch(/deepseek|gemini|anthropic|openai|assistant|scor|prompt/i);
  });
});
