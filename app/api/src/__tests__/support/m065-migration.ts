/**
 * What the two M065 migration tests share: reading the chain, cutting one declaration out of it, and the marker
 * check. See m065-inbound-migration.test.ts for the rules.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutDropRule } from './phone-migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const supabaseDir = path.resolve(here, '../../../../supabase');
export const migrationsDir = path.join(supabaseDir, 'migrations');
export const read = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
export const HOW_TO_FIX = 're-declare from the M065 body and keep its marked lines';

export interface SqlFile { readonly name: string; readonly sql: string }

export const FILES: readonly SqlFile[] = readdirSync(migrationsDir)
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort()
  .map((name) => ({ name, sql: read(path.join(migrationsDir, name)) }));

/** Every declaration of a function in one file, in order: from `create` to its closing `$$;`. */
export function declarations(sql: string, fn: string): string[] {
  const out: string[] = [];
  const start = new RegExp(`^create or replace function screening_v2\\.${fn}\\(`, 'gm');
  for (let m = start.exec(sql); m !== null; m = start.exec(sql)) {
    const open = sql.indexOf('as $$', m.index);
    const close = sql.indexOf('$$;', open + 'as $$'.length);
    if (open < 0 || close < 0) throw new Error(`unreadable declaration of ${fn}`);
    out.push(sql.slice(m.index, close + '$$;'.length));
  }
  return out;
}

/** The effective declaration: the last one of the last file that has it. */
export function newest(files: readonly SqlFile[], fn: string): { name: string; body: string } {
  for (let i = files.length - 1; i >= 0; i -= 1) {
    const found = declarations(files[i]!.sql, fn);
    if (found.length > 0) return { name: files[i]!.name, body: found.at(-1)! };
  }
  throw new Error(`no declaration of ${fn}`);
}

const BLOCK = /^[ ]*-- ▼ M065 inbound [^\n]*\n[\s\S]*?^[ ]*-- ▲ M065 inbound [^\n]*\n/gm;
export const blocksOf = (body: string): string[] => body.match(BLOCK) ?? [];
export const strip = (body: string): string => body.replace(BLOCK, '');

/** The body `fn` has in `file` without its M065 blocks, and the body it has in `base`: a guard compares the two. */
export function withoutBlocks(file: string, base: string, fn: string): { stripped: string; source: string } {
  const only = (name: string): string => {
    const found = declarations(FILES.find((f) => f.name === name)!.sql, fn);
    if (found.length !== 1) throw new Error(`${name} declares ${fn} ${found.length} times`);
    return found[0]!;
  };
  return { stripped: strip(only(file)), source: only(base) };
}

/** What is wrong with the newest declaration of `fn`, or null. */
export function markerProblem(files: readonly SqlFile[], fn: string, hunks: Readonly<Record<string, readonly string[]>>): string | null {
  const { name, body } = newest(files, fn);
  // One block of 0269 stands between two marks of 0265.
  const have = blocksOf(withoutDropRule(body));
  const want = hunks[fn]!;
  if (have.length !== want.length || want.some((text, i) => text !== have[i])) {
    return `${fn} in ${name}: ${HOW_TO_FIX}`;
  }
  return null;
}

/** The checks of the production drift script, as [signature, token]. */
export function driftTokens(): (fn: string) => string[] {
  const drift = read(path.resolve(here, '../../../../../scripts/verify-prod-function-drift.sh'));
  const from = drift.indexOf('CHECKS=(\n');
  const checks = drift.slice(from, drift.indexOf('\n)\n', from)).split('\n')
    .map((l) => l.trim()).filter((l) => l.startsWith('"')).map((l) => l.slice(1, -1).split('|') as [string, string]);
  return (fn) => checks.filter(([sig]) => sig.startsWith(`screening_v2.${fn}(`)).map(([, token]) => token);
}
