/**
 * scripts/verify-prod-function-drift.sh, run for real against a stand-in for the Supabase command.
 *
 * The script proves, before any app deploys, that production runs the function bodies the repository
 * expects. It sends ONE query for its whole list. These tests hold that this is as strict as one query
 * per function was: every check is asked, a wrong, missing or unreadable answer fails and names its
 * function, and an answer with too few or too many rows never passes.
 *
 * No database is used: the stand-in records the query and prints a prepared answer.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = path.join(ROOT, 'scripts/verify-prod-function-drift.sh');
const TEXT = readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n');
const CHECKS = /CHECKS=\(\n([\s\S]*?)\n\)/.exec(TEXT)![1].split('\n').map((line) => {
  const m = /^ {2}"([^"|]+)\|([^"]+)"$/.exec(line);
  if (!m) throw new Error(`unreadable check: ${line}`);
  return { fn: m[1], token: m[2] };
});
const posix = (p: string) => p.replace(/\\/g, '/');

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'drift-'));
  const npx = path.join(dir, 'npx');
  writeFileSync(npx, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> '${posix(path.join(dir, 'calls'))}'`,
    `printf '%s\\n' "$(<'${posix(path.join(dir, 'answer'))}')"`,
    'exit "$STAND_IN_EXIT"',
  ].join('\n'));
  chmodSync(npx, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(answer: string, exit = 0, more: Record<string, string> = {}) {
  const calls = path.join(dir, 'calls');
  rmSync(calls, { force: true });
  writeFileSync(path.join(dir, 'answer'), answer);
  const env = {
    ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}`,
    SUPABASE_DB_URL: 'postgres://stand-in', SUPABASE_WORKDIR: '', STAND_IN_EXIT: String(exit), SUPABASE_CLI_BIN: '', ...more,
  };
  const r = spawnSync('bash', [posix(SCRIPT)], { encoding: 'utf8', env });
  return {
    code: r.status, ok: r.stdout, errors: r.stderr.split('\n').filter((l) => l.startsWith('::error::')),
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [],
  };
}

type Row = { drift_row: unknown };
const good = (): Row[] => CHECKS.map((_c, i) => ({ drift_row: `${i + 1}:${100 + i}` }));
const json = (rows: Row[]) => JSON.stringify(rows, null, 2);
const at = (fn: string) => CHECKS.findIndex((c) => c.fn.startsWith(`screening_v2.${fn}(`));
const HALT = at('claim_voice_worker');

describe('one query', () => {
  it('asks for every check once, by number, with its own function and token', () => {
    const { calls } = run(json(good()));
    expect(calls).toHaveLength(1);
    const [head, values] = calls[0].split(' from (values ');
    expect(head).toBe(
      '--yes supabase@2.118.0 db query --db-url postgres://stand-in --output-format json '
      + "select c.n || ':' || coalesce(position(c.token in pg_get_functiondef(to_regprocedure(c.fn)))::text, 'missing') as drift_row",
    );
    const quoted = (s: string) => `'${s.replace(/'/g, "''")}'`;
    expect(values).toBe(`${CHECKS.map((c, i) => `(${i + 1},${quoted(c.fn)},${quoted(c.token)})`).join(',')}) as c(n, fn, token) order by c.n`);
  }, 60_000);

  it('goes to the checked command line when the deploy job hands one over, and to nothing else', () => {
    const { calls, code } = run(json(good()), 0, { SUPABASE_CLI_BIN: posix(path.join(dir, 'npx')) });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^db query --db-url postgres:\/\/stand-in --output-format json select /);
    expect(run(json(good()), 0, { SUPABASE_CLI_BIN: posix(path.join(dir, 'gone')) }).code).toBe(1);
  }, 60_000);

  it('only reads', () => {
    expect(TEXT.match(/db query/g)!.length).toBeGreaterThan(0);
    expect(TEXT.slice(TEXT.indexOf('\n)\n'))).not.toMatch(/\b(insert|update|delete|create|alter|drop|truncate|grant|revoke)\b/i);
  });
});

describe('the answer', () => {
  it('passes when every function is right, in any row order and on one line', () => {
    for (const answer of [json(good()), JSON.stringify({ rows: good().reverse() })]) {
      const r = run(answer);
      expect(r.errors).toEqual([]);
      expect(r.code).toBe(0);
      expect(r.ok.split('\n').filter((l) => l.startsWith('ok '))).toEqual(
        CHECKS.map((c, i) => `ok ${c.fn} contains ${c.token} (position ${100 + i})`),
      );
      expect(r.ok).toContain(`verify-prod-function-drift: all ${CHECKS.length} check(s) passed`);
    }
  }, 60_000);

  const { fn, token } = CHECKS[HALT];
  const last = CHECKS[CHECKS.length - 1];
  const unreadable = `::error::drift check got no readable position for ${fn} (db-url)`;
  const count = (n: number) => `::error::drift check expected ${CHECKS.length} rows and got ${n} (db-url)`;
  const change = (drift_row: unknown) => json(good().map((r, i) => (i === HALT ? { drift_row } : r)));
  it.each<[string, string, string[]]>([
    ['one function altered', change(`${HALT + 1}:0`), [`::error::PROD FUNCTION DRIFT: ${fn} does not contain ${token} (position 0)`]],
    ['one function missing', change(`${HALT + 1}:missing`), [`::error::PROD FUNCTION DRIFT: ${fn} does not exist, so it does not contain ${token}`]],
    ['one row short', json(good().slice(0, -1)), [count(CHECKS.length - 1), `::error::drift check got no readable position for ${last.fn} (db-url)`]],
    ['one row unreadable', change(`${HALT + 1}:abc`), [unreadable]],
    ['one row null', change(null), [unreadable]],
    ['one row empty', change(`${HALT + 1}:`), [unreadable]],
    ['a negative position', change(`${HALT + 1}:-5`), [unreadable]],
    ['one row too many', json([...good(), { drift_row: `${CHECKS.length + 1}:7` }]), [`::error::drift check got an unexpected row for check ${CHECKS.length + 1} (db-url)`, count(CHECKS.length + 1)]],
    ['a row twice instead of another', change('1:7'), ['::error::drift check got an unexpected row for check 1 (db-url)', unreadable]],
  ])('fails and names the function: %s', (_what, answer, errors) => {
    const r = run(answer);
    expect(r.errors).toEqual(errors);
    expect(r.code).toBe(1);
    expect(r.ok).not.toContain('passed');
  }, 60_000);

  it('one wrong function does not hide the others', () => {
    const rows = good();
    rows[0] = { drift_row: '1:missing' };
    rows[HALT] = { drift_row: `${HALT + 1}:0` };
    const r = run(json(rows));
    expect(r.errors).toHaveLength(2);
    expect(r.ok.split('\n').filter((l) => l.startsWith('ok '))).toHaveLength(CHECKS.length - 2);
  }, 60_000);

  it.each([['not JSON', 'connection refused'], ['nothing', ''], ['an empty list', '[]']])('fails for every function on %s', (_what, answer) => {
    const r = run(answer);
    expect(r.code).toBe(1);
    expect(r.errors).toHaveLength(CHECKS.length + 1);
  }, 60_000);

  it('fails when the command fails, even with a good answer', () => {
    const r = run(json(good()), 1);
    expect(r.code).toBe(1);
    expect(r.errors).toEqual([`::error::drift check could not query the ${CHECKS.length} functions (db-url); none was checked`]);
  }, 60_000);
});
