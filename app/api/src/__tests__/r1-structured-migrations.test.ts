/**
 * Static guarantees for the two structured Lexy bot migrations of slice S1 (design v3, section 2.7):
 * `NNNN_r1_structured_bots.sql` (tables, round columns, pin trigger, functions of 2.6) and
 * `NNNN+1_r1_structured_phases.sql` (the transcript phase CHECK and r1_settle_attempt). The
 * behaviour runs on real SQL in app/supabase/tests/r1_structured_bots_assert.sql and
 * r1_structured_phases_assert.sql (CI). Here:
 *
 *   - the two files exist, once each, consecutive, after 0231, with the `_r1_` infix;
 *   - both are forward-only and re-runnable (lock_timeout, `if not exists`, drop-before-add,
 *     CHECKs `not valid` then `validate`, `create or replace`, no data rewritten);
 *   - every function is security definer with only the pinned search_path, closed to client roles;
 *     every new table has RLS on, no policy, no client grant;
 *   - the read-only resolver takes no lock, the pin locks only the round, attach takes the job lock;
 *   - r1_settle_attempt is the latest earlier definition VERBATIM except one marked hunk in its
 *     counting expression: a pinned (structured) round counts only from `qualify` / `core`, every other
 *     round keeps 0159's list (ruling R2); the phase CHECK gains exactly `intro`, `qualify`, `core`, in
 *     the one phases migration (ruling R1);
 *   - neither touches the usage ledger, the admission hold, Meet bookings, Recall or any phone object;
 *   - the assert scripts are rolled-back, labelled and wired into a CI runner.
 *
 * Until the builder's migrations are merged, the first test fails with the missing file names
 * (every other test fails with the same message); nothing here crashes on a missing file.
 *
 * Optional: with R1_STRUCTURED_PGLITE naming a folder whose node_modules holds @electric-sql/pglite,
 * the last block applies every migration, both structured migrations a SECOND time (re-runnable),
 * then each assert script twice. Skipped otherwise.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '../../../..');
const MIGRATIONS = path.join(REPO, 'app/supabase/migrations');
const TESTS = path.join(REPO, 'app/supabase/tests');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readMigration = (name: string): string => lf(readFileSync(path.join(MIGRATIONS, name), 'utf8'));
const numbered = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const BOTS_RE = /^(\d{4})_r1_structured_bots\.sql$/;
const PHASES_RE = /^(\d{4})_r1_structured_phases\.sql$/;
const LAST_ON_MAIN = '0231';

function findOne(re: RegExp, what: string): string {
  const hits = numbered().filter((f) => re.test(f));
  if (hits.length !== 1) {
    throw new Error(`expected exactly one ${what} migration (pattern ${re}), found ${hits.length}: ${hits.join(', ') || 'none'}`
      + ' (the structured bots migrations of slice S1 are not in this tree)');
  }
  return hits[0]!;
}
const bots = (): { file: string; sql: string } => {
  const file = findOne(BOTS_RE, 'NNNN_r1_structured_bots.sql');
  return { file, sql: readMigration(file) };
};
const phases = (): { file: string; sql: string } => {
  const file = findOne(PHASES_RE, 'NNNN_r1_structured_phases.sql');
  return { file, sql: readMigration(file) };
};

const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim();
/** The text outside every dollar-quoted body, comments removed, lower case. */
const topLevel = (sql: string): string =>
  stripComments(sql).replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gi, '$$$$').toLowerCase();
/** Text with every single-quoted literal emptied (comment texts may name anything). */
const noStrings = (sql: string): string => sql.replace(/'(?:[^']|'')*'/g, "''");
/** Top-level statements (split on `;` outside dollar quotes), whitespace collapsed. */
const statements = (sql: string): string[] =>
  topLevel(sql).split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);

/** Bodies of the top-level `do $tag$ ... $tag$` blocks (comments removed). */
function doBlocks(sql: string): string[] {
  const text = stripComments(sql);
  const out: string[] = [];
  const re = /(^|;)\s*do\s+(\$[a-z_]*\$)([\s\S]*?)\2/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[3]!);
  return out;
}
/** Ruling R5.1: the one allowed top-level DO adds a foreign key once, behind a catalogue check. */
const isAddForeignKeyOnce = (body: string): boolean =>
  /\bpg_constraint\b/i.test(body)
  && /\badd\s+constraint\s+[a-z0-9_]+\s+foreign\s+key\b/i.test(body)
  && !/\b(insert\s+into|update\s+screening_v2\.|delete\s+from|truncate)\b/i.test(body)
  && !/\bdrop\s+(table|column|constraint)\b/i.test(body);

type Fn = { name: string; statement: string; header: string; body: string };
/** Every `create or replace function screening_v2.X(` statement: header (up to the body), body. */
function functions(sql: string): Fn[] {
  const out: Fn[] = [];
  const text = stripComments(sql);
  const re = /create\s+or\s+replace\s+function\s+screening_v2\.([a-z0-9_]+)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index;
    const as = /\bas\s+(\$[a-z_]*\$)/gi;
    as.lastIndex = start;
    const tag = as.exec(text);
    if (!tag) throw new Error(`${m[1]}: no dollar-quoted body`);
    const bodyStart = tag.index + tag[0].length;
    const bodyEnd = text.indexOf(tag[1]!, bodyStart);
    if (bodyEnd === -1) throw new Error(`${m[1]}: unterminated body`);
    const end = text.indexOf(';', bodyEnd);
    out.push({
      name: m[1]!.toLowerCase(),
      statement: text.slice(start, end + 1),
      header: text.slice(start, tag.index + tag[0].length),
      body: text.slice(bodyStart, bodyEnd),
    });
    re.lastIndex = end;
  }
  return out;
}
const fnOf = (sql: string, name: string): Fn => {
  const hits = functions(sql).filter((f) => f.name === name);
  if (hits.length !== 1) throw new Error(`${name} declared ${hits.length} times`);
  return hits[0]!;
};
const isTriggerFn = (f: Fn): boolean => /returns\s+trigger/i.test(f.header);

const DESIGN_FUNCTIONS = [
  'r1_bot_publish', 'r1_bot_set_status', 'r1_bot_archive', 'r1_bot_attach_job', 'r1_bot_detach_job',
  'r1_bot_booked_count', 'r1_send_round_with_bot', 'r1_structured_bot_for_round', 'r1_structured_pin_round',
  'r1_structured_return_start', 'r1_structured_sweep_rounds', 'r1_structured_tie_rounds', 'r1_structured_record_run',
];
const NEW_TABLES = ['r1_bots', 'r1_bot_versions', 'r1_bot_job_attachments', 'r1_round_preparations', 'r1_structured_runs'];
const ROLEPLAY_PHASES = ['opening', 'icebreaker', 'transition', 'roleplay', 'aside', 'roleplay_exit', 'wrapup', 'closing'];
const ROW_LOCK = /\bfor\s+(no\s+key\s+)?(update|share|key\s+share)\b/gi;

describe('structured bots migrations: files', () => {
  it('both migrations exist, once each, consecutive, after 0231, with the _r1_ infix', () => {
    const b = findOne(BOTS_RE, 'NNNN_r1_structured_bots.sql');
    const p = findOne(PHASES_RE, 'NNNN_r1_structured_phases.sql');
    const nb = b.slice(0, 4);
    const np = p.slice(0, 4);
    expect(nb > LAST_ON_MAIN, `${b} must come after ${LAST_ON_MAIN}`).toBe(true);
    expect(Number(np)).toBe(Number(nb) + 1);
    expect(numbered().filter((f) => f.startsWith(`${nb}_`))).toEqual([b]);
    expect(numbered().filter((f) => f.startsWith(`${np}_`))).toEqual([p]);
    expect(b).toMatch(/^\d{4}_r1_/);
    expect(p).toMatch(/^\d{4}_r1_/);
  });

  it('each opens with a header comment and sets a LOCAL lock_timeout before any DDL', () => {
    for (const { file, sql } of [bots(), phases()]) {
      expect(sql.startsWith('-- '), file).toBe(true);
      const at = sql.indexOf("set local lock_timeout = '10s';");
      expect(at, file).toBeGreaterThan(-1);
      const firstDdl = topLevel(sql).search(/\b(create|alter|drop|revoke|grant|comment)\b/);
      expect(topLevel(sql).indexOf("set local lock_timeout = '10s'"), file).toBeLessThan(firstDdl);
    }
  });
});

describe('structured bots migrations: forward-only and re-runnable', () => {
  it('rewrites no data and drops nothing but constraints and triggers it re-creates', () => {
    for (const { file, sql } of [bots(), phases()]) {
      for (const body of doBlocks(sql)) {
        expect(isAddForeignKeyOnce(body), `${file}: a top-level DO block may only add a foreign key once (R5.1): ${body.slice(0, 200)}`).toBe(true);
      }
      for (const s of statements(sql)) {
        expect(s, `${file}: ${s.slice(0, 120)}`).not.toMatch(/^(insert|update|delete|truncate)\b/);
        expect(s, `${file}: ${s.slice(0, 120)}`).not.toMatch(/\bdrop\s+(table|column|schema|view|type|index|policy|function)\b/);
        expect(s, `${file}: ${s.slice(0, 120)}`).not.toMatch(/\balter\s+column\b/);
      }
    }
  });

  it('uses only re-runnable forms: if not exists, create or replace, drop-if-exists before add and create trigger', () => {
    for (const { file, sql } of [bots(), phases()]) {
      const stmts = statements(sql);
      for (const s of stmts) {
        if (/^create\s+table\b/.test(s)) expect(s, file).toMatch(/^create table if not exists /);
        if (/^create\s+(unique\s+)?index\b/.test(s)) expect(s, file).toMatch(/^create (unique )?index if not exists /);
        if (/^create\s+function\b/.test(s)) throw new Error(`${file}: bare create function: ${s.slice(0, 80)}`);
        for (const col of s.matchAll(/\badd\s+column\s+(?!if not exists)([a-z0-9_]+)/g)) {
          throw new Error(`${file}: add column without if not exists: ${col[1]}`);
        }
      }
      const text = stmts.join(';\n');
      for (const add of text.matchAll(/\badd\s+constraint\s+([a-z0-9_]+)/g)) {
        const drop = text.indexOf(`drop constraint if exists ${add[1]}`);
        expect(drop, `${file}: ${add[1]} is added without a drop constraint if exists before it`).toBeGreaterThan(-1);
        expect(drop, `${file}: ${add[1]}`).toBeLessThan(add.index!);
      }
      // `create or replace trigger` is re-runnable on its own (R5.4; 0122, 0208, 0216).
      for (const trg of text.matchAll(/\bcreate\s+trigger\s+([a-z0-9_]+)/g)) {
        const drop = text.indexOf(`drop trigger if exists ${trg[1]}`);
        expect(drop, `${file}: trigger ${trg[1]} without a drop trigger if exists before it`).toBeGreaterThan(-1);
        expect(drop, `${file}: trigger ${trg[1]}`).toBeLessThan(trg.index!);
      }
    }
  });

  it('adds every top-level CHECK `not valid`, then validates it', () => {
    for (const { file, sql } of [bots(), phases()]) {
      const stmts = statements(sql);
      for (const s of stmts) {
        const m = /\badd\s+constraint\s+([a-z0-9_]+)\s+check\b/.exec(s);
        if (!m) continue;
        expect(s, `${file}: ${m[1]} must be added not valid`).toMatch(/\bnot valid$/);
        expect(stmts.some((t) => t.includes(`validate constraint ${m[1]}`)), `${file}: ${m[1]} is never validated`).toBe(true);
      }
    }
  });
});

describe('structured bots migration: objects and hygiene', () => {
  it('declares every function of design 2.6, and r1_settle_attempt / r1_send_round are not re-declared here', () => {
    const names = functions(bots().sql).map((f) => f.name);
    for (const name of DESIGN_FUNCTIONS) expect(names, name).toContain(name);
    expect(names).not.toContain('r1_settle_attempt');
    expect(names).not.toContain('r1_send_round');
    expect(names).not.toContain('r1_admit_attempt');
  });

  it('every function is security definer with only `set search_path = pg_catalog, screening_v2` (trigger functions may be invoker and pin pg_catalog alone)', () => {
    for (const f of functions(bots().sql)) {
      const sets = [...f.header.matchAll(/\bset\s+([a-z_.]+)\s*(=|to)\s*([^\n]*?)(?=\s+as\s+\$|\n|$)/gi)];
      for (const s of sets) {
        expect(s[1]!.toLowerCase(), `${f.name}: only search_path may be SET`).toBe('search_path');
        const allowed = isTriggerFn(f) ? ['pg_catalog', 'pg_catalog, screening_v2'] : ['pg_catalog, screening_v2'];
        expect(allowed, `${f.name}: search_path ${s[3]}`).toContain(s[3]!.trim().toLowerCase());
      }
      if (isTriggerFn(f)) continue;
      expect(f.header, `${f.name} security definer`).toMatch(/\bsecurity\s+definer\b/i);
      expect(sets.length, `${f.name} pins search_path`).toBe(1);
    }
  });

  it('every non-trigger function is revoked from public, anon, authenticated; the design functions are granted to service_role', () => {
    const stmts = statements(bots().sql);
    for (const f of functions(bots().sql).filter((x) => !isTriggerFn(x))) {
      const revoke = stmts.find((s) => s.startsWith('revoke') && s.includes(`function screening_v2.${f.name}(`));
      expect(revoke, `${f.name}: revoke`).toBeDefined();
      for (const role of ['public', 'anon', 'authenticated']) expect(revoke!, `${f.name}: ${role}`).toMatch(new RegExp(`\\b${role}\\b`));
      const grant = stmts.find((s) => s.startsWith('grant execute') && s.includes(`function screening_v2.${f.name}(`));
      if (grant) expect(grant, f.name).toMatch(/to service_role$/);
      // R5.3: internal helpers no API role calls (r1_structured_round_job, ...) carry no grant.
      if (!DESIGN_FUNCTIONS.includes(f.name)) continue;
      expect(grant, `${f.name}: grant`).toBeDefined();
      expect(grant!, f.name).toMatch(/to service_role$/);
    }
  });

  it('every new table: created if not exists, RLS on, no policy, closed to client roles, granted to service_role', () => {
    const { sql } = bots();
    const stmts = statements(sql);
    expect(topLevel(sql)).not.toMatch(/\bcreate\s+policy\b/);
    expect(topLevel(sql)).not.toMatch(/\bgrant\b[^;]*\bto\s+(anon|authenticated|public)\b/);
    for (const t of NEW_TABLES) {
      expect(stmts.some((s) => new RegExp(`^create table if not exists screening_v2\\.${t}\\s*\\(`).test(s)), t).toBe(true);
      expect(stmts).toContain(`alter table screening_v2.${t} enable row level security`);
      const revoke = stmts.find((s) => s.startsWith('revoke all on') && new RegExp(`screening_v2\\.${t}\\b`).test(s));
      expect(revoke, `${t}: revoke`).toBeDefined();
      expect(revoke!).toMatch(/from public, anon, authenticated/);
      expect(stmts.some((s) => s.startsWith('grant') && new RegExp(`screening_v2\\.${t}\\b`).test(s) && s.endsWith('to service_role')), `${t}: grant`).toBe(true);
    }
    // R6: r1_bots is updatable by service_role column by column only; never status / latest / archived.
    const tableWideUpdate = stmts.filter((s) => /^grant\b[^(]*\b(update|all)\b[^(]*\bon\s+(table\s+)?[^;]*screening_v2\.r1_bots\b/.test(s)
      && !/\bupdate\s*\(/.test(s));
    expect(tableWideUpdate, 'table-wide UPDATE/ALL on r1_bots').toEqual([]);
    const columnGrant = stmts.find((s) => /^grant\b.*\bupdate\s*\(/.test(s) && /screening_v2\.r1_bots\b/.test(s));
    expect(columnGrant, 'column-level UPDATE grant on r1_bots').toBeDefined();
    const cols = /\bupdate\s*\(([^)]*)\)/.exec(columnGrant!)![1]!.split(',').map((c) => c.trim());
    for (const c of ['draft_script', 'draft_scorecard', 'draft_revision', 'draft_valid']) expect(cols, c).toContain(c);
    for (const c of ['status', 'latest_version_id', 'archived_at', 'archived_by']) expect(cols, c).not.toContain(c);
  });

  it('adds the round and attempt columns with if not exists, the pin CHECK and the two triggers', () => {
    const t = topLevel(bots().sql);
    const TS = '(timestamptz|timestamp with time zone)';
    for (const col of ['r1_bot_id uuid', 'r1_bot_version_id uuid', `r1_bot_resolved_at ${TS}`, 'r1_bot_tie_source text']) {
      expect(t.replace(/\s+/g, ' '), col).toMatch(new RegExp(`add column if not exists ${col}\\b`));
    }
    expect(t.replace(/\s+/g, ' ')).toMatch(new RegExp(`add column if not exists r1_start_returned_at ${TS}\\b`));
    expect(t).toMatch(/r1_bot_tie_source\s+in\s*\(\s*'send'\s*,\s*'job'\s*\)/);
    expect(t).toMatch(/add\s+constraint\s+chk_interview_rounds_bot_pin\b/);
    expect(t).toMatch(/create\s+(or\s+replace\s+)?trigger\s+trg_r1_bot_versions_immutable\s+before\s+(update\s+or\s+delete|delete\s+or\s+update)\s+on\s+screening_v2\.r1_bot_versions/);
    expect(t).toMatch(/create\s+(or\s+replace\s+)?trigger\s+trg_interview_rounds_bot_pin_locked\s+before\s+update[^;]*on\s+screening_v2\.interview_rounds/);
  });

  it('content_sha has a plain index, never a unique one (M7); one live attachment per job', () => {
    const stmts = statements(bots().sql);
    expect(stmts.some((s) => /^create index if not exists \S+ on screening_v2\.r1_bot_versions\s*(using btree\s*)?\(\s*bot_id\s*,\s*content_sha\s*\)/.test(s))).toBe(true);
    expect(stmts.filter((s) => /unique/.test(s) && /content_sha/.test(s) && /index/.test(s))).toEqual([]);
    expect(stmts.some((s) => /^create unique index if not exists \S+ on screening_v2\.r1_bot_job_attachments\s*(using btree\s*)?\(\s*provider\s*,\s*external_job_id\s*\)\s*where\s*\(?\s*detached_at is null/.test(s))).toBe(true);
  });

  it('the release-1 length: the table allows 10..60, r1_bot_publish refuses above 30', () => {
    const t = flat(bots().sql).toLowerCase();
    expect(t).toMatch(/max_minutes\s+integer\b[^,]*\bdefault\s+30\b/);
    expect(t).toMatch(/max_minutes\s+between\s+10\s+and\s+60|max_minutes\s*>=\s*10\s+and\s+max_minutes\s*<=\s*60/);
    expect(fnOf(bots().sql, 'r1_bot_publish').body).toMatch(/\b30\b/);
  });
});

describe('structured bots migration: locks', () => {
  it('r1_structured_bot_for_round is stable and takes no lock (no row lock, no advisory lock, no write)', () => {
    const f = fnOf(bots().sql, 'r1_structured_bot_for_round');
    expect(f.header).toMatch(/\bstable\b/i);
    expect(f.body.match(ROW_LOCK)).toBeNull();
    expect(f.body).not.toMatch(/pg_advisory|lock\s+table/i);
    expect(f.body).not.toMatch(/\b(insert\s+into|update\s+screening_v2|delete\s+from)\b/i);
  });

  it('r1_structured_pin_round locks the round only: one `for update`, on interview_rounds; no advisory lock', () => {
    const body = fnOf(bots().sql, 'r1_structured_pin_round').body;
    const locks = [...body.matchAll(ROW_LOCK)];
    expect(locks.length).toBe(1);
    const lockedStatement = body.slice(body.lastIndexOf(';', locks[0]!.index!) + 1, locks[0]!.index!);
    expect(lockedStatement).toMatch(/from\s+screening_v2\.interview_rounds\b/i);
    expect(body).not.toMatch(/pg_advisory/i);
  });

  it('r1_bot_attach_job takes an advisory lock on the job', () => {
    expect(fnOf(bots().sql, 'r1_bot_attach_job').body).toMatch(/pg_advisory_xact_lock/i);
  });

  it('the sweep and the booked count are read only', () => {
    for (const name of ['r1_structured_sweep_rounds', 'r1_bot_booked_count']) {
      const body = fnOf(bots().sql, name).body;
      expect(body, name).not.toMatch(/\b(insert\s+into|update\s+screening_v2\.|delete\s+from)\b/i);
      expect(body.match(ROW_LOCK), name).toBeNull();
    }
  });

  it('r1_send_round_with_bot calls the unchanged r1_send_round', () => {
    expect(fnOf(bots().sql, 'r1_send_round_with_bot').body).toMatch(/screening_v2\.r1_send_round\s*\(/);
  });
});

describe('structured phases migration', () => {
  const quotedIn = (text: string): string[] => [...text.matchAll(/'([^']*)'/g)].map((x) => x[1]!);
  const OLD_LIST = "t.phase in ('transition', 'roleplay', 'aside', 'roleplay_exit', 'wrapup', 'closing')";

  it('declares exactly one function, r1_settle_attempt, and alters only transcript_turns', () => {
    const { sql } = phases();
    expect(functions(sql).map((f) => f.name)).toEqual(['r1_settle_attempt']);
    const altered = [...topLevel(sql).matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]);
    expect([...new Set(altered)]).toEqual(['transcript_turns']);
    expect(topLevel(sql)).not.toMatch(/\bcreate\s+(table|trigger|index|unique\s+index)\b/);
  });

  it('r1_settle_attempt is 0159 verbatim except one hunk in the counting expression: pinned rounds count from qualify / core only (R2)', () => {
    const { file, sql } = phases();
    const earlier = numbered().filter((f) => f < file && readMigration(f).includes('create or replace function screening_v2.r1_settle_attempt('));
    expect(earlier.at(-1)).toBe('0159_r1_meet_media_off.sql');
    const before = flat(fnOf(readMigration(earlier.at(-1)!), 'r1_settle_attempt').statement);
    const after = flat(fnOf(sql, 'r1_settle_attempt').statement);
    expect(after).not.toBe(before);
    // The one changed span (common prefix and suffix removed) must lie inside 0159's counting
    // expression `v_counted := ... ;`, the statement before `if v_counted and v_round.attempts_counted`.
    let pre = 0;
    while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre++;
    let suf = 0;
    while (suf < before.length - pre && suf < after.length - pre
      && before[before.length - 1 - suf] === after[after.length - 1 - suf]) suf++;
    const exprStart = before.indexOf('v_counted := p_outcome = ');
    const exprEnd = before.indexOf('if v_counted and v_round.attempts_counted');
    expect(exprStart, 'counting expression of 0159').toBeGreaterThan(-1);
    expect(exprEnd).toBeGreaterThan(exprStart);
    expect(pre, 'a change before the counting expression').toBeGreaterThanOrEqual(exprStart);
    expect(before.length - suf, 'a change after the counting expression').toBeLessThanOrEqual(exprEnd);
    const oldExpr = before.slice(exprStart, exprEnd);
    const newExpr = after.slice(exprStart, after.length - (before.length - exprEnd));
    // Role-play keeps 0159's list as written; the structured branch keys on the pinned version and
    // adds exactly `qualify` and `core`, nothing else.
    expect(oldExpr).toContain(OLD_LIST);
    expect(newExpr, 'the role-play list stays exactly as 0159 wrote it').toContain(OLD_LIST);
    expect(newExpr, 'the branch keys on the pinned version').toMatch(/\br1_bot_version_id\b/);
    const added = [...new Set(quotedIn(newExpr))].filter((q) => !quotedIn(oldExpr).includes(q)).sort();
    expect(added).toEqual(['core', 'qualify']);
    expect(quotedIn(newExpr)).not.toContain('intro');
  });

  it('restates r1_settle_attempt grants: revoked from client roles, executable by service_role', () => {
    const t = flat(phases().sql).toLowerCase();
    expect(t).toContain('revoke all on function screening_v2.r1_settle_attempt(uuid, text, timestamptz) from public, anon, authenticated;');
    expect(t).toContain('grant execute on function screening_v2.r1_settle_attempt(uuid, text, timestamptz) to service_role;');
  });

  it('the phase CHECK is the 8 role-play phases plus exactly intro, qualify and core', () => {
    const t = flat(phases().sql).toLowerCase();
    const m = /add constraint chk_transcript_turns_phase check \(phase in \(([^)]*)\)\)/.exec(t);
    expect(m, 'add constraint chk_transcript_turns_phase check (phase in (...))').not.toBeNull();
    const list = [...m![1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!);
    expect([...list].sort()).toEqual([...ROLEPLAY_PHASES, 'intro', 'qualify', 'core'].sort());
    expect(t).toContain('drop constraint if exists chk_transcript_turns_phase');
    expect(t).toContain('validate constraint chk_transcript_turns_phase');
  });
});

describe('structured phases: one migration only (R1)', () => {
  it('there are exactly two r1_structured migrations; the phase CHECK lives only in the phases one', () => {
    expect(numbered().filter((f) => /_r1_structured_/.test(f))).toEqual([bots().file, phases().file]);
    expect(noStrings(topLevel(bots().sql))).not.toMatch(/chk_transcript_turns_phase|\btranscript_turns\b/);
  });

  it('drop, add not valid and validate of the phase CHECK are together, and the header names the ACCESS EXCLUSIVE lock', () => {
    const stmts = statements(phases().sql);
    const at = (needle: string) => stmts.findIndex((s) => s.includes(needle));
    const drop = at('drop constraint if exists chk_transcript_turns_phase');
    const add = at('add constraint chk_transcript_turns_phase');
    const validate = at('validate constraint chk_transcript_turns_phase');
    expect(drop).toBeGreaterThan(-1);
    expect(add - drop, 'add right after (or in the same statement as) the drop').toBeGreaterThanOrEqual(0);
    expect(add - drop).toBeLessThanOrEqual(1);
    expect(validate).toBe(add + 1);
    expect(stmts[add]).toMatch(/\bnot valid$/);
    const header = phases().sql.split('\n').filter((l) => l.startsWith('--')).join(' ');
    expect(header).toMatch(/access exclusive/i);
  });
});

describe('structured bots migrations: what they must not touch', () => {
  it('no usage ledger, admission hold, settings, Meet booking or role-play admission change', () => {
    for (const { file, sql } of [bots(), phases()]) {
      const t = noStrings(topLevel(sql));
      expect(t, file).not.toMatch(/chk_r1_usage_event_bounds|r1_usage_ledger|admission_hold/);
      expect(t, file).not.toMatch(/\balter\s+table\s+screening_v2\.(r1_settings|r1_meet_bookings|r1_budget_month|r1_usage_ledger)\b/);
      const declared = functions(sql).map((f) => f.name);
      for (const name of declared) {
        // Exact names (R5.5: r1_send_round_with_bot is ours), and the r1_meet_ / r1_capacity_ families.
        expect(name, file).not.toMatch(/^(r1_record_usage|r1_admit_attempt|r1_send_round|r1_set_admission_hold|r1_transition_round)$|^(r1_meet_|r1_capacity_)/);
      }
    }
  });

  it('no phone object: no phone table altered, no phone function declared, no trigger on call_sessions', () => {
    for (const { file, sql } of [bots(), phases()]) {
      const t = noStrings(topLevel(sql));
      expect(t, file).not.toMatch(/\balter\s+table\s+(if\s+exists\s+)?screening_v2\.phone_/);
      expect(t, file).not.toMatch(/\bon\s+screening_v2\.(call_sessions|phone_[a-z0-9_]+)\b/);
      expect(t, file).not.toMatch(/\balter\s+table\s+screening_v2\.call_sessions\b/);
      expect(functions(sql).map((f) => f.name).filter((n) => n.startsWith('phone_')), file).toEqual([]);
    }
    // The one link to call_sessions is the ledger's foreign key, cascading.
    expect(flat(bots().sql).toLowerCase()).toMatch(/references screening_v2\.call_sessions\s*\(\s*id\s*\)\s*on delete cascade/);
  });
});

describe('structured bots migrations: behavioural assertions are in place and wired', () => {
  const read = (rel: string): string => lf(readFileSync(path.join(REPO, rel), 'utf8'));
  const ASSERTS = ['r1_structured_bots_assert.sql', 'r1_structured_phases_assert.sql'];

  it('each assert script is one rolled-back transaction with its key labels', () => {
    const labels: Record<string, string[]> = {
      'r1_structured_bots_assert.sql': [
        'S0 every object of the structured bots migration exists',
        'S3 update of a version row', 'S3 delete of a version row',
        'S4 an identical publish makes no version; go-live still makes the bot live',
        "S4 copy v1 into the draft and publish: version 3 with v1''s sha, latest is v3 (M7)", // SQL doubles the quote
        'S4 r1_bot_publish refuses a 31-minute bot (release 1 is 10..30) and writes nothing',
        'S6 ...never a send tie, never a pin',
        'S7 a send with a draft bot is refused and creates no round',
        'S8 the reads took no advisory lock',
        'S9 lock: clearing the pin',
        'S10 never twice',
        'S13 every phone table and every non-browser call session is byte-for-byte unchanged',
        'S6 replace leaves a round kept on its bot by an earlier detach (R6)',
        'S6 detach naming another bot than the attached one: bot_mismatch, nothing changes',
        'S9 untied round, job attached to Q, pin with another bot: bot_mismatch, nothing written',
        'S12 final is sticky: a later non-final checkpoint keeps final true (R4)',
        'S1 service_role may UPDATE exactly the draft fields of r1_bots',
      ],
      'r1_structured_phases_assert.sql': [
        'P0 the phase CHECK admits intro, qualify and core (the phases migration is applied)',
        'P1 an unknown phase is refused',
        'P3 structured: candidate_left with a core turn counts, closes the round and is scored once',
        'P3 structured: candidate_left with only opening, intro, wrapup and closing turns is not counted',
        'P3 role-play: a core turn alone does not count a role-play round (0159 list unchanged)',
        'P3 structured: candidate_left with one qualify turn counts',,
      ],
    };
    for (const file of ASSERTS) {
      const sql = read(`app/supabase/tests/${file}`);
      expect(sql.startsWith('-- '), file).toBe(true);
      expect(sql, file).toMatch(/^begin;$/m);
      expect(sql.trimEnd().split('\n').at(-1), file).toBe('rollback;');
      expect(sql, `${file} must stay pure SQL (no psql meta-commands)`).not.toMatch(/^\s*\\/m);
      for (const label of labels[file]!) expect(sql, `${file}: ${label}`).toContain(label);
    }
  });

  it('a CI runner script executes both assert scripts', () => {
    const scripts = readdirSync(path.join(REPO, 'scripts')).filter((f) => f.endsWith('.sh'));
    for (const file of ASSERTS) {
      const runners = scripts.filter((s) => read(`scripts/${s}`).includes(file));
      expect(runners, `${file} is not run by any scripts/*.sh (wire it into scripts/test-r1-foundation.sh)`).not.toEqual([]);
    }
  });
});

// ── Optional: real Postgres (PGlite) ─────────────────────────────────────────────────────────
const PGLITE_DIR = process.env.R1_STRUCTURED_PGLITE;
type Db = { exec: (sql: string) => Promise<unknown>; close: () => Promise<void> };
const BOOTSTRAP = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role supabase_admin nologin; create role authenticator nologin;
create schema extensions; create extension pgcrypto with schema extensions;
create schema auth; create schema storage;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, phone text,
  raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}', is_sso_user boolean default false,
  email_confirmed_at timestamptz, last_sign_in_at timestamptz, banned_until timestamptz, deleted_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now(), aud text, role text);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id),
  provider text, provider_id text, identity_data jsonb default '{}', email text, last_sign_in_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid, aal text, not_after timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.mfa_amr_claims (id uuid primary key default gen_random_uuid(), session_id uuid, authentication_method text,
  created_at timestamptz default now(), updated_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create table storage.buckets (id text primary key, name text, public boolean default false, owner uuid,
  file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now(), updated_at timestamptz default now());
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text,
  owner uuid, metadata jsonb, path_tokens text[], created_at timestamptz default now(), updated_at timestamptz default now(), last_accessed_at timestamptz);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
create function storage.extension(name text) returns text language sql immutable as $$ select 'x' $$;
grant usage on schema auth, storage, extensions to anon, authenticated, service_role;
create publication supabase_realtime;
set search_path = "$user", public, extensions;
`;
const stripPsql = (sql: string) => sql.split('\n').filter((l) => !/^\s*\\/.test(l)).join('\n');

describe.skipIf(!PGLITE_DIR)('structured bots migrations on PGlite: re-runnable, asserts pass twice', () => {
  it('applies every migration, both structured ones again, then each assert script twice', async () => {
    const base = path.join(PGLITE_DIR!, 'node_modules', '@electric-sql', 'pglite', 'dist');
    expect(existsSync(path.join(base, 'index.js')), base).toBe(true);
    const { PGlite } = await import(pathToFileURL(path.join(base, 'index.js')).href);
    const { pgcrypto } = await import(pathToFileURL(path.join(base, 'contrib', 'pgcrypto.js')).href);
    const { pg_trgm } = await import(pathToFileURL(path.join(base, 'contrib', 'pg_trgm.js')).href);
    const { unaccent } = await import(pathToFileURL(path.join(base, 'contrib', 'unaccent.js')).href);
    const db = new PGlite({ extensions: { pgcrypto, pg_trgm, unaccent } }) as Db;
    try {
      await db.exec(BOOTSTRAP);
      for (const f of numbered()) await db.exec(stripPsql(readMigration(f)));
      // Re-runnable: both structured migrations applied a second time over themselves.
      await db.exec(stripPsql(bots().sql));
      await db.exec(stripPsql(phases().sql));
      for (const file of ['r1_structured_bots_assert.sql', 'r1_structured_phases_assert.sql']) {
        const sql = lf(readFileSync(path.join(TESTS, file), 'utf8'));
        await db.exec(sql);
        await db.exec(sql);
      }
    } finally {
      await db.close();
    }
  }, 1_200_000);
});
