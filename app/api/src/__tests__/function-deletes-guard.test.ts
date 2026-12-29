/**
 * No database function deletes or updates without a condition.
 *
 * The API's database connections load `safeupdate`, which refuses such a statement, also inside a function.
 * The databases of the tests do not load it: the function passes every test there and fails in production.
 * This reads the newest declaration of every function in the migrations. Emptying a table on purpose is
 * `delete from t where true`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations');
const DECLARATION = /create\s+(?:or\s+replace\s+)?function\s+([a-z_0-9.]+)\s*\(([\s\S]*?)(\$[a-z_0-9]*\$)([\s\S]*?)\3/gi;
const STATEMENT = /\b(?:delete\s+from\s+(?:only\s+)?[a-z_0-9."]+|update\s+(?:only\s+)?[a-z_0-9."]+(?:\s+(?:as\s+)?[a-z_0-9]+)?\s+set\b)/gi;

/**
 * The code without its texts and comments, read from left to right: two dashes inside a text start no comment.
 * An `execute` of a text that deletes or updates is kept as DYNAMIC, because its condition cannot be judged here.
 */
function plain(body: string): string {
  return body
    .replace(/\bexecute\s+(?:format\s*\(\s*)?'\s*(?:delete\s+from|update)\b/gi, "DYNAMIC '")
    .replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith("'") ? "''" : ' '));
}

/** Whether a `where` stands in this statement itself: not in a sub-query, nor after the bracket it stands in. */
function hasOwnWhere(rest: string): boolean {
  let depth = 0;
  for (const [token] of rest.matchAll(/[()]|\bwhere\b/gi)) {
    if (token === '(') depth += 1;
    else if (token === ')') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (depth === 0) return true;
  }
  return false;
}

/** The statements of a body that name no condition of their own. */
function unbounded(body: string): string[] {
  const found: string[] = [];
  for (const part of plain(body).split(';')) {
    if (/\bDYNAMIC\b/.test(part)) found.push('a delete or update inside execute');
    for (const match of part.matchAll(STATEMENT)) {
      if (!hasOwnWhere(part.slice(match.index))) found.push(match[0].replace(/\s+/g, ' '));
    }
  }
  return found;
}

/** The newest body of every function, by name and parameters. */
function newestBodies(files: ReadonlyArray<{ name: string; sql: string }>): Map<string, { file: string; body: string }> {
  const newest = new Map<string, { file: string; body: string }>();
  for (const { name, sql } of files) {
    for (const [, fn, head, , body] of sql.matchAll(DECLARATION)) {
      const parameters = (head ?? '').split(')')[0]!.replace(/\s+/g, ' ').trim().toLowerCase();
      newest.set(`${fn!.toLowerCase()}(${parameters})`, { file: name, body: body! });
    }
  }
  return newest;
}

const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
  .map((name) => ({ name, sql: readFileSync(path.join(DIR, name), 'utf8').replace(/\r\n/g, '\n') }));

describe('deletes and updates inside database functions', () => {
  it('sees what it has to see', () => {
    expect(unbounded('begin delete from screening_v2.t; end')).toEqual(['delete from screening_v2.t']);
    expect(unbounded('update screening_v2.t x set a = 1;')).toEqual(['update screening_v2.t x set']);
    expect(unbounded("delete from t; -- where\n")).toEqual(['delete from t']);
    expect(unbounded("update t set a = 'where';")).toEqual(['update t set']);
    expect(unbounded('delete from t where true; update t set a = 1 where b = 2;')).toEqual([]);
    expect(unbounded('select 1 from t for update; insert into t values (1) on conflict (a) do update set a = 2;')).toEqual([]);
    // A condition that belongs to something else does not count.
    expect(unbounded('delete from t using (select 1 from u where a = 1) q;')).toEqual(['delete from t']);
    expect(unbounded('update t set a = (select b from u where u.id = 1);')).toEqual(['update t set']);
    expect(unbounded('with d as (delete from t returning *) select * from d where x = 1;')).toEqual(['delete from t']);
    expect(unbounded('with d as (delete from t where a = 1 returning *) select * from d;')).toEqual([]);
    expect(unbounded("x := '--'; delete from t;")).toEqual(['delete from t']);
    for (const text of ["execute 'delete from t';", "execute format('delete from %I', x);", "execute 'update t set a = 1';"]) {
      expect(unbounded(text)).toEqual(['a delete or update inside execute']);
    }
    const bodies = newestBodies([
      { name: '1.sql', sql: 'create function s.f(a int) returns void as $$ delete from t; $$;' },
      { name: '2.sql', sql: 'create or replace function s.f(a int) returns void as $$ delete from t where true; $$;' },
    ]);
    expect([...bodies.values()].map((b) => b.file)).toEqual(['2.sql']);
  });

  it('every one of them has a condition', () => {
    const newest = newestBodies(files);
    expect(newest.size).toBeGreaterThan(700);
    const wrong = [...newest].flatMap(([fn, { file, body }]) => unbounded(body).map((s) => `${file} ${fn}: ${s}`));
    expect(wrong).toEqual([]);
  });
});
