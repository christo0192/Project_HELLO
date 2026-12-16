/**
 * 0199 (three dials per screening cycle) and 0200 (the one-time close of the
 * waiting rows already at it): structural pins, asserted against the
 * migration TEXT.
 *
 * 0199 re-declares admit_phone_attempt as the 0130 body BYTE FOR BYTE plus
 * two marked hunks (`-- ▼ 0199 <id>` … `-- ▲ 0199 <id>`): stripping both must
 * give the 0130 body back exactly. The dial-limit block sits directly after
 * the halt read and before the window read, adds no status, reads no machine
 * clock and has no exception handler. The count is the Candidates page's
 * "dialed N" rule: every row of the parity matrix in the real-Postgres test is
 * run through isReachedDial here, and the same rows are counted by the SQL
 * function there.
 *
 * Behaviour runs on real Postgres: app/supabase/tests/phone_dial_limit_assert.sql
 * and phone_dial_limit_close_{setup,stage,assert}.sql (supabase-ci job
 * phone-dial-limit-test, scripts/test-phone-dial-limit.sh).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

import { isReachedDial } from '../lib/candidate-phone-progress.js';
import { functionBody, functionStatuses } from './support/phone-migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readRepo = (rel: string): string => lf(readFileSync(path.resolve(here, rel), 'utf8'));
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim().toLowerCase();
const MACHINE_CLOCK =
  /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b|\blocaltimestamp\b/i;

const RULE_FILE = '0199_phone_dial_limit.sql';
const CLOSE_FILE = '0200_phone_dial_limit_close.sql';
const RULE = readRepo(`../../../supabase/migrations/${RULE_FILE}`);
const CLOSE_RAW = readRepo(`../../../supabase/migrations/${CLOSE_FILE}`);
const CLOSE = flat(CLOSE_RAW);
const M0130 = readRepo('../../../supabase/migrations/0130_ashby_phone_parsing_intake.sql');
const ASSERT_SQL = readRepo('../../../supabase/tests/phone_dial_limit_assert.sql');

/** One declaration of `screening_v2.<name>(`, header to the closing `$$;`. */
function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + '\n$$;\n'.length);
}

/** What follows a function's body: its comment, revoke and grant, up to the next declaration. */
function tailAfter(sql: string, name: string): string {
  const body = bodyIn(sql, name);
  const from = sql.indexOf(body) + body.length;
  const next = sql.indexOf('create or replace function', from);
  return sql.slice(from, next === -1 ? sql.length : next).replace(/\n-- ==== 0130 §3 END ====[\s\S]*$/, '\n');
}

function stripHunks(body: string): { residue: string; hunks: Record<string, string>; tags: string[] } {
  const hunks: Record<string, string> = {};
  const tags: string[] = [];
  const residue = body.replace(
    /^[ \t]*-- ▼ 0199 ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0199 ([^\n]+)\n/gm,
    (_m, open: string, inner: string, close: string) => {
      if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
      tags.push(open);
      hunks[open] = inner;
      return '';
    },
  );
  if (/▼ 0199|▲ 0199/.test(residue)) throw new Error('unbalanced 0199 hunk marker');
  return { residue, hunks, tags };
}

const ADMIT_0199 = bodyIn(RULE, 'admit_phone_attempt');
const ADMIT_0130 = bodyIn(M0130, 'admit_phone_attempt');
const { residue, hunks, tags } = stripHunks(ADMIT_0199);
const BLOCK = hunks['dial limit'] ?? '';

describe('0199: frame', () => {
  it('is the only migration with its number, as 0200 is', () => {
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0199_'))).toEqual([RULE_FILE]);
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0200_'))).toEqual([CLOSE_FILE]);
  });

  it('sets a LOCAL lock_timeout of 10 s before any declaration', () => {
    const code = stripComments(RULE);
    expect(code.indexOf("set local lock_timeout = '10s';")).toBeGreaterThan(-1);
    expect(code.indexOf("set local lock_timeout = '10s';")).toBeLessThan(code.indexOf('create or replace function'));
  });

  it('declares exactly four functions: the constant, the two readers and admission', () => {
    const names = [...RULE.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]);
    expect(names).toEqual([
      'phone_max_dials_per_cycle',
      'phone_engagement_reached_dials',
      'phone_engagement_callback_owed',
      'admit_phone_attempt',
    ]);
    expect(stripComments(RULE)).not.toMatch(/\b(alter|drop|truncate|delete)\b/i);
  });

  it('the support extractors read the newest admission body, which still carries this dial limit', () => {
    // 0208 (cold / warm routing) re-lifts this body byte for byte plus its own marked hunks
    // (phone-routing-migration.test.ts strips them back to ADMIT_0199 exactly).
    const newest = functionBody('admit_phone_attempt');
    expect(newest).toContain(BLOCK);
    expect(newest).toContain(hunks['dial limit declare'] ?? '\u0000');
  });
});

describe('0199: admission is the 0130 body plus two marked hunks', () => {
  it('has exactly the two hunks, in order', () => {
    expect(tags).toEqual(['dial limit declare', 'dial limit']);
  });

  it('stripping them gives the 0130 body back byte for byte', () => {
    expect(residue).toBe(ADMIT_0130);
  });

  it('the comment, revoke and grant after the body are the 0130 ones', () => {
    expect(tailAfter(RULE, 'admit_phone_attempt')).toBe(tailAfter(M0130, 'admit_phone_attempt'));
  });

  it('the declare hunk only declares three locals', () => {
    expect(stripComments(hunks['dial limit declare'] ?? '').replace(/\s+/g, ' ').trim())
      .toBe('v_dial_limit integer; v_dials integer; v_dial_rows integer;');
  });

  it('the block sits directly after the halt check and before the window check', () => {
    const halt = "  if v_halted_at is not null then\n    return jsonb_build_object('status', 'halted');\n  end if;\n";
    const at = ADMIT_0199.indexOf(halt);
    expect(at).toBeGreaterThan(-1);
    expect(ADMIT_0199.slice(at + halt.length).startsWith('  -- ▼ 0199 dial limit\n')).toBe(true);
    const block = ADMIT_0199.indexOf('-- ▼ 0199 dial limit\n');
    expect(block).toBeGreaterThan(ADMIT_0199.indexOf('from screening_v2.phone_control'));
    expect(block).toBeLessThan(ADMIT_0199.indexOf('screening_v2.phone_ist_window_open(p_now)'));
  });

  it('adds no status (29, as 0130) and returns only engagement_terminal', () => {
    expect(functionStatuses('admit_phone_attempt').size).toBe(29);
    expect([...BLOCK.matchAll(/'status', '([a-z_]+)'/g)].map((m) => m[1])).toEqual(['engagement_terminal']);
  });

  it('reads no machine clock and has no exception handler', () => {
    expect(stripComments(BLOCK)).not.toMatch(MACHINE_CLOCK);
    expect(stripComments(BLOCK)).not.toMatch(/\bexception\s+when\b/i);
    expect(stripComments(BLOCK)).not.toMatch(/\bbegin\b/i);
  });

  it('fires only on cold kinds, with every exception in the guard', () => {
    const b = flat(BLOCK);
    expect(b).toContain("if p_kind in ('initial','no_answer_retry') then");
    expect(b).toContain('v_dial_limit := screening_v2.phone_max_dials_per_cycle();');
    expect(b).toContain('if v_dial_limit > 0 and v_eng.session_id is null');
    expect(b).toContain("and not exists ( select 1 from screening_v2.phone_appointments ap "
      + "where ap.engagement_id = v_eng.id and ap.status in ('scheduled','confirmed'))");
    expect(b).toContain('and not screening_v2.phone_engagement_callback_owed(v_eng.id) then');
    expect(b).toContain('v_dials := screening_v2.phone_engagement_reached_dials(v_eng.id);');
    expect(b).toContain('if v_dials >= v_dial_limit then');
  });

  it('closes through eligible -> dialing -> abandoned_no_answer, each step guarded, at p_now', () => {
    const b = flat(BLOCK);
    expect(b).toContain("update screening_v2.phone_engagements set state = 'dialing', version = version + 1, "
      + "updated_at = p_now where id = v_eng.id and state = 'eligible';");
    expect(b).toContain("update screening_v2.phone_engagements set state = 'abandoned_no_answer', "
      + "state_reason = 'dial_limit_reached', terminal_at = p_now, updated_at = p_now "
      + "where id = v_eng.id and state = 'dialing';");
    expect(b.split('get diagnostics v_dial_rows = row_count; if v_dial_rows <> 1 then raise exception').length - 1)
      .toBe(2);
    expect([...b.matchAll(/\binsert into (\S+)/g)].map((m) => m[1])).toEqual(['screening_v2.phone_call_events']);
    expect(b).toContain("('internal', 'dialcap:' || v_eng.id::text, v_eng.id, null, null, "
      + "'engagement.dial_limit_closed', p_now, true, null, "
      + "jsonb_build_object('prior_state', v_eng.state, 'dials', v_dials, 'limit', v_dial_limit, "
      + "'reason', 'dial_limit_reached'), p_now);");
  });

  it('touches no budget, epoch, session, consent or next_eligible_at column', () => {
    const sets = [...flat(BLOCK).matchAll(/\bset ([^;]*?) where/g)].map((m) => m[1]);
    expect(sets.length).toBe(2);
    for (const col of ['epoch', 'session_id', 'no_answer_attempts', 'reconnects_used', 'provider_failures',
      'next_eligible_at', 'consent_record_id', 'cycle_number']) {
      for (const s of sets) expect(s).not.toContain(col);
    }
  });
});

describe('0199: the helpers', () => {
  const cStart = RULE.indexOf('create or replace function screening_v2.phone_max_dials_per_cycle(');
  const constant = flat(RULE.slice(cStart, RULE.indexOf('$$;', RULE.indexOf('as $$', cStart)) + 3));
  const reached = flat(bodyIn(RULE, 'phone_engagement_reached_dials'));
  const owed = flat(bodyIn(RULE, 'phone_engagement_callback_owed'));

  it('the limit is the constant 3, declared like the 0195 constant', () => {
    expect(constant).toBe("create or replace function screening_v2.phone_max_dials_per_cycle() returns integer "
      + "language sql immutable set search_path to 'pg_catalog' as $$ select 3 $$;");
  });

  it('the readers are plain stable sql with a pinned search_path, never definer', () => {
    for (const b of [reached, owed]) {
      expect(b).toContain('language sql stable set search_path = pg_catalog, screening_v2 as $$');
      expect(b).not.toContain('security definer');
    }
  });

  it('every helper is revoked from the browser roles and granted only to service_role', () => {
    for (const sig of ['phone_max_dials_per_cycle()', 'phone_engagement_reached_dials(uuid)',
      'phone_engagement_callback_owed(uuid)']) {
      expect(RULE).toContain(`revoke all on function screening_v2.${sig}\n  from public, anon, authenticated;`);
      expect(RULE).toContain(`grant execute on function screening_v2.${sig} to service_role;`);
      expect(RULE.split(`grant execute on function screening_v2.${sig}`).length - 1).toBe(1);
    }
  });

  it('the count is over one engagement row and is the isReachedDial rule, null-safe', () => {
    expect(reached).toContain('select count(*)::integer from screening_v2.phone_call_attempts a '
      + 'where a.engagement_id = p_engagement_id '
      + "and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred') "
      + "and a.outcome_class is distinct from 'provider_error' "
      + "and not (coalesce(a.outcome_class in ('cancelled','window_closed'), false) and a.answered_at is null)");
    expect(reached).not.toContain('kind');
    expect(reached).not.toContain('cycle');
  });

  it('the owed callback is the M1 rule (the infra_deferred test written null-safe)', () => {
    expect(owed).toContain('select exists ( select 1 from screening_v2.phone_appointments ap '
      + 'where ap.engagement_id = p_engagement_id '
      + "and ap.status in ('fulfilled','missed') "
      + 'and not exists ( select 1 from screening_v2.phone_call_attempts a '
      + 'where a.engagement_id = p_engagement_id '
      + 'and a.admitted_at >= ap.starts_at '
      + "and a.kind <> 'reconnect' "
      + "and a.outcome_class is distinct from 'provider_error' "
      + "and not (coalesce(a.outcome_class in ('cancelled','window_closed'), false) and a.answered_at is null) "
      + "and not (a.state = 'abandoned' and a.abandon_reason is not distinct from 'infra_deferred')))");
  });
});

describe('0199: parity with the Candidates page', () => {
  const start = ASSERT_SQL.indexOf('-- ▼ parity matrix');
  const end = ASSERT_SQL.indexOf('-- ▲ parity matrix');
  const lit = (v: string): string | null => (v === 'null' ? null : v.replace(/^'|'$/g, ''));
  const rows = ASSERT_SQL.slice(start, end).split('\n')
    .map((line) => /^\s*\((\d+),\s*('[a-z_]+'|null),\s*('[a-z_]+'|null),\s*('[a-z_]+'|null),\s*(true|false),\s*(true|false)\)/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({
      n: Number(m[1]), state: lit(m[2]), abandon_reason: lit(m[3]), outcome_class: lit(m[4]),
      answered: m[5] === 'true', counted: m[6] === 'true',
    }));

  it('reads every matrix row from the real-Postgres test', () => {
    expect(start).toBeGreaterThan(-1);
    expect(rows.map((r) => r.n)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
  });

  it.each(rows.map((r) => [r.n, r] as const))('row %i: isReachedDial agrees with the SQL count', (_n, r) => {
    expect(isReachedDial({
      state: r.state,
      abandon_reason: r.abandon_reason,
      outcome_class: r.outcome_class,
      answered_at: r.answered ? '2026-11-03T03:35:05Z' : null,
    })).toBe(r.counted);
  });
});

describe('0200: the one-time close', () => {
  function lockingStatement(): string {
    const s = CLOSE.indexOf('for r in select');
    const e = CLOSE.indexOf('for update of e loop', s);
    if (s === -1 || e === -1) throw new Error('locking statement missing');
    return CLOSE.slice(s, e + 'for update of e loop'.length);
  }
  const RULE_WHERE = [
    "e.state in ('eligible','awaiting_retry')",
    'and e.terminal_at is null',
    'and e.session_id is null',
    "and not exists (select 1 from screening_v2.phone_appointments ap where ap.engagement_id = e.id "
      + "and ap.status in ('scheduled','confirmed'))",
    'and not screening_v2.phone_engagement_callback_owed(e.id)',
  ];

  it('is a lock_timeout and one inline do block that declares and changes no schema object', () => {
    expect(CLOSE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CLOSE.match(/\bdo \$dialclose\$/g)?.length).toBe(1);
    expect(CLOSE.endsWith('end $dialclose$;')).toBe(true);
    expect(CLOSE).not.toMatch(/\b(create|alter|drop|grant|revoke|truncate|delete)\b/);
    expect(CLOSE_RAW).not.toMatch(/function\s+screening_v2\./i);
    expect(CLOSE_RAW).not.toMatch(/admit_phone_attempt\s*\(/);
  });

  it('reads the 0199 limit and closes nobody on null or a non-positive value', () => {
    expect(CLOSE).toContain('v_limit integer := screening_v2.phone_max_dials_per_cycle();');
    expect(CLOSE).toMatch(/if v_limit is null or v_limit <= 0 then raise notice [^;]*; return; end if;/);
    expect(CLOSE.replace('r.cycle_number >= 3', '')).not.toMatch(/>=\s*3\b/);
  });

  it('locks ONLY rows that will close: the admission rule, callback owed included, is the locking WHERE', () => {
    const lock = lockingStatement();
    for (const clause of RULE_WHERE) expect(lock).toContain(clause);
    expect(lock).toContain('and screening_v2.phone_engagement_reached_dials(e.id) >= v_limit order by e.id for update of e loop');
    expect(CLOSE).not.toContain('skip locked');
    expect(CLOSE).not.toContain('nowait');
  });

  it('rechecks the same rule under the lock before writing', () => {
    const loop = CLOSE.slice(CLOSE.indexOf('for update of e loop'));
    const recheck = loop.slice(0, loop.indexOf('update screening_v2.phone_engagements'));
    expect(recheck).toContain('select screening_v2.phone_engagement_reached_dials(e.id) into v_dials');
    for (const clause of RULE_WHERE) expect(recheck).toContain(clause);
    expect(loop).toContain('if v_dials is null or v_dials < v_limit then v_left := v_left + 1; else');
  });

  it('closes like admission does, along the one legal path, and writes one ledger row per row', () => {
    expect(CLOSE).toContain("if r.state = 'eligible' then update screening_v2.phone_engagements "
      + "set state = 'dialing', version = version + 1, updated_at = v_now where id = r.id and state = 'eligible';");
    expect(CLOSE).toContain("update screening_v2.phone_engagements set state = 'abandoned_no_answer', "
      + "state_reason = 'dial_limit_reached', terminal_at = v_now, updated_at = v_now "
      + "where id = r.id and state = 'dialing';");
    expect(CLOSE).toContain("else update screening_v2.phone_engagements set state = 'abandoned_no_answer', "
      + "state_reason = 'dial_limit_reached', terminal_at = v_now, version = version + 1, "
      + "updated_at = v_now where id = r.id and state = 'awaiting_retry';");
    expect(CLOSE).toContain("('internal', 'dialcap:' || r.id::text, r.id, null, null, "
      + "'engagement.dial_limit_closed', v_now, true, null, "
      + "jsonb_build_object('prior_state', r.state, 'dials', v_dials, 'limit', v_limit, "
      + "'reason', 'dial_limit_reached', 'cycle', r.cycle_number), v_now);");
    expect([...CLOSE.matchAll(/\binsert into (\S+)/g)].map((m) => m[1])).toEqual(['screening_v2.phone_call_events']);
    expect([...CLOSE.matchAll(/(?<!for )\bupdate (\S+)/g)].map((m) => m[1])).toEqual([
      'screening_v2.phone_engagements', 'screening_v2.phone_engagements', 'screening_v2.phone_engagements',
    ]);
  });

  it('reports the closed count, the cycle-3 count and what it left open', () => {
    expect(CLOSE).toMatch(/raise notice 'dial limit close 0200: closed % \(cycle 3: %\), left open after recheck %, '\s*'bound to a session %, live appointment %, callback owed %, not waiting %, limit %'/);
  });
});

describe('0199/0200: the real-Postgres test and the drift check are wired', () => {
  const script = readRepo('../../../../scripts/test-phone-dial-limit.sh');
  const ci = readRepo('../../../../.github/workflows/supabase-ci.yml');
  const drift = readRepo('../../../../scripts/verify-prod-function-drift.sh');

  it('the script runs the admission cases, then setup, four staged rounds, a lock round and the asserts', () => {
    expect(script).toContain('run_sql phone_dial_limit_assert.sql');
    expect(script).toContain('run_sql phone_dial_limit_close_setup.sql');
    expect(script).toContain('for round in null 0 4; do');
    expect(script.split('run_sql phone_dial_limit_close_stage.sql').length - 1).toBe(2);
    expect(script).toContain("grep -q 'lock timeout'");
    expect(script).toContain('grep -qF "$WANT_NOTICE"');
    expect(script).toContain('run_sql phone_dial_limit_close_assert.sql');
  });

  it('CI runs it in its own job and watches its path', () => {
    expect(ci).toContain('phone-dial-limit-test:');
    expect(ci).toContain('run: bash scripts/test-phone-dial-limit.sh');
    expect(ci.split("- 'scripts/test-phone-dial-limit.sh'").length - 1).toBe(2);
  });

  it('the deploy drift check pins all four 0199 functions on tokens only 0199 carries', () => {
    const lines: Array<[string, string]> = [
      ['phone_max_dials_per_cycle()', 'select 3'],
      ['phone_engagement_reached_dials(uuid)', 'a.abandon_reason is distinct from'],
      ['phone_engagement_callback_owed(uuid)', 'a.admitted_at >= ap.starts_at'],
      ['admit_phone_attempt(uuid,text,text,integer,timestamptz)', 'dial_limit_reached'],
    ];
    for (const [sig, token] of lines) {
      expect(drift).toContain(`"screening_v2.${sig}|${token}"`);
      expect(token).not.toContain("'");
    }
    const name = (sig: string): string => sig.slice(0, sig.indexOf('('));
    for (const [sig, token] of lines) {
      expect(stripComments(bodyIn(RULE, name(sig)))).toContain(token);
    }
    expect(ADMIT_0130).not.toContain('dial_limit_reached');
    for (const f of readdirSync(MIGRATIONS).filter((x) => x < '0199')) {
      expect(readFileSync(path.join(MIGRATIONS, f), 'utf8'), f).not.toMatch(
        /function\s+screening_v2\.(phone_max_dials_per_cycle|phone_engagement_reached_dials|phone_engagement_callback_owed)\b/,
      );
    }
  });
});
