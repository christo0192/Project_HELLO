/**
 * 0230 "Call me now" on WhatsApp (M053): the migration text.
 *
 * The five earlier functions 0230 re-declares are their newest earlier body byte for byte plus hunks
 * marked `-- ▼ 0230 tap <tag>` / `-- ▲ 0230 tap <tag>`, pinned here by stripping the hunks back.
 * whatsapp_wait_until is a five-line SQL function: its hunk sits inside the CASE, between the first
 * WHEN line and its THEN line, and still only inserts lines (stripped, the 0216 body comes back byte
 * for byte, so a notice that is not variant 'tap' keeps 0216's answer). The behaviour on rows is proven
 * by app/supabase/tests/whatsapp_tap_assert.sql (scripts/test-whatsapp-tap.sh), and Christy's and
 * Lexy's rules by whatsapp_assert.sql / whatsapp_lexy_assert.sql with 0230 applied.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0230_whatsapp_tap_to_call.sql';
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

function stripHunks(body: string): { residue: string; tags: string[] } {
  const tags: string[] = [];
  const re = /^[ \t]*-- ▼ 0230 tap ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0230 tap ([^\n]+)\n/gm;
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    if (/-- was: /.test(inner)) throw new Error(`hunk ${open} changes a line; 0230 only inserts`);
    tags.push(open);
    return '';
  });
  if (/▼ 0230|▲ 0230/.test(residue)) throw new Error('unbalanced 0230 hunk marker');
  return { residue, tags };
}

/** The newest declaration of a function in the migrations before 0230. */
function newestBefore(name: string): { file: string; body: string } {
  for (const f of files().filter((x) => x < FILE).reverse()) {
    const text = read(f);
    if (text.includes(`create or replace function screening_v2.${name}(`)) return { file: f, body: bodyIn(text, name) };
  }
  throw new Error(`${name} has no declaration before ${FILE}`);
}

const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

const REDECLARED: [string, string, string[]][] = [
  ['whatsapp_apply_action', '0222_whatsapp_lexy.sql', ['dispatch']],
  ['whatsapp_record_inbound', '0222_whatsapp_lexy.sql', ['map']],
  ['phone_whatsapp_gate', '0216_whatsapp.sql', ['declare', 'warm']],
  ['whatsapp_plan', '0216_whatsapp.sql', ['flight', 'stale']],
  ['whatsapp_wait_until', '0216_whatsapp.sql', ['wait']],
];

const NEW_FUNCTIONS = [
  'whatsapp_tap_ttl_minutes', 'whatsapp_tap_daily_max', 'whatsapp_tap_offer_gap_minutes', 'whatsapp_tap_on',
  'whatsapp_tap_auto_at', 'whatsapp_tap_honoured', 'whatsapp_tap_gate', 'whatsapp_tap_takes', 'whatsapp_tap_offerable',
  'whatsapp_tap_press', 'whatsapp_tap_apply', 'list_phone_wa_tap_due', 'whatsapp_tap_followups',
  'whatsapp_chat_settle_tap', 'whatsapp_tap_choose', 'set_whatsapp_tap_switch', 'whatsapp_tap_overview',
];

describe('0230 placement', () => {
  it('owns its number and comes after 0222 and 0229', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0230_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0222_whatsapp_lexy.sql'));
    // 0229 by its number only: another suite pins which files may name that migration's objects.
    const before = all.findIndex((f) => f.startsWith('0229_'));
    expect(before).toBeGreaterThanOrEqual(0);
    expect(all.indexOf(FILE)).toBeGreaterThan(before);
  });
});

describe('the five re-declared functions: the newest earlier body byte for byte plus marked hunks', () => {
  for (const [name, from, tags] of REDECLARED) {
    it(`${name} (newest before 0230: ${from})`, () => {
      const prior = newestBefore(name);
      expect(prior.file).toBe(from);
      const s = stripHunks(bodyIn(SQL, name));
      expect(s.tags).toEqual(tags);
      expect(s.residue).toBe(prior.body);
    });
  }

  it('whatsapp_wait_until: whole CASE kept; the hunk answers only for a tap-variant notice', () => {
    const wait = bodyIn(SQL, 'whatsapp_wait_until');
    const hunk = wait.slice(wait.indexOf('-- ▼ 0230 tap wait'), wait.indexOf('-- ▲ 0230 tap wait'));
    expect(hunk).toContain("and (n).variant = 'tap'");
    expect(hunk).toContain('then screening_v2.whatsapp_tap_auto_at((n).sent_at)');
    // stripped, 0216's sent_at + 10 minutes is the answer for every other notice
    expect(stripHunks(wait).residue).toContain('then (n).sent_at + make_interval(mins => screening_v2.whatsapp_wait_minutes()) end');
  });

  it('re-declares no other earlier function, no 0214 function and no other phone function', () => {
    const before = files().filter((f) => f < FILE).map(read);
    const redeclared = declared(SQL).filter((n) => before.some((t) => t.includes(`function screening_v2.${n}(`)));
    expect(redeclared.sort()).toEqual(REDECLARED.map(([n]) => n).sort());
    const m0214 = read('0214_hiku_ashby_call_now.sql');
    for (const n of declared(m0214)) expect(SQL, n).not.toContain(`function screening_v2.${n}(`);
    expect(SQL).not.toMatch(/function screening_v2\.(admit_|apply_phone_event|ensure_ashby|partner_|phone_route_|phone_due_)/);
    expect(declared(SQL).filter((n) => n.startsWith('phone_'))).toEqual(['phone_whatsapp_gate']);
  });

  it('the hunks act only when the switch is on or a tap row exists', () => {
    const apply = bodyIn(SQL, 'whatsapp_apply_action');
    // after the opted-out return and the Lexy dispatch
    expect(apply.indexOf('-- ▼ 0230 tap dispatch')).toBeGreaterThan(apply.indexOf('-- ▲ 0222 lexy dispatch'));
    expect(apply.indexOf('-- ▼ 0230 tap dispatch')).toBeGreaterThan(apply.indexOf("return 'opted_out';"));
    expect(bodyIn(SQL, 'whatsapp_tap_takes')).toContain('select screening_v2.whatsapp_tap_on() and exists (');
    const inbound = bodyIn(SQL, 'whatsapp_record_inbound');
    const map = inbound.slice(inbound.indexOf('-- ▼ 0230 tap map'), inbound.indexOf('-- ▲ 0230 tap map'));
    expect(map).toContain('and screening_v2.whatsapp_tap_on()');
    expect(map).toContain("t.lane in ('warm', 'cold')");
    expect(inbound.indexOf('-- ▼ 0230 tap map')).toBeGreaterThan(inbound.indexOf('-- ▲ 0222 lexy call ask'));
    expect(inbound.indexOf('-- ▲ 0230 tap map')).toBeLessThan(inbound.indexOf('v_done := screening_v2.whatsapp_apply_action('));
    const gate = bodyIn(SQL, 'phone_whatsapp_gate');
    // warm branch only, after the Call now check, before the governing notice
    expect(gate.indexOf('-- ▼ 0230 tap warm')).toBeGreaterThan(gate.indexOf('whatsapp_call_now_honoured(v_eng.id, p_now)'));
    expect(gate.indexOf('-- ▼ 0230 tap warm')).toBeGreaterThan(gate.indexOf("if v_link.call_lane = 'cold' then"));
    expect(gate.indexOf('-- ▲ 0230 tap warm')).toBeLessThan(gate.indexOf('v_msg := screening_v2.whatsapp_governing_notice'));
    const tapGate = bodyIn(SQL, 'whatsapp_tap_gate');
    expect(tapGate).toContain('if screening_v2.whatsapp_tap_on() and screening_v2.whatsapp_tap_honoured(p_engagement_id, p_now) then');
    expect(tapGate.match(/whatsapp_governing_notice/g)).toHaveLength(1); // the notice read once (M5)
    expect(tapGate).toContain('language plpgsql');
    const plan = bodyIn(SQL, 'whatsapp_plan');
    const stale = plan.slice(plan.indexOf('-- ▼ 0230 tap stale'), plan.indexOf('-- ▲ 0230 tap stale'));
    expect(stale).toContain("if v_stale and exists (select 1 from screening_v2.whatsapp_messages m");
    expect(stale).toContain("and m.variant = 'tap'");
  });
});

describe('the challenge fixes (challenge.md, rulings R-2)', () => {
  const press = bodyIn(SQL, 'whatsapp_tap_press');
  it('X3: only the gate park on a never-dialled cycle, bounded by 15 minutes or the notice wait, is shortened', () => {
    expect(press).toContain('and not screening_v2.whatsapp_cycle_announced(v_eng.id, p_now)');
    expect(press).toContain("and v_eng.next_eligible_at <= greatest(p_now + interval '15 minutes',");
    expect(press).toContain('coalesce(screening_v2.whatsapp_wait_until(v_eng.id, p_now), p_now))');
    expect(press).toContain("and ((v_eng.state_reason is distinct from 'call_now' and not v_park) or v_grace) then");
  });
  it('FX-17a: 0104\'s questions grace (its job enqueued within 600 s, no finished set) keeps any hold, a park or call_now too', () => {
    expect(press).toContain("where j.name = 'candidate.questions'");
    expect(press).toContain("and j.dedup_key = 'candidate-questions:' || v_link.id::text");
    expect(press).toContain("and j.created_at > p_now - interval '600 seconds')");
    expect(press).toContain("where q.engagement_id = v_eng.id and q.status in ('ready', 'failed'));");
    expect(press.indexOf('v_grace :=')).toBeLessThan(press.indexOf('or v_grace) then'));
  });
  it('FX-1: only a hold shaped like the gate\'s own park, and never with an infra backoff in the last hour', () => {
    expect(press).toContain("and (v_eng.next_eligible_at = v_eng.updated_at + interval '15 minutes'");
    expect(press).toContain('or v_eng.next_eligible_at = screening_v2.whatsapp_wait_until(v_eng.id, p_now))');
    expect(press).toContain("and a.abandon_reason = 'infra_deferred'");
    expect(press).toContain("and coalesce(a.ended_at, a.admitted_at) > p_now - interval '1 hour');");
  });
  it('FX-6: a tap from a number that is no longer the candidate\'s closes and writes no Yes', () => {
    expect(press).toContain('elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then');
    expect(bodyIn(SQL, 'whatsapp_tap_apply')).toContain('and screening_v2.sha256_hex(c.phone_e164) = v_thr.recipient_sha256);');
    expect(bodyIn(SQL, 'whatsapp_tap_apply')).toContain("if v_thr.lane = 'cold' and v_thr.answer is null and v_same then");
  });
  it('FX-17b: the number is checked before anything is cleared; a changed number clears nothing', () => {
    const apply = bodyIn(SQL, 'whatsapp_tap_apply');
    expect(apply.indexOf('v_same := exists')).toBeGreaterThan(0);
    expect(apply.indexOf('v_same := exists')).toBeLessThan(apply.indexOf('pending_confirm = null'));
    expect(apply).toContain('if v_same or v_eng.id is null then');
  });
  it('FX-16: the old button with the switch off acknowledges only a thread neither deferred nor booked', () => {
    const act = bodyIn(SQL, 'whatsapp_apply_action');
    expect(act).toContain('and not coalesce(v_thr.deferred_until > p_now and v_thr.deferral_cycle = v_eng.cycle_number, false)');
    expect(act).toContain("and v_eng.state <> 'scheduled'");
    expect(act.indexOf("if v_action = 'tap_off' then")).toBeLessThan(act.indexOf("where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed'))"));
  });
  it('FX-15: a stamped warm tap records the ask too', () => {
    expect(bodyIn(SQL, 'whatsapp_tap_apply')).toContain("and v_out in ('stamped', 'soon', 'out_of_hours', 'tomorrow') then");
  });
  it('X4: a moved retry is due now', () => {
    expect(press).toContain("set state = 'eligible', state_reason = 'call_now', next_eligible_at = p_now,");
    expect(press).toContain("'wa_tap:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none')");
  });
  it('M1 / M2: every cold tap on an open question writes the Yes; the newest word clears a confirmation and deferral', () => {
    const apply = bodyIn(SQL, 'whatsapp_tap_apply');
    expect(apply).toContain("if v_thr.lane = 'cold' and v_thr.answer is null and v_same then\n");
    expect(apply).toContain("set answer = 'yes', answer_at = coalesce(p_at, p_now), answer_source = p_source");
    expect(apply).toContain('deferred_until = case when deferral_cycle = v_eng.cycle_number then null else deferred_until end');
    expect(apply.indexOf('pending_confirm = null')).toBeLessThan(apply.indexOf('whatsapp_tap_press(p_thread_id, p_now)'));
  });
  it('M3: no pre-warm read', () => {
    expect(SQL).not.toContain('function screening_v2.whatsapp_tap_stamped_at(');
    expect(SQL).not.toMatch(/screening_v2\.whatsapp_tap_stamped_at\(/);
  });
  it('M5: an index on tap_engagement_id', () => {
    expect(SQL).toContain('on screening_v2.whatsapp_threads (tap_engagement_id) where tap_engagement_id is not null;');
  });
  it('R-1: the chat offer at most once per whatsapp_tap_offer_gap_minutes() (30), keyed on the inner answer', () => {
    expect(bodyIn(SQL, 'whatsapp_tap_offer_gap_minutes')).toContain('select 30');
    const settle = bodyIn(SQL, 'whatsapp_chat_settle_tap');
    expect(settle).toContain("v_res ->> 'sent' = 'chat'");
    expect(settle).toContain("m.reply_code = 'chat_tap'");
    expect(settle).toContain('make_interval(mins => screening_v2.whatsapp_tap_offer_gap_minutes())');
  });
});

describe('the drift script (scripts/verify-prod-function-drift.sh)', () => {
  const DRIFT = readFileSync(fileURLToPath(new URL('../../../../scripts/verify-prod-function-drift.sh', import.meta.url)), 'utf8');
  const checks = (/CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT)?.[1] ?? '').split('\n').map((l) => l.trim());
  // The nine 0230 lines; later migrations append after them (0231, M054: seven more).
  const start = checks.indexOf('"screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)|whatsapp_tap_gate"');
  const ours = checks.slice(start, start + 9);
  it('appends nine 0230 checks at the end, each token in the 0230 body and (re-declared) in no earlier body', () => {
    expect(ours.map((c) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1])).toEqual([
      'phone_whatsapp_gate', 'whatsapp_apply_action', 'whatsapp_record_inbound', 'whatsapp_plan', 'whatsapp_wait_until',
      'list_phone_wa_tap_due', 'whatsapp_tap_press', 'whatsapp_tap_apply', 'whatsapp_chat_settle_tap',
    ]);
    for (const c of ours) {
      const [, name, token] = /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c) ?? [];
      expect(bodyIn(SQL, name!), c).toContain(token!);
      if (REDECLARED.some(([n]) => n === name)) expect(newestBefore(name!).body, c).not.toContain(token!);
    }
  });
  it('keeps every earlier check line as it was (the earlier tokens of the re-declared five still hold)', () => {
    expect(start).toBeGreaterThan(0);
    for (const c of checks.slice(0, start)) {
      const m = /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c);
      if (!m || !REDECLARED.some(([n]) => n === m[1])) continue;
      expect(bodyIn(SQL, m[1]!), c).toContain(m[2]!);
    }
  });
});

describe('posture', () => {
  it('declares exactly the new functions plus the five re-declared ones', () => {
    expect(declared(SQL).sort()).toEqual([...NEW_FUNCTIONS, ...REDECLARED.map(([n]) => n)].sort());
  });

  it('every function is security definer with only the pinned search_path (no other SET clause)', () => {
    const headers = [...SQL.matchAll(/create or replace function screening_v2\.(\w+)\(([\s\S]*?)\bas \$\$/g)];
    expect(headers).toHaveLength(declared(SQL).length);
    for (const [, name, head] of headers) {
      expect(head, name).toContain('security definer');
      const sets = [...head!.matchAll(/\bset ([a-z_.]+)/g)].map((m) => m[1]);
      expect(sets, name).toEqual(['search_path']);
      expect(head, name).toContain('set search_path = pg_catalog, screening_v2');
    }
    expect(SQL).not.toMatch(/set_config\(|alter system|create role|alter role/i);
    // the only file-level SET is the lock timeout every WhatsApp migration takes
    expect([...SQL.matchAll(/^set (?!search_path)(.*)$/gm)].map((m) => m[0])).toEqual(["set local lock_timeout = '10s';"]);
  });

  it('X5: revoke from public, anon, authenticated and grant to service_role for every new function', () => {
    const loop = SQL.slice(SQL.lastIndexOf('do $$'));
    expect(loop).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(loop).toContain("execute format('grant execute on function %s to service_role', f);");
    for (const n of NEW_FUNCTIONS) {
      const covered = n.startsWith('whatsapp_') || loop.includes(`'${n}'`);
      expect(covered, n).toBe(true);
    }
    expect(loop).toContain("'set_whatsapp_tap_switch'");
    expect(loop).toContain("'list_phone_wa_tap_due'");
    expect(loop).toContain("p.proname like 'whatsapp\\_%'");
  });

  it('constraints are added NOT VALID then validated; the audit keeps every earlier switch name', () => {
    for (const c of ['chk_whatsapp_control_tap', 'chk_whatsapp_threads_tap', 'chk_whatsapp_messages_variant', 'chk_whatsapp_control_events_switch']) {
      expect(SQL).toContain(`drop constraint if exists ${c};`);
      expect(SQL).toContain(`validate constraint ${c};`);
    }
    expect(SQL).toContain("'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap'");
    // columns are nullable or constant-default (metadata-only)
    for (const m of SQL.matchAll(/add column if not exists (\w+)\s+([^,;\n]+)/g)) {
      expect(/null$|default (false|0|120)$/.test(m[2]!.trim()), m[1]).toBe(true);
    }
  });

  it('ships off: nothing writes a row at apply time and tap_on defaults to false', () => {
    expect(SQL).toContain('add column if not exists tap_on           boolean not null default false');
    const outside = SQL.replace(/\$\$[\s\S]*?\$\$/g, '');
    expect(outside).not.toMatch(/\b(insert into|update screening_v2|delete from)\b/);
  });
});
