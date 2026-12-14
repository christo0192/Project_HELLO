/**
 * M045 S14 (pull request 580 review, M2/S2/S3): no read is made again on window focus or on reconnect,
 * anywhere in the web app. Before the cache a tab switch asked the API nothing; a focus refetch adds
 * requests to a small database, re-asks refused reads on every focus, and lets a failed background read
 * replace data on screen with an error panel. The client's defaults are off (client.ts `QUERY_DEFAULTS`);
 * this guard re-reads every non-test source file under `src/` and fails if any sets
 * `refetchOnWindowFocus` or `refetchOnReconnect` to anything but `false`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NO_CACHE, QUERY_DEFAULTS } from './client';

const SRC = resolve(process.cwd(), 'src');

/** Every non-test TypeScript source file under `src/`. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

/** Block comments and whole-line comments out: a comment may name the option. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Each use of either option whose value is not the literal `false` (a `true`, a function, a variable,
 * 'always', or a shorthand property), as `name: value`.
 */
function focusRefetchOptIns(source: string): string[] {
  const found: string[] = [];
  const use = /\b(refetchOnWindowFocus|refetchOnReconnect)\b(\s*:\s*([^,}\n]+))?/g;
  for (const match of withoutComments(source).matchAll(use)) {
    const value = (match[3] ?? '').trim();
    if (value !== 'false') found.push(`${match[1]}: ${value || '(shorthand)'}`);
  }
  return found;
}

describe('no read refetches on window focus or on reconnect', () => {
  it('the client defaults and the no-cache options say false', () => {
    expect(QUERY_DEFAULTS.refetchOnWindowFocus).toBe(false);
    expect(QUERY_DEFAULTS.refetchOnReconnect).toBe(false);
    expect(NO_CACHE.refetchOnWindowFocus).toBe(false);
    expect(NO_CACHE.refetchOnReconnect).toBe(false);
  });

  it('no source file under src/ sets either option to anything but false', () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.flatMap((file) =>
      focusRefetchOptIns(readFileSync(file, 'utf8')).map((use) => `${relative(SRC, file).replace(/\\/g, '/')}: ${use}`),
    );
    expect(offenders).toEqual([]);
  });

  it('covers the Ask Hiku reads (M047): scanned, and kept current by the long-poll, never by an interval', () => {
    const files = sourceFiles(SRC).map((file) => relative(SRC, file).replace(/\\/g, '/'));
    expect(files).toEqual(expect.arrayContaining(['lib/hiku/queries.ts', 'pages/AskHikuPage.tsx']));
    const source = withoutComments(readFileSync(join(SRC, 'lib/hiku/queries.ts'), 'utf8'));
    expect(focusRefetchOptIns(source)).toEqual([]);
    expect(source).not.toMatch(/refetchInterval/);
  });

  it('the scan finds an opt-in (negative control)', () => {
    expect(focusRefetchOptIns('useQuery({ queryKey, refetchOnWindowFocus: true });')).toEqual(['refetchOnWindowFocus: true']);
    expect(focusRefetchOptIns("{ refetchOnReconnect: 'always' }")).toEqual(["refetchOnReconnect: 'always'"]);
    expect(focusRefetchOptIns('const o = { refetchOnWindowFocus };')).toEqual(['refetchOnWindowFocus: (shorthand)']);
    expect(focusRefetchOptIns('{ refetchOnWindowFocus: false, refetchOnReconnect: false }')).toEqual([]);
    expect(focusRefetchOptIns('// refetchOnWindowFocus: true\n/* refetchOnReconnect: true */')).toEqual([]);
  });
});
