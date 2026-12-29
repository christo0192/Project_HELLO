/**
 * 0246 "Book a call time" on WhatsApp (M063): the migration text.
 *
 * The six earlier functions 0246 re-declares are each their NEWEST earlier body byte for byte plus hunks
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
  // and the chat settle (a chat No confirmation holds the booking until a button, review2 M2 / minor 1).
  ['phone_whatsapp_gate', '0230_whatsapp_tap_to_call.sql', ['declare', 'gate'], []],
  ['whatsapp_chat_settle', '0216_whatsapp.sql', ['chat_no'], []],
  // review2 M3: the warm planner never counts or notices a cycle the booking rules hold.
  ['whatsapp_plan', '0230_whatsapp_tap_to_call.sql', ['flight', 'stale', 'warm'], []],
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

describe('the six re-declared functions: the newest body byte for byte plus marked hunks', () => {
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
    expect(opens.length).toBe(13);
    expect(closes.length).toBe(13);
    expect(opens.every((m) => m[2] === 'book') && closes.every((m) => m[2] === 'book')).toBe(true);
  });

  it('declares exactly the new functions plus the six re-declared, each once', () => {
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
    const stop = b.indexOf("if v_action = 'stop' then");
    expect(b.indexOf('set opted_out_at = coalesce(opted_out_at, p_now)', stop)).toBeLessThan(b.indexOf('-- ▼ 0246 book stop\n'));
    expect(b.indexOf('-- ▲ 0246 book stop\n')).toBeLessThan(b.indexOf('    for v_link in select t.application_link_id', stop));
    expect(b.indexOf("if v_action = 'stop_maybe' then\n    -- ▼ 0246 book stop_maybe\n")).toBeGreaterThan(-1);
    // Not interested: stale against a newer booking tap while that booking is live (review2 minor 1), else the drop,
    // after the typed confirmation branch and before the cycle is closed
    const no = code(hunk(b, 'no'));
    expect(no).toContain('if v_thr.book_tap_at is not null and p_at is not null and p_at < v_thr.book_tap_at and exists (');
    expect(no).toContain("return 'stale';");
    expect(no.trim().endsWith('perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);')).toBe(true);
    expect(b.indexOf("return 'confirm_no';\n    end if;\n    -- ▼ 0246 book no\n")).toBeGreaterThan(-1);
    expect(b.indexOf('-- ▲ 0246 book no\n')).toBeLessThan(b.indexOf("set answer = 'no', answer_at = p_at"));
  });

  it('apply action (review2 M2, review3 B): a typed warm no with a live WhatsApp booking holds it, never drops it; cold keeps today', () => {
    const b = bodyIn(SQL, 'whatsapp_apply_action');
    const h = code(hunk(b, 'typed_no'));
    // a warm (not cold) thread, any typed source, only with a live candidate_whatsapp booking on the link
    expect(h).toContain("if v_thr.lane <> 'cold' and p_source is distinct from 'button'");
    expect(h).toContain("ap.source = 'candidate_whatsapp'");
    expect(h).toContain("ap.status in ('scheduled', 'confirmed')");
    // the confirmation is stored (the gate reads it) and the buttons go; nothing is cancelled here
    expect(h).toContain("set pending_confirm = 'no', pending_confirm_at = p_now");
    expect(h).toContain("perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);");
    expect(h).not.toContain('whatsapp_book_drop');
    // review2 minor 1: an older "no" never holds the newer booking (today's buttons follow)
    expect(h).toContain('and (v_thr.book_tap_at is null or p_at is null or p_at >= v_thr.book_tap_at)');
    expect(h).not.toContain("return 'stale';");
    // after the no_again answer, before today's warm typed-no branch (which is 0235's again)
    expect(b.indexOf("return 'no_again';\n    end if;\n    -- ▼ 0246 book typed_no\n")).toBeGreaterThan(-1);
    expect(b.indexOf('-- ▲ 0246 book typed_no\n')).toBeLessThan(b.indexOf("if v_thr.lane <> 'cold' and p_source is distinct from 'button' then"));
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
    expect(b).toContain("v_ap.source = 'candidate_whatsapp' and v_ap.status in ('missed', 'cancelled') then");
    expect(b).toContain("ap.status <> 'superseded'");
    // the person and the line, today, admission's counted kinds
    expect(b).toContain("a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])");
    expect(b).toContain("(a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')");
    expect(b).toContain('where c2.phone_e164 = v_phone');
    expect(b).toContain('if v_n >= 2 then');
    // whatsapp_apply_action's "tomorrow": the next IST day at the window open plus the wait
    expect(b).toContain('v_end := least(v_ap.ends_at, v_ap.updated_at);');
    expect(b).toContain('screening_v2.whatsapp_ist_at(v_end, 1, screening_v2.phone_ist_window_open_at())\n'
      + '                 + make_interval(mins => screening_v2.whatsapp_wait_minutes())');
    // review2 M1: a Call me now press on the link after the booking ended ends the wait (not one refused as closed)
    expect(b).toContain("(t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow') and t.tap_outcome_at > v_end)");
    expect(b).toContain('(t.tap_asked_engagement_id = p_engagement_id and t.tap_asked_at > v_end)');
    // review2 M2: a booked dial is held while the link's No confirmation is pending, after the slot-passed answer
    expect(b).toContain("where e.id = p_engagement_id and t.pending_confirm = 'no' and t.lane = 'warm') then\n      return 'wa_confirm';");
    expect(b.indexOf("return 'wa_book_passed';")).toBeLessThan(b.indexOf("return 'wa_confirm';"));
    expect(b.indexOf("return 'wa_confirm';")).toBeLessThan(b.indexOf("return 'wa_book_day_full';"));
    expect(bodyIn(SQL, 'whatsapp_apply_action')).toContain(
      'deferred_until = screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())\n'
      + '                              + make_interval(mins => screening_v2.whatsapp_wait_minutes())');
  });

  it('chat settle (review2 M2 / minor 1): a No confirmation is stored as before (it holds the booking); a stale turn stores none', () => {
    const b = bodyIn(SQL, 'whatsapp_chat_settle');
    expect(code(hunk(b, 'chat_no')).trim()).toBe(
      "if p_action = 'no' and v_thr.book_tap_at is not null and v_thr.book_tap_at > p_claimed_at then\n"
      + "      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);\n"
      + "      return jsonb_build_object('status', 'ok', 'sent', 'confirm_no');\n"
      + '    end if;',
    );
    expect(b).not.toContain('whatsapp_book_drop');
    expect(b.indexOf("if v_kind = 'confirm' then")).toBeLessThan(b.indexOf('-- ▼ 0246 book chat_no'));
    expect(b.indexOf('-- ▲ 0246 book chat_no')).toBeLessThan(b.indexOf('set pending_confirm = p_action, pending_confirm_at = p_now'));
  });

  it('plan (review2 M3): a cycle the booking rules hold is never in flight or stale and gets no notice while held', () => {
    const b = bodyIn(SQL, 'whatsapp_plan');
    const held = "screening_v2.whatsapp_book_gate(e.id, 'initial', greatest(p_now, coalesce(e.next_eligible_at, p_now))) is null";
    expect(code(hunk(b, 'flight')).trim()).toBe(`and ${held}`);
    expect(code(hunk(b, 'stale')).trim()).toBe(`and ${held}`);
    expect(code(hunk(b, 'warm')).trim()).toBe("and screening_v2.whatsapp_book_gate(e.id, 'initial', p_now) is null");
    // each right before the row-ready test of its query: the in-flight count, the 0230 stale recount, the warm select
    expect(b.indexOf('-- ▲ 0246 book flight\n')).toBeLessThan(b.indexOf('-- ▼ 0230 tap stale'));
    expect(b.indexOf('-- ▼ 0230 tap stale')).toBeLessThan(b.indexOf('-- ▼ 0246 book stale\n'));
    expect(b.indexOf('-- ▲ 0246 book stale\n')).toBeLessThan(b.indexOf('-- ▲ 0230 tap stale'));
    expect(b.indexOf('and not screening_v2.whatsapp_call_now_honoured(e.id, p_now)\n           -- ▼ 0246 book warm\n')).toBeGreaterThan(-1);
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
    // review2 M2: a whole-message "no" whose thread's newest message from us (24 hours) is the ask: booking code's
    expect(map).toContain("elsif v_kind = 'text' and v_action = 'no' and screening_v2.whatsapp_book_on()");
    expect(map).toContain("select left(m.reply_code, 6) = 'bkask_' from screening_v2.whatsapp_messages m");
    expect(map).toContain("v_bk := 'book_decline';");
    const apply = bodyIn(SQL, 'whatsapp_book_apply');
    expect(apply).toContain("if p_kind in ('book_ask', 'book_refused', 'book_decline')");
    expect(apply).toContain("return 'book_decline_have';");
    expect(apply).toContain("return 'book_decline_list';");
    // review3 A: while a warm No confirmation is pending, a "no" to the ask asks it again (no "your call is booked")
    expect(apply).toContain("if v_at is not null and v_thr.lane = 'warm' and v_thr.pending_confirm = 'no' then");
    expect(apply).toContain("return 'book_decline_confirm';");
    expect(code(apply)).not.toMatch(/set pending_confirm|whatsapp_book_drop|cancel_phone_appointment/);
    // review3 A: keeping the booking ends the hold: the same time asked again, [Yes, call then] for it, a chat schedule turn
    const clear = "set pending_confirm = null, pending_confirm_at = null, updated_at = p_now";
    const ans = bodyIn(SQL, 'whatsapp_book_answer');
    expect(ans.indexOf("if p_mode = 'ask' then")).toBeGreaterThan(ans.indexOf("if p_code = 'have' and p_slot is not null then"));
    expect(ans).toContain(clear);
    const take = bodyIn(SQL, 'whatsapp_book_take');
    expect(take.indexOf(clear)).toBeLessThan(take.indexOf("return 'book_take_again';"));
    expect(take.indexOf("if v_code = 'have' then")).toBeLessThan(take.indexOf(clear));
    const cs = bodyIn(SQL, 'whatsapp_chat_settle_book');
    expect(cs.indexOf(clear)).toBeLessThan(cs.indexOf("v_out := 'book_have';"));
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
  it('appends eight 0246 checks at the end, each token in the 0246 body and in no earlier body', () => {
    const start = checks.indexOf('"screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)|candidate_whatsapp"');
    expect(start).toBeGreaterThan(0);
    const ours = checks.slice(start, start + 8);
    expect(ours.map((c) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1])).toEqual([
      'schedule_phone_appointment', 'whatsapp_apply_action', 'whatsapp_record_inbound', 'list_phone_wa_book_due', 'whatsapp_book_take',
      'phone_whatsapp_gate', 'whatsapp_chat_settle', 'whatsapp_plan',
    ]);
    // 0250 to 0253 (M064) append five after these: the dial stamp, the due read, the event apply, the call-back digits and press; 0254 one more, the event apply again; 0255 one: the put-back; 0256 (a candidate calls in) thirty-one; 0257 (requests on an inbound screening) thirteen.
    // Sources (M067) appends six more (whatsapp-sources-migration.test.ts).
    expect(checks.slice(start + 8).filter((l) => l.startsWith('"')).map((c) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1])).toEqual([
      'stamp_phone_attempt_dial', 'list_phone_due', 'apply_phone_event', 'phone_callback_digits', 'phone_callback_press',
      'apply_phone_event', 'abandon_phone_attempt_infra',
      'admit_phone_attempt', 'apply_phone_event', 'ensure_ashby_phone_engagement', 'phone_due_row_dialable',
      'phone_due_sibling_blocked', 'phone_engagement_reached_dials', 'reclaim_phone_attempt_leases', 'release_ashby_number_after_identity_mismatch',
      'phone_inbound_max_live', 'phone_inbound_postcall_hold', 'phone_inbound_unbridged_guard', 'phone_inbound_refusal_is_opt_out',
      'phone_inbound_reopen_closed', 'phone_inbound_mismatch_releases_number', 'phone_inbound_preconsent_next_at', 'phone_inbound_server_take',
      'phone_inbound_server_release', 'phone_inbound_pick_engagement', 'phone_inbound_capacity_full', 'phone_inbound_hour_full', 'phone_inbound_marker_hold',
      'phone_inbound_clear_marker', 'end_phone_inbound_attempt_unbridged', 'end_phone_inbound_attempt_for_call', 'open_phone_inbound_cycle',
      'phone_inbound_admit', 'phone_inbound_answer', 'phone_inbound_set_session', 'phone_inbound_mark_barrier',
      'phone_session_inbound_context', 'phone_inbound_orphan_read',
      'phone_callback_hangup', 'phone_callback_digits', 'phone_callback_report', 'phone_callback_press',
      'whatsapp_tap_press', 'partner_press_call_now', 'schedule_phone_appointment', 'request_phone_rescreen',
      'whatsapp_plan', 'confirm_candidate_voice_callback',
      // 0265 and 0266 (M065, a caller's own time): their lines stand after the re-declared bodies of 0257 (m065-own-time.test.ts)
      'schedule_phone_appointment', 'confirm_candidate_voice_callback',
      'phone_inbound_mark_bridged', 'phone_inbound_bot_lost', 'phone_inbound_guard_hold',
      'whatsapp_source_read_done', 'whatsapp_source_make_live', 'whatsapp_source_check_claim',
      'whatsapp_source_pages', 'whatsapp_source_for_thread', 'whatsapp_source_for_invite',
      // 0260 (M066, a natural chat) appends its six after those (whatsapp-natural-migration.test.ts)
      'whatsapp_record_inbound', 'whatsapp_natural_open_ask', 'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim', 'whatsapp_natural_settle',
      'whatsapp_book_gate',
      // 0261 (M066, everyday times): whatsapp-natural-times-migration.test.ts
      'whatsapp_natural_pick', 'whatsapp_natural_route', 'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim',
      'whatsapp_natural_settle', 'whatsapp_natural_hold_until', 'set_whatsapp_natural_part', 'set_whatsapp_natural_hinglish_switch',
      'whatsapp_natural_settle_led', 'whatsapp_chat_claim', 'whatsapp_lexy_chat_claim',
      'whatsapp_said_no', 'whatsapp_book_gate', 'whatsapp_natural_ack_code', 'whatsapp_book_ask', 'phone_whatsapp_gate',
      // 0264 (M067, Sources check 2): whatsapp-source-judge-2-migration.test.ts
      'whatsapp_source_judge_lock', 'whatsapp_source_judge_now', 'whatsapp_lifted_no_code', 'whatsapp_book_answer',
      // 0267 ("Call me now" only while a call can go out): whatsapp-offer-held-migration.test.ts
      'whatsapp_tap_offerable', 'whatsapp_tap_followups', 'whatsapp_chat_settle_tap',
      // 0268 (a call the candidate asks for on WhatsApp): whatsapp-asked-call.test.ts
      'whatsapp_ask_reply', 'phone_outbound_cycles', 'whatsapp_queue_reply', 'phone_whatsapp_gate', 'whatsapp_tap_press',
      'stamp_phone_attempt_dial', 'partner_press_call_now', 'request_phone_rescreen',
      // 0269 (no call straight back after a hang-up): m069-drop-rule-migration.test.ts
      'phone_drop_quick_percent', 'phone_drop_position', 'phone_cycle_auto_dials', 'phone_drop_earlier', 'phone_drop_session_held',
      'phone_drop_recording_waits', 'phone_session_gate_stale', 'phone_drop_wait', 'phone_drop_nothing_left', 'phone_drop_over',
      'phone_attempt_score_suppression', 'phone_session_callback_leg', 'get_phone_assessment_state', 'finalize_phone_partial_sessions', 'sweep_phone_stranded_recordings',
      'work_probe_phone', 'reclaim_phone_attempt_leases', 'apply_phone_event', 'confirm_candidate_voice_callback', 'schedule_phone_appointment',
      'phone_callback_press', 'stamp_phone_attempt_dial', 'whatsapp_tap_press', 'whatsapp_tap_followups', 'whatsapp_book_check', 'whatsapp_natural_ack_code',
      'commit_phone_question_boundary', 'commit_phone_question_boundary_with_coverage', 'whatsapp_now_fits',
      // 0270 (a message after a missed booked call or a cut-off): whatsapp-call-followups-migration.test.ts
      'whatsapp_call_followups_on', 'whatsapp_call_followup_code', 'whatsapp_call_followups', 'whatsapp_tap_followups', 'whatsapp_natural_kind', 'whatsapp_natural_open_ask',
      'whatsapp_natural_named', 'whatsapp_natural_last_job', 'whatsapp_natural_undo', 'whatsapp_natural_undo_pick', 'whatsapp_natural_undo_ask', 'whatsapp_natural_undo_chat',
      'whatsapp_natural_pick', 'whatsapp_natural_when_time', 'whatsapp_natural_wish', 'whatsapp_natural_route', 'whatsapp_natural_claim', 'whatsapp_natural_role_hold', 'whatsapp_natural_leave', 'whatsapp_natural_pick',
    ]);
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
      'B19_dial_two_a_day', 'B20_slot_passed', 'B21_decline_in_words', 'B21b_decline_more', 'B21c_keep_releases', 'B22_ended_defers',
      'B23_tap_ends_wait', 'B24_planner', 'B25_stale_decline', 'B01_parity_book_on']) {
      expect(ASSERT, s).toContain(`'${s}'`);
    }
  });
});
