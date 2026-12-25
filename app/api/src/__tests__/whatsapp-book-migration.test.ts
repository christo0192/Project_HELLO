/**
 * 0246 "Book a call time" on WhatsApp (M063): the migration text.
 *
 * The five earlier functions 0246 re-declares are each their NEWEST earlier body byte for byte plus hunks
 * marked `-- ▼ 0246 book <tag>` / `-- ▲ 0246 book <tag>`. The one hunk that changes a line (the source
 * allowlist of schedule_phone_appointment) keeps the old line as `-- was: <line>`: stripping a hunk puts those
 * lines back, so the residue must equal the earlier body exactly. The behaviour on rows is proven by
 * app/supabase/tests/whatsapp_book_assert.sql (scripts/test-whatsapp-book.sh), with the six earlier WhatsApp
 * assert files run on the same chain.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0246_whatsapp_book_call.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const SQL = read(FILE);

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

/** Strip the 0246 hunks; a hunk's `-- was: ` lines become the lines it replaced. */
function stripHunks(body: string): { residue: string; tags: string[]; changed: string[] } {
  const tags: string[] = [];
  const changed: string[] = [];
  const re = /^[ \t]*-- ▼ 0246 book ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0246 book ([^\n]+)\n/gm;
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    const was = inner.split('\n').filter((l) => /^ *-- was: /.test(l)).map((l) => l.replace(/^ *-- was: /, ''));
    if (was.length > 0) changed.push(open);
    return was.length > 0 ? `${was.join('\n')}\n` : '';
  });
  if (/▼ 0246|▲ 0246/.test(residue)) throw new Error('unbalanced 0246 hunk marker');
  return { residue, tags, changed };
}

/** The body of one hunk (between its markers). */
function hunk(body: string, tag: string): string {
  const open = `-- ▼ 0246 book ${tag}\n`;
  const close = `-- ▲ 0246 book ${tag}\n`;
  const a = body.indexOf(open);
  const b = body.indexOf(close);
  if (a === -1 || b === -1 || b < a) throw new Error(`hunk ${tag} missing`);
  return body.slice(a + open.length, b);
}

const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

function newestBefore(name: string): { file: string; body: string } {
  for (const f of files().filter((x) => x < FILE).reverse()) {
    const text = read(f);
    if (text.includes(`create or replace function screening_v2.${name}(`)) return { file: f, body: bodyIn(text, name) };
  }
  throw new Error(`${name} has no earlier declaration`);
}

const REDECLARED: [string, string, string[], string[]][] = [
  ['schedule_phone_appointment', '0114_phone_outcome_integrity.sql', ['source'], ['source']],
  ['whatsapp_apply_action', '0235_whatsapp_sim_fixes.sql', ['stop', 'stop_maybe', 'typed_no', 'no'], []],
  ['whatsapp_record_inbound', '0230_whatsapp_tap_to_call.sql', ['declare', 'map'], []],
  // The dial-time round (review M2 and minors 6 / 7): the WhatsApp gate that admission and the due read consult,
  // and the chat settle (a chat No confirmation cancels the booking).
  ['phone_whatsapp_gate', '0230_whatsapp_tap_to_call.sql', ['declare', 'gate'], []],
  ['whatsapp_chat_settle', '0216_whatsapp.sql', ['chat_no'], []],
];

const NEW_FUNCTIONS = [
  'whatsapp_book_daily_max', 'whatsapp_book_slot_capacity', 'whatsapp_book_changes_max', 'whatsapp_book_grid',
  'whatsapp_book_on', 'whatsapp_book_slot', 'whatsapp_book_check', 'whatsapp_book_status', 'whatsapp_book_switch_state',
  'whatsapp_book_say', 'whatsapp_book_answer', 'whatsapp_book_list', 'whatsapp_book_ask', 'whatsapp_book_take',
  'whatsapp_book_cancel', 'whatsapp_book_drop', 'whatsapp_book_drop_line', 'whatsapp_book_apply',
  'whatsapp_chat_settle_book', 'set_whatsapp_book_switch', 'list_phone_wa_book_due', 'whatsapp_book_gate',
];

/** The SQL with every comment line removed (statements only). */
const code = (sql: string): string => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');

describe('0246 placement', () => {
  it('owns its number and comes after 0245 and the WhatsApp migrations it builds on', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0246_'))).toEqual([FILE]);
    for (const before of ['0230_whatsapp_tap_to_call.sql', '0231_whatsapp_staff_reply.sql', '0235_whatsapp_sim_fixes.sql',
      '0238_whatsapp_bot_knowledge.sql', '0245_candidate_accent_scores.sql']) {
      expect(all.indexOf(FILE), before).toBeGreaterThan(all.indexOf(before));
    }
  });

  it('sets lock_timeout as its first statement', () => {
    const first = code(SQL).split('\n').find((l) => l.trim() !== '');
    expect(first).toBe("set local lock_timeout = '10s';");
  });
});

describe('the five re-declared functions: the newest body byte for byte plus marked hunks', () => {
  for (const [name, from, tags, changed] of REDECLARED) {
    it(`${name} (newest in ${from})`, () => {
      const prior = newestBefore(name);
      expect(prior.file).toBe(from);
      const s = stripHunks(bodyIn(SQL, name));
      expect(s.tags).toEqual(tags);
      expect(s.changed).toEqual(changed);
      expect(s.residue).toBe(prior.body);
    });
  }

  it('every marker pair is balanced and tagged 0246 book', () => {
    const opens = [...SQL.matchAll(/^[ \t]*-- ▼ (\S+) (\S+) /gm)].filter((m) => m[1] === '0246');
    const closes = [...SQL.matchAll(/^[ \t]*-- ▲ (\S+) (\S+) /gm)].filter((m) => m[1] === '0246');
    expect(opens.length).toBe(10);
    expect(closes.length).toBe(10);
    expect(opens.every((m) => m[2] === 'book') && closes.every((m) => m[2] === 'book')).toBe(true);
  });

  it('declares exactly the new functions plus the five re-declared, each once', () => {
    const names = declared(SQL);
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual([...NEW_FUNCTIONS, ...REDECLARED.map((r) => r[0])].sort());
    const before = files().filter((f) => f < FILE).map(read);
    const redeclared = names.filter((n) => before.some((t) => t.includes(`function screening_v2.${n}(`)));
    expect(redeclared.sort()).toEqual(REDECLARED.map((r) => r[0]).sort());
  });

  it('names schedule_phone_appointment only in its declaration, revoke, grant and comment; never the expiry', () => {
    expect(SQL.split('function screening_v2.schedule_phone_appointment').length - 1).toBe(4);
    expect(SQL).not.toContain('function screening_v2.expire_phone_appointments');
    expect(SQL).toContain('revoke all on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz)\n  from public, anon, authenticated;');
    expect(SQL).toContain('grant execute on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz)\n  to service_role;');
  });
});

describe('the hunks', () => {
  it('schedule: the allowlist gains candidate_whatsapp and nothing else', () => {
    const h = hunk(bodyIn(SQL, 'schedule_phone_appointment'), 'source');
    expect(h).toBe(
      "  -- was:   if p_source is null or p_source not in ('candidate_voice','hr_manual','system_deferral') then\n"
      + "  if p_source is null or p_source not in ('candidate_voice','hr_manual','system_deferral','candidate_whatsapp') then\n"
      + '  ',
    );
  });

  it('apply action: STOP drops the line before the close loop, stop_maybe drops first, no drops before the close', () => {
    const b = bodyIn(SQL, 'whatsapp_apply_action');
    expect(code(hunk(b, 'stop')).trim()).toBe('perform screening_v2.whatsapp_book_drop_line(v_thr.recipient_sha256, p_now);');
    expect(code(hunk(b, 'stop_maybe')).trim()).toBe('perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);');
    expect(code(hunk(b, 'no')).trim()).toBe('perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);');
    const stop = b.indexOf("if v_action = 'stop' then");
    expect(b.indexOf('set opted_out_at = coalesce(opted_out_at, p_now)', stop)).toBeLessThan(b.indexOf('-- ▼ 0246 book stop\n'));
    expect(b.indexOf('-- ▲ 0246 book stop\n')).toBeLessThan(b.indexOf('    for v_link in select t.application_link_id', stop));
    expect(b.indexOf("if v_action = 'stop_maybe' then\n    -- ▼ 0246 book stop_maybe\n")).toBeGreaterThan(-1);
    expect(b.indexOf("return 'confirm_no';")).toBeLessThan(b.indexOf('-- ▼ 0246 book no\n'));
    expect(b.indexOf('-- ▲ 0246 book no\n')).toBeLessThan(b.indexOf("set answer = 'no', answer_at = p_at"));
    // a typed warm "no" drops the booking inside the confirmation branch, before its buttons are queued
    expect(code(hunk(b, 'typed_no')).trim()).toBe('perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);');
    const typed = b.indexOf("if v_thr.lane <> 'cold' and p_source is distinct from 'button' then");
    expect(typed).toBeGreaterThan(-1);
    expect(b.indexOf('-- ▼ 0246 book typed_no\n')).toBeGreaterThan(typed);
    expect(b.indexOf('-- ▲ 0246 book typed_no\n')).toBeLessThan(b.indexOf("perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);"));
    expect(b.indexOf("perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);")).toBeLessThan(b.indexOf("return 'confirm_no';"));
  });

  it('gate: the dial-time read right after the STOP confirmation, before the deferral and both lane rules', () => {
    const b = bodyIn(SQL, 'phone_whatsapp_gate');
    expect(hunk(b, 'declare')).toBe('  v_book text;\n  ');
    expect(code(hunk(b, 'gate')).trim()).toBe(
      'v_book := screening_v2.whatsapp_book_gate(v_eng.id, p_kind, p_now);\n'
      + '  if v_book is not null then\n    return v_book;\n  end if;',
    );
    expect(b.indexOf("return 'wa_confirm';")).toBeLessThan(b.indexOf('-- ▼ 0246 book gate'));
    expect(b.indexOf('-- ▲ 0246 book gate')).toBeLessThan(b.indexOf('if v_thr.id is not null and v_thr.deferred_until is not null'));
    // after the reconnect, bypass and never-on answers, so those stay exactly 0230's
    expect(b.indexOf("if coalesce(current_setting('hiku.whatsapp_gate', true), '') = 'bypass' then")).toBeLessThan(b.indexOf('-- ▼ 0246 book gate'));
    expect(b.indexOf('if not found or v_ctl.ever_on_at is null then')).toBeLessThan(b.indexOf('-- ▼ 0246 book gate'));
  });

  it('the dial-time read: read only, the codes, the day-count predicate and the Call me tomorrow formula', () => {
    const b = bodyIn(SQL, 'whatsapp_book_gate');
    expect(b).toContain('\nstable\n');
    expect(code(b)).not.toMatch(/\b(insert\s+into|update\s+screening_v2\.|delete\s+from|perform)\b/i);
    for (const c of ["return 'wa_book_passed';", "return 'wa_book_day_full';", "return 'wa_deferred';"]) expect(b).toContain(c);
    // only WhatsApp bookings: a live one for a booked dial, the newest (superseded skipped) for an ordinary call
    expect(b).toContain("and ap.source = 'candidate_whatsapp'");
    expect(b).toContain("v_ap.source = 'candidate_whatsapp' and v_ap.status in ('missed', 'cancelled')");
    expect(b).toContain("ap.status <> 'superseded'");
    // the person and the line, today, admission's counted kinds
    expect(b).toContain("a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])");
    expect(b).toContain("(a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')");
    expect(b).toContain('where c2.phone_e164 = v_phone');
    expect(b).toContain('if v_n >= 2 then');
    // whatsapp_apply_action's "tomorrow": the next IST day at the window open plus the wait
    expect(b).toContain('screening_v2.phone_ist_window_open_at())\n                   + make_interval(mins => screening_v2.whatsapp_wait_minutes())');
    expect(bodyIn(SQL, 'whatsapp_apply_action')).toContain(
      'deferred_until = screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())\n'
      + '                              + make_interval(mins => screening_v2.whatsapp_wait_minutes())');
  });

  it('chat settle: a No confirmation drops the booking before the confirmation is stored and sent', () => {
    const b = bodyIn(SQL, 'whatsapp_chat_settle');
    expect(code(hunk(b, 'chat_no')).trim()).toBe(
      "if p_action = 'no' then\n      perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);\n    end if;",
    );
    expect(b.indexOf("if v_kind = 'confirm' then")).toBeLessThan(b.indexOf('-- ▼ 0246 book chat_no'));
    expect(b.indexOf('-- ▲ 0246 book chat_no')).toBeLessThan(b.indexOf("perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_' || p_action, p_now);"));
  });

  it('record inbound: the map sits after the 0230 tap map, before the apply action; X2 and X4 in its text', () => {
    const b = bodyIn(SQL, 'whatsapp_record_inbound');
    expect(hunk(b, 'declare')).toBe('  v_bk       text;\n  ');
    const map = hunk(b, 'map');
    expect(b.indexOf('-- ▲ 0230 tap map')).toBeLessThan(b.indexOf('-- ▼ 0246 book map'));
    expect(b.indexOf('-- ▲ 0246 book map')).toBeLessThan(b.indexOf('v_done := screening_v2.whatsapp_apply_action('));
    // X2: with the switch off every booking button is book_off (never a Yes, never the tap).
    expect(map).toContain("v_bk := case when not screening_v2.whatsapp_book_on() then 'book_off'");
    // only the Yes, call then button takes; a row asks.
    expect(map).toContain("when v_item ->> 'choice' = 'at' then 'book_take'");
    expect(map).toContain("when v_item ->> 'choice' = 'pick' then 'book_pick'");
    // a typed time only with the switch on, and never a tap item.
    expect(map).toContain("coalesce(v_item ->> 'tap', '') <> 'true'");
    expect(map).toContain("screening_v2.whatsapp_book_on() and v_item -> 'book' ->> 'kind' in ('at', 'refused')");
    expect(map).toContain("t.lane in ('warm', 'cold')");
    expect(map).toContain('continue;');
    // the 0216 choice whitelist is untouched
    expect(b).toContain("v_choice := case when v_item ->> 'choice' in ('yes', 'no', 'tomorrow', 'stop', 'later', 'keep')");
  });
});

describe('the schema and the take', () => {
  it('the source CHECK lists the four sources in the spelling checkMembers parses', () => {
    expect(SQL).toContain(
      "add constraint chk_phone_appointments_source check (source in ('candidate_voice','hr_manual','system_deferral','candidate_whatsapp')) not valid;",
    );
    expect(SQL).toContain('validate constraint chk_phone_appointments_source;');
    expect(SQL).toContain('validate constraint chk_whatsapp_threads_book;');
    expect(SQL).toContain('validate constraint chk_whatsapp_control_events_switch;');
    expect(SQL).toContain("'staff_reply', 'book')) not valid;");
    expect(SQL).toContain('add column if not exists book_on boolean not null default false;');
  });

  it('the grid literal is exactly the contract', () => {
    expect(bodyIn(SQL, 'whatsapp_book_grid')).toContain(
      "select array[time '09:30', time '11:00', time '12:30', time '14:00', time '15:30', time '17:00', time '18:30', time '20:00']",
    );
  });

  it('X1: the take books first and writes the Yes and the deferral clear only after an ok, inside one block', () => {
    const b = bodyIn(SQL, 'whatsapp_book_take');
    const block = b.slice(b.indexOf('  begin\n    v_r := screening_v2.schedule_phone_appointment('), b.indexOf("return 'book_take_refused';"));
    const sched = block.indexOf('screening_v2.schedule_phone_appointment(');
    const raise = block.indexOf("raise exception using errcode = 'PWB02'");
    const yes = block.indexOf("answer = case when lane = 'cold' and answer is null then 'yes' else answer end");
    const defer = block.indexOf('deferred_until = case when deferral_cycle = v_eng.cycle_number then null else deferred_until end');
    expect(sched).toBeGreaterThan(-1);
    expect(raise).toBeGreaterThan(sched);
    expect(yes).toBeGreaterThan(raise);
    expect(defer).toBeGreaterThan(raise);
    expect(block).toContain("when sqlstate 'PWB02' then");
    // nothing writes the thread before the check (only the lock and the stale read)
    const head = b.slice(0, b.indexOf('v_code := screening_v2.whatsapp_book_check('));
    expect(head).not.toMatch(/update screening_v2\./);
    expect(b).toContain("'candidate_whatsapp', null, v_own.version, p_now);");
  });
});

describe('posture', () => {
  it('security definer with the pinned search_path and no other SET on every function', () => {
    for (const name of declared(SQL)) {
      const b = bodyIn(SQL, name);
      const head = b.slice(0, b.indexOf('$$'));
      expect(head, name).toContain('security definer');
      expect(head, name).toContain('set search_path = pg_catalog, screening_v2');
      expect(head.match(/\bset\b/g), name).toHaveLength(1);
    }
    // no role, session or function setting anywhere (the migration role is not a superuser)
    expect(code(SQL)).not.toMatch(/\b(alter\s+(function|role|database|user)|set\s+(role|session)|reset\s+role)\b/i);
    expect(code(SQL).match(/^\s*set\s+local\b/gm)).toHaveLength(1);
  });

  it('every new function is revoked from public, anon and authenticated and granted to service_role by the loop', () => {
    expect(SQL).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(SQL).toContain("execute format('grant execute on function %s to service_role', f);");
    for (const n of ['set_whatsapp_book_switch', 'list_phone_wa_book_due', 'list_phone_wa_tap_due', 'set_whatsapp_tap_switch',
      'set_whatsapp_staff_reply_switch', 'phone_whatsapp_gate']) {
      expect(SQL, n).toContain(`'${n}'`);
    }
    expect(SQL).toContain("p.proname like 'whatsapp\\_%'");
    expect(SQL).toContain("notify pgrst, 'reload schema';");
    for (const n of NEW_FUNCTIONS) {
      expect(SQL, n).toMatch(new RegExp(`comment on function screening_v2\\.${n}\\(`));
      expect(n.startsWith('whatsapp_') || ['set_whatsapp_book_switch', 'list_phone_wa_book_due'].includes(n), n).toBe(true);
    }
  });

  it('reads no clock and writes no row at apply time', () => {
    const bodies = NEW_FUNCTIONS.map((n) => code(bodyIn(SQL, n))).join('\n');
    expect(bodies).not.toMatch(/\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b/i);
    // outside function bodies only DDL, comments, the privilege loop and notify
    let outside = SQL;
    for (const n of declared(SQL)) outside = outside.replace(bodyIn(SQL, n), '');
    expect(code(outside)).not.toMatch(/\b(insert\s+into|update\s+screening_v2\.|delete\s+from)\b/i);
  });
});

describe('the prod drift checks (scripts/verify-prod-function-drift.sh)', () => {
  const DRIFT = readFileSync(fileURLToPath(new URL('../../../../scripts/verify-prod-function-drift.sh', import.meta.url)), 'utf8');
  const checks = (/CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT)?.[1] ?? '').split('\n').map((l) => l.trim());
  it('appends seven 0246 checks at the end, each token in the 0246 body and in no earlier body', () => {
    const start = checks.indexOf('"screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)|candidate_whatsapp"');
    expect(start).toBeGreaterThan(0);
    const ours = checks.slice(start, start + 7);
    expect(ours.map((c) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1])).toEqual([
      'schedule_phone_appointment', 'whatsapp_apply_action', 'whatsapp_record_inbound', 'list_phone_wa_book_due', 'whatsapp_book_take',
      'phone_whatsapp_gate', 'whatsapp_chat_settle',
    ]);
    expect(checks.length).toBe(start + 7);
    for (const c of ours) {
      const [, name, token] = /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c) ?? [];
      expect(bodyIn(SQL, name!), c).toContain(token!);
      expect(token, c).not.toContain("'");
      if (REDECLARED.some((r) => r[0] === name)) expect(newestBefore(name!).body, c).not.toContain(token!);
    }
  });
});

describe('the docker harness (scripts/test-whatsapp-book.sh), its CI job and the assert file', () => {
  const repoFile = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url)), 'utf8');
  const HARNESS = repoFile('scripts/test-whatsapp-book.sh');
  it('applies 0246 twice as the non-superuser role, hands the schema back, runs the six earlier assert files and its own', () => {
    expect(HARNESS).toContain('readonly MIGRATION="0246"');
    expect(HARNESS).toContain("hand_to_migrator 'before 0246'");
    expect(HARNESS).toContain("hand_to_migrator 'after every later migration'");
    expect(HARNESS.match(/^apply_as_migrator "\$TARGET"$/gm)).toHaveLength(2);
    expect(HARNESS).toContain("ERROR: 0246 wrote a WhatsApp booking at apply time.");
    const order = ['whatsapp_assert.sql', 'whatsapp_lexy_assert.sql', 'whatsapp_tap_assert.sql', 'whatsapp_staff_reply_assert.sql',
      'whatsapp_sim_fixes_assert.sql', 'whatsapp_knowledge_assert.sql', 'whatsapp_book_assert.sql'].map((f) => HARNESS.indexOf(`run_sql ${f}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it('has its own Supabase CI job and both path filters name the script and the assert file', () => {
    const CI = repoFile('.github/workflows/supabase-ci.yml');
    expect(CI).toMatch(/\n {2}whatsapp-book-test:\n {4}runs-on: ubuntu-latest\n {4}timeout-minutes: 25\n/);
    expect(CI).toContain('        run: bash scripts/test-whatsapp-book.sh');
    expect(CI.match(/^ {6}- 'scripts\/test-whatsapp-book\.sh'$/gm)).toHaveLength(2);
    expect(CI.match(/^ {6}- 'app\/supabase\/tests\/whatsapp_book_assert\.sql'$/gm)).toHaveLength(2);
  });
  it('the assert file: one transaction, rolled back; wb FAIL; the X1..X4 scenarios', () => {
    const ASSERT = repoFile('app/supabase/tests/whatsapp_book_assert.sql');
    expect(ASSERT).toMatch(/\nbegin;\n/);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
    expect(ASSERT).toContain("raise exception 'wb FAIL %/%: %'");
    for (const s of ['B02_x1_refusal', 'B03_x1_success', 'B04_x2_switch_off', 'B05_x3_stop_maybe', 'B06_x3_stop_and_no', 'B07_x4_ask_only',
      'B08_slot_edges', 'B09_two_a_day', 'B10_capacity', 'B11_change_and_cancel', 'B12_taken', 'B13_phone_parsing', 'B14_due_read',
      'B15_duplicate', 'B16_quiet_and_cap', 'B17_switch', 'B18_stale_cancel',
      'B19_dial_two_a_day', 'B20_slot_passed', 'B21_decline_in_words', 'B22_ended_defers']) {
      expect(ASSERT, s).toContain(`'${s}'`);
    }
  });
});
