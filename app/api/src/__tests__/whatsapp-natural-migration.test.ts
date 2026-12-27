/**
 * 0260 "Natural chat" on WhatsApp (M066 release A): the migration text.
 *
 * It re-declares TWO earlier functions, whatsapp_record_inbound and whatsapp_book_gate: the newest earlier bodies (0246) byte for byte plus
 * hunks marked `-- ▼ 0260 natural <tag>` / `-- ▲ 0260 natural <tag>`; stripping them must give those bodies back
 * (N13). Everything else is new and wraps the functions of 0216 to 0246 by calling them. The behaviour on rows is
 * proven by app/supabase/tests/whatsapp_natural_assert.sql and, with two connections (N20), whatsapp_natural_race.sql
 * (scripts/test-whatsapp-natural.sh).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0260_whatsapp_natural_chat.sql';
const N = FILE.slice(0, 4);
const texts = new Map<string, string>();
/** Each migration is read once: a slow disk must not time a single test out. */
const read = (f: string): string => {
  if (!texts.has(f)) texts.set(f, readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/\r\n/g, '\n'));
  return texts.get(f)!;
};
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const repoFile = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
files().forEach(read);
const SQL = read(FILE);
const code = (sql: string): string => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

function stripHunks(body: string): { residue: string; tags: string[] } {
  const tags: string[] = [];
  const re = new RegExp(`^[ \\t]*-- ▼ ${N} natural ([^\\n]+)\\n([\\s\\S]*?)^[ \\t]*-- ▲ ${N} natural ([^\\n]+)\\n`, 'gm');
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    if (/-- was: /.test(inner)) throw new Error(`hunk ${open} changes a line: this migration only adds`);
    tags.push(open);
    return '';
  });
  if (residue.includes(`▼ ${N}`) || residue.includes(`▲ ${N}`)) throw new Error('unbalanced hunk marker');
  return { residue, tags };
}

function hunk(body: string, tag: string): string {
  const open = `-- ▼ ${N} natural ${tag}\n`;
  const a = body.indexOf(open);
  const b = body.indexOf(`-- ▲ ${N} natural ${tag}\n`);
  if (a === -1 || b < a) throw new Error(`hunk ${tag} missing`);
  return body.slice(a + open.length, b);
}

const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

const NEW_FUNCTIONS = [
  'whatsapp_natural_on', 'whatsapp_natural_switch_state', 'set_whatsapp_natural_switch', 'whatsapp_natural_voice_set',
  'whatsapp_natural_voices', 'whatsapp_natural_kind', 'whatsapp_natural_else_form', 'whatsapp_natural_call_state',
  'whatsapp_natural_open_threads', 'whatsapp_natural_title', 'whatsapp_natural_open_ask', 'whatsapp_natural_ack_code',
  'whatsapp_natural_say', 'whatsapp_natural_ack', 'whatsapp_natural_when', 'whatsapp_natural_ask_no',
  'whatsapp_natural_again', 'whatsapp_natural_after', 'whatsapp_natural_chat', 'whatsapp_natural_ask_role',
  'whatsapp_natural_choose', 'whatsapp_natural_pick', 'whatsapp_natural_thumb', 'whatsapp_natural_react',
  'whatsapp_natural_route', 'whatsapp_natural_history', 'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim',
  'whatsapp_natural_settle', 'whatsapp_natural_hold', 'whatsapp_natural_expire', 'whatsapp_natural_settle_held', 'whatsapp_natural_wish',
  'whatsapp_natural_not_stop', 'whatsapp_natural_chosen', 'whatsapp_natural_elsewhere', 'whatsapp_natural_later_word',
  'whatsapp_natural_seen', 'whatsapp_natural_once', 'whatsapp_natural_tap',
  'whatsapp_natural_rang_in', 'whatsapp_natural_rang', 'whatsapp_natural_ringing', 'whatsapp_natural_talking',
  'whatsapp_natural_not_today', 'whatsapp_natural_yes_held',
];

describe('placement', () => {
  it('owns its number and comes after the WhatsApp migrations it builds on', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith(`${N}_`))).toEqual([FILE]);
    for (const before of ['0231_whatsapp_staff_reply.sql', '0235_whatsapp_sim_fixes.sql', '0246_whatsapp_book_call.sql']) {
      expect(all.indexOf(FILE), before).toBeGreaterThan(all.indexOf(before));
    }
  });

  it('N14: lock_timeout is its first statement', () => {
    expect(code(SQL).split('\n').find((l) => l.trim() !== '')).toBe("set local lock_timeout = '10s';");
  });
});

describe('N13: the two re-declared functions are 0246 byte for byte plus marked hunks', () => {
  const prior = read('0246_whatsapp_book_call.sql');
  it('0246 is the newest earlier declaration of the inbound record', () => {
    const with_ = files().filter((f) => f < FILE && read(f).includes('function screening_v2.whatsapp_record_inbound(')
      && read(f).includes('create or replace function screening_v2.whatsapp_record_inbound('));
    expect(with_.at(-1)).toBe('0246_whatsapp_book_call.sql');
  });

  it('strips back exactly; the hunks only add', () => {
    const s = stripHunks(bodyIn(SQL, 'whatsapp_record_inbound'));
    expect(s.tags).toEqual(['declare', 'react', 'pick', 'route', 'held', 'book', 'after']);
    expect(s.residue).toBe(bodyIn(prior, 'whatsapp_record_inbound'));
  });

  it('N25, N26: whatsapp_book_gate strips back exactly to 0246 too; its one hunk asks the switch before anything', () => {
    const older = files().filter((f) => f < FILE && declared(read(f)).includes('whatsapp_book_gate'));
    expect(older).toEqual(['0246_whatsapp_book_call.sql']);
    const s = stripHunks(bodyIn(SQL, 'whatsapp_book_gate'));
    expect(s.tags).toEqual(['hold']);
    expect(s.residue).toBe(bodyIn(prior, 'whatsapp_book_gate'));
    expect(code(hunk(bodyIn(SQL, 'whatsapp_book_gate'), 'hold')).trim()).toBe(
      "if p_kind in ('initial', 'no_answer_retry', 'scheduled')\n     and screening_v2.whatsapp_natural_hold(p_engagement_id, p_now) is not null then\n    return 'wa_confirm';\n  end if;\n  if p_kind in ('initial', 'no_answer_retry') and screening_v2.whatsapp_natural_not_today(p_engagement_id, p_now) then\n    return 'wa_deferred';\n  end if;");
    const expire = code(bodyIn(SQL, 'whatsapp_natural_expire'));
    const first = expire.slice(expire.indexOf('\nbegin\n') + 7).trimStart();
    expect(first.slice(0, first.indexOf('end if;'))).toContain('not screening_v2.whatsapp_natural_on() then');
    expect(first.slice(0, first.indexOf('end if;'))).toContain('return 0;');
    // N45: with the switch off the only hold is a warm application whose question was open when the switch went off
    const hold = code(bodyIn(SQL, 'whatsapp_natural_hold')).replace(/\s+/g, ' ');
    const off = hold.slice(hold.indexOf('if not screening_v2.whatsapp_natural_on() then'), hold.indexOf('select e.application_link_id'));
    expect(off).toContain('return (select');
    for (const only of ["t.lane = 'warm'", "t.pending_confirm = 'no'", 't.confirm_team_at <= t.pending_confirm_at',
      'whatsapp_natural_later_word(e.id, t.pending_confirm_at) is null']) expect(off, only).toContain(only);
    // N53: a later booking or cycle ends the "no" hold, never the STOP hold
    const stop = hold.slice(hold.indexOf('if v_phone is not null then'), hold.indexOf('if v_res is null then'));
    expect(stop).toContain("t.pending_confirm = 'stop'");
    expect(stop).not.toContain('later_word');
  });

  it('every hunk that acts is behind both arms (the item has `nat`, natural_on is true)', () => {
    const b = bodyIn(SQL, 'whatsapp_record_inbound');
    expect(hunk(b, 'react')).toContain(
      "v_nat := coalesce(jsonb_typeof(v_item -> 'nat') = 'object', false) and screening_v2.whatsapp_natural_on();");
    expect(hunk(b, 'react')).toContain("if v_nat and v_kind = 'reaction' then");
    for (const t of ['pick', 'route', 'book', 'after']) expect(code(hunk(b, t)).trim().startsWith('if v_nat then'), t).toBe(true);
    // N76: the one hunk that acts while natural chat is off, only where our own question still holds a warm call
    expect(code(hunk(b, 'held')).trim().startsWith("if not v_nat and v_kind = 'text' and v_action = 'yes'\n       and screening_v2.whatsapp_natural_yes_held(")).toBe(true);
    // set for every item before any use, before a reaction is skipped
    expect(b.indexOf(`-- ▲ ${N} natural react`)).toBeLessThan(b.indexOf("continue when v_kind = 'reaction';"));
  });

  it('declares exactly the new functions plus those two, each once; no new name existed before', () => {
    const names = declared(SQL);
    expect([...names].sort()).toEqual([...NEW_FUNCTIONS, 'whatsapp_record_inbound', 'whatsapp_book_gate'].sort());
    const before = files().filter((f) => f < FILE).map(read);
    expect(names.filter((n) => before.some((t) => t.includes(`function screening_v2.${n}(`)))).toEqual(['whatsapp_record_inbound', 'whatsapp_book_gate']);
  });

  it('N27: every read of the newest cycle skips an open one that only a call from the person opened (0256)', () => {
    for (const n of NEW_FUNCTIONS.filter((x) => x !== 'whatsapp_natural_rang_in')) {
      const reads = code(bodyIn(SQL, n)).split(/order by \w+\.cycle_number desc/).slice(0, -1);
      for (const r of reads) expect(r.slice(-140).replace(/\s+/g, ' '), n).toMatch(/and not \((\w+)\.inbound_only and \1\.terminal_at is null\) $/);
    }
    expect(code(bodyIn(SQL, 'whatsapp_natural_rang_in'))).toContain('inbound_only');
  });

  it('never re-declares the functions the rulings keep closed', () => {
    for (const n of ['whatsapp_plan', 'whatsapp_tap_press', 'schedule_phone_appointment', 'whatsapp_tap_overview',
      'phone_due_row_dialable', 'phone_due_sibling_blocked', 'phone_engagement_reached_dials', 'phone_whatsapp_gate',
      'phone_route_admit', 'whatsapp_reconcile']) {
      expect(declared(SQL), n).not.toContain(n);
    }
  });
});

describe('the rules in the text', () => {
  it('N8: reply_code is never rewritten; the voice is set by a trigger when the row is created', () => {
    expect(code(SQL)).not.toMatch(/set\s+reply_code|new\.reply_code\s*:=/);
    expect(SQL).toMatch(/create trigger trg_whatsapp_messages_voice\s+before insert on screening_v2\.whatsapp_messages/);
    expect(bodyIn(SQL, 'whatsapp_natural_voice_set')).toContain('new.voice is null and screening_v2.whatsapp_natural_on()');
  });

  it('the wrappers call the claims and settles of today, and answer them alone when the switch is off', () => {
    for (const [name, inner] of [['whatsapp_natural_claim', 'whatsapp_chat_claim'], ['whatsapp_natural_lexy_claim', 'whatsapp_lexy_chat_claim']] as const) {
      const b = bodyIn(SQL, name);
      expect(b, name).toMatch(new RegExp(`not screening_v2\\.whatsapp_natural_on\\(\\) then\\s+return screening_v2\\.${inner}\\(p_now, p_limit, p_daily_turns\\);`));
    }
    const s = bodyIn(SQL, 'whatsapp_natural_settle');
    for (const f of ['whatsapp_chat_settle(', 'whatsapp_chat_settle_tap(', 'whatsapp_chat_settle_book(', 'whatsapp_lexy_chat_settle(']) expect(s, f).toContain(f);
  });

  it('nothing new books, calls, opts out or closes on its own: only the functions that own those rules', () => {
    const fresh = NEW_FUNCTIONS.map((n) => code(bodyIn(SQL, n))).join('\n');
    expect(fresh).not.toMatch(/schedule_phone_appointment|insert\s+into\s+screening_v2\.phone_|update\s+screening_v2\.phone_/);
    expect(fresh).not.toMatch(/set\s+opted_out_at|set\s+answer\s*=|declined_at\s*=\s*p_|next_eligible_at\s*=/);
  });
});

describe('N14: posture', () => {
  it('security definer with the pinned search_path and no other SET on every function', () => {
    for (const name of declared(SQL)) {
      const b = bodyIn(SQL, name);
      const head = b.slice(0, b.indexOf('$$'));
      expect(head, name).toContain('security definer');
      expect(head, name).toContain('set search_path = pg_catalog, screening_v2');
      expect(head.match(/\bset\b/g), name).toHaveLength(1);
    }
    expect(code(SQL)).not.toMatch(/\b(alter\s+(function|role|database|user)|set\s+(role|session)|reset\s+role)\b/i);
    expect(code(SQL).match(/^\s*set\s+local\b/gm)).toHaveLength(1);
  });

  it('every new function is revoked, granted to service_role by the loop, and commented', () => {
    expect(SQL).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(SQL).toContain("execute format('grant execute on function %s to service_role', f);");
    expect(SQL).toContain("p.proname like 'whatsapp\\_%'");
    expect(SQL).toContain("'set_whatsapp_natural_switch'))");
    expect(SQL).toContain("notify pgrst, 'reload schema';");
    for (const n of NEW_FUNCTIONS) {
      expect(SQL, n).toMatch(new RegExp(`comment on function screening_v2\\.${n}\\(`));
      expect(n.startsWith('whatsapp_') || n === 'set_whatsapp_natural_switch', n).toBe(true);
    }
  });

  it('reads no clock and writes no row at apply time; the switch ships off', () => {
    const bodies = NEW_FUNCTIONS.map((n) => code(bodyIn(SQL, n))).join('\n');
    expect(bodies).not.toMatch(/\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b/i);
    let outside = SQL;
    for (const n of declared(SQL)) outside = outside.replace(bodyIn(SQL, n), '');
    expect(code(outside)).not.toMatch(/\b(insert\s+into|update\s+screening_v2\.|delete\s+from)\b/i);
    expect(SQL).toContain('add column if not exists natural_on boolean not null default false;');
    for (const c of ['chk_whatsapp_threads_natural', 'chk_whatsapp_messages_voice', 'chk_whatsapp_control_events_switch']) {
      expect(SQL, c).toContain(`validate constraint ${c};`);
    }
  });
});

describe('the prod drift checks (scripts/verify-prod-function-drift.sh)', () => {
  const list = /CHECKS=\(\n([\s\S]*?)\n\)/.exec(repoFile('scripts/verify-prod-function-drift.sh'))?.[1] ?? '';
  const checks = list.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('"'));
  it('appends six checks, each token in the new body and in no earlier body; only those of 0261 follow', () => {
    const start = checks.indexOf('"screening_v2.whatsapp_record_inbound(jsonb,boolean,timestamptz)|whatsapp_natural_route"');
    expect(start).toBeGreaterThan(0);
    const ours = checks.slice(start, start + 6).map((c) => /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c)!);
    expect(ours.map((m) => m[1])).toEqual(['whatsapp_record_inbound', 'whatsapp_natural_open_ask', 'whatsapp_natural_claim',
      'whatsapp_natural_lexy_claim', 'whatsapp_natural_settle', 'whatsapp_book_gate']);
    for (const m of ours) {
      expect(code(bodyIn(SQL, m[1]!)), m[0]).toContain(m[2]!);
      expect(m[2], m[0]).not.toContain("'");
    }
    expect(bodyIn(read('0246_whatsapp_book_call.sql'), 'whatsapp_record_inbound')).not.toContain(ours[0]![2]!);
    expect(bodyIn(read('0246_whatsapp_book_call.sql'), 'whatsapp_book_gate')).not.toContain(ours[5]![2]!);
  });
});

describe('the docker harness, its CI job, the assert files and the counts', () => {
  const HARNESS = repoFile('scripts/test-whatsapp-natural.sh');
  it('applies the migration twice as the non-superuser role and runs the seven earlier assert files, then its own', () => {
    expect(HARNESS).toContain(`readonly MIGRATION="${N}"`);
    expect(HARNESS).toContain(`hand_to_migrator 'before ${N}'`);
    expect(HARNESS).toContain("hand_to_migrator 'after every later migration'");
    expect(HARNESS.match(/^apply_as_migrator "\$TARGET"$/gm)).toHaveLength(2);
    expect(HARNESS).toContain('must ship with the natural chat switch off');
    const order = ['whatsapp_assert.sql', 'whatsapp_lexy_assert.sql', 'whatsapp_tap_assert.sql', 'whatsapp_staff_reply_assert.sql',
      'whatsapp_sim_fixes_assert.sql', 'whatsapp_knowledge_assert.sql', 'whatsapp_book_assert.sql', 'whatsapp_natural_assert.sql',
      'whatsapp_natural_race.sql'].map((f) => HARNESS.indexOf(`run_sql ${f}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('N20: eleven two-connection cases, both bots, each proven to overlap', () => {
    const RACE = repoFile('app/supabase/tests/whatsapp_natural_race.sql');
    for (const c of ['claim_then_message', 'message_then_claim', 'settle_then_message', 'message_then_settle', 'two_claims',
      'two_settles', 'claim_then_stop', 'stop_then_claim', 'settle_then_stop', 'stop_then_settle', 'two_roles', 'two_alike']) expect(RACE, c).toContain(`'${c}'`);
    expect(RACE).toContain('/really_at_the_same_time');
    expect(HARNESS).toContain('for bot in christy lexy; do');
    expect(HARNESS).toContain('[ "$n" -eq 24 ]');
    expect(HARNESS).toContain("_wn.${pre}race_check('$k', true)");
  });

  it('N46: every end-to-end file of natural chat runs in that job, and one that skips itself fails it', () => {
    const CI = repoFile('.github/workflows/supabase-ci.yml');
    const job = CI.slice(CI.indexOf('\n  whatsapp-natural-test:'));
    const step = job.slice(0, job.slice(4).search(/\n {2}[a-z][a-z0-9-]*:\n/) + 4);
    const suites = readdirSync(fileURLToPath(new URL('.', import.meta.url))).filter((f) => /^whatsapp-indep-.*\.test\.ts$/.test(f));
    expect(suites).toHaveLength(6);
    for (const f of ['whatsapp-natural-e2e.test.ts', ...suites]) {
      // once for vitest, once for the check that it ran in full
      expect(step.split(`src/__tests__/${f}`).length - 1, f).toBe(2);
    }
    expect(step).toContain('WHATSAPP_E2E_PGLITE:');
    expect(step).toContain('if (!t || passed === 0 || other.length > 0) bad = true;');
  });

  it('has its own Supabase CI job; both path filters name the script and both SQL files', () => {
    const CI = repoFile('.github/workflows/supabase-ci.yml');
    expect(CI).toMatch(/\n {2}whatsapp-natural-test:\n {4}runs-on: ubuntu-latest\n {4}timeout-minutes: 45\n/);
    expect(CI).toContain('        run: bash scripts/test-whatsapp-natural.sh');
    for (const f of ['scripts/test-whatsapp-natural.sh', 'app/supabase/tests/whatsapp_natural_assert.sql', 'app/supabase/tests/whatsapp_natural_race.sql']) {
      expect(CI.split(`      - '${f}'\n`).length - 1, f).toBe(2);
    }
  });

  it('the assert file: one transaction, rolled back, with a scenario per ruling', () => {
    const ASSERT = repoFile('app/supabase/tests/whatsapp_natural_assert.sql');
    expect(ASSERT).toMatch(/\nbegin;\n/);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
    expect(ASSERT).toContain("raise exception 'wn FAIL %/%: %'");
    for (const s of ['S00_N14_posture', 'S01_N13_switch', 'S02_N13_off_is_today', 'S02_N13_off_turn', 'S03_christy_turn', 'S03_ends_while_writing',
      'S04_N2_lexy_turn', 'S05_N3_calling', 'S09_cold', 'S10_N6_not_interested', 'S11_N7_stop_question', 'S12_book', 'S12_book_stale', 'S12_N5_fresh', 'S13_call',
      'S14_done', 'S16_one_open', 'S16_two_roles', 'S17_media', 'S18_N11_reaction', 'S19_quiet_paused', 'S22_lexy_words', 'S23_else_form']) {
      expect(ASSERT, s).toContain(`'${s}'`);
    }
  });

  it('N1: the counts script only reads and selects no words, names or numbers of a person', () => {
    const sql = code(repoFile('scripts/whatsapp-natural-counts.sql'));
    expect(sql).not.toMatch(/\b(insert|update|delete|create|alter|drop|grant|call|do)\b/i);
    expect(sql).not.toMatch(/\bbody\b|full_name|phone_e164|recipient_sha256|provider_sha256/);
  });
});
