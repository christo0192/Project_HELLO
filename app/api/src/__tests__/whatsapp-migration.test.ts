/**
 * 0216 / 0217 WhatsApp before Christy's calls (M050): the migration text.
 *
 * Rule 7 of the build: every re-declared function is its newest body byte for byte plus marked
 * hunks, pinned here by stripping the hunks back. phone_route_admit and phone_due_row_dialable come
 * from 0208, phone_due_sibling_blocked from 0186 and partner_phone_facts from 0213. The behaviour on
 * rows is proven by app/supabase/tests/whatsapp_assert.sql (PGlite and the local stack).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE_0216 = '0216_whatsapp.sql';
const FILE_0217 = '0217_whatsapp_partner_facts.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const M0216 = read(FILE_0216);
const M0217 = read(FILE_0217);

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

type Stripped = { residue: string; tags: string[]; wasLines: string[] };
function stripHunks(body: string, mig: string): Stripped {
  const tags: string[] = [];
  const wasLines: string[] = [];
  const re = new RegExp(`^[ \\t]*-- ▼ ${mig} ([^\\n]+)\\n([\\s\\S]*?)^[ \\t]*-- ▲ ${mig} ([^\\n]+)\\n`, 'gm');
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    let restored = '';
    for (const line of inner.split('\n')) {
      const was = /^([ \t]*)-- was: (.*)$/.exec(line);
      if (was) {
        restored += `${was[1]}${was[2]}\n`;
        wasLines.push(was[2]!);
      }
    }
    return restored;
  });
  if (new RegExp(`▼ ${mig}|▲ ${mig}`).test(residue)) throw new Error(`unbalanced ${mig} hunk marker`);
  return { residue, tags, wasLines };
}

/** The newest declaration of a function in the migrations before `before`. */
function newestBefore(name: string, before: string): { file: string; body: string } {
  const earlier = files().filter((f) => f < before).reverse();
  for (const f of earlier) {
    const text = read(f);
    if (text.includes(`create or replace function screening_v2.${name}(`)) return { file: f, body: bodyIn(text, name) };
  }
  throw new Error(`${name} has no declaration before ${before}`);
}

describe('0216 / 0217 placement', () => {
  it('each owns its number and 0217 follows 0216', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0216_'))).toEqual([FILE_0216]);
    expect(all.filter((f) => f.startsWith('0217_'))).toEqual([FILE_0217]);
    expect(all.indexOf(FILE_0217)).toBeGreaterThan(all.indexOf(FILE_0216));
  });

  it('no later migration re-declares a function 0216 or 0217 declares', () => {
    const declared = (sql: string) => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);
    const own = new Set([...declared(M0216), ...declared(M0217)]);
    // 0222 (M052, Lexy on WhatsApp) re-declares exactly these four, each 0216's body byte for byte plus
    // marked hunks; whatsapp-lexy-migration.test.ts pins that.
    const lexy = new Set(['whatsapp_apply_action', 'whatsapp_record_inbound', 'whatsapp_claim', 'whatsapp_settle']);
    // 0230 (M053, "Call me now") re-declares exactly these five, each the newest earlier body byte for
    // byte plus marked hunks; whatsapp-tap-migration.test.ts pins that.
    const tap = new Set(['whatsapp_apply_action', 'whatsapp_record_inbound', 'phone_whatsapp_gate', 'whatsapp_plan',
      'whatsapp_wait_until']);
    // 0231 (M054, TA replies from HIKU) re-declares these two 0216 functions (and three 0222 ones), the
    // newest body byte for byte plus marked hunks; whatsapp-staff-reply-migration.test.ts pins that.
    const staff = new Set(['whatsapp_chat_claim', 'whatsapp_apply_action']);
    // 0235 (the WhatsApp simulation fixes) re-declares the same two, the newest (0231) body byte for byte plus
    // marked hunks; whatsapp-sim-fixes-migration.test.ts pins that.
    const sim = new Set(['whatsapp_chat_claim', 'whatsapp_apply_action']);
    // 0238 (M057, Bot knowledge) re-declares no function at all (whatsapp-knowledge-migration.test.ts): no
    // exemption, the loop below holds it to that.
    // 0246 (M063, WhatsApp call booking) re-declares these five, the newest body byte for byte plus marked
    // hunks (the gate and the chat settle for the dial-time rules and the chat No, the warm planner for a cycle the
    // booking rules hold); whatsapp-book-migration.test.ts pins that.
    const book = new Set(['whatsapp_apply_action', 'whatsapp_record_inbound', 'phone_whatsapp_gate', 'whatsapp_chat_settle',
      'whatsapp_plan']);
    // 0256 (a candidate calls in) re-declares these two, the 0216 body byte for byte plus one marked block each;
    // m065-inbound-migration.test.ts pins that.
    const inbound = new Set(['phone_due_row_dialable', 'phone_due_sibling_blocked']);
    // 0257 (requests on an inbound screening) re-declares whatsapp_plan the same way (m065-requests-migration.test.ts).
    // 0260 (M066, a natural chat) re-declares the inbound record only, 0246's body byte for byte plus marked hunks;
    // whatsapp-natural-migration.test.ts pins that.
    const natural = new Set(['whatsapp_record_inbound']);
    // 0261 (everyday times) re-declares the chat claim, 0235's body with one marked line changed, and the gate, 0246's body plus
    // one marked hunk (a call the team books during a hold is placed, N103); whatsapp-natural-times-migration.test.ts pins that.
    const times = new Set(['whatsapp_chat_claim', 'phone_whatsapp_gate']);
    // 0267 (no offer of a call while calls are held) re-declares the yes answer, 0216's body plus one line;
    // whatsapp-offer-held-migration.test.ts pins that.
    const held = new Set(['whatsapp_yes_reply_code']);
    // 0268 (a call the candidate asks for) re-declares these ten, each the newest body with only its marked 0268 places
    // changed; whatsapp-asked-call.test.ts pins that.
    const asked = new Set(['phone_due_row_dialable', 'phone_route_admit', 'phone_whatsapp_gate', 'whatsapp_apply_statuses', 'whatsapp_claim',
      'whatsapp_plan', 'whatsapp_queue_reply', 'whatsapp_reconcile', 'whatsapp_record_inbound', 'whatsapp_settle']);
    const all = files();
    for (const later of all.slice(all.indexOf(FILE_0217) + 1)) {
      const text = read(later);
      for (const name of own) {
        if (later === '0222_whatsapp_lexy.sql' && lexy.has(name)) continue;
        if (later === '0230_whatsapp_tap_to_call.sql' && tap.has(name)) continue;
        if (later === '0231_whatsapp_staff_reply.sql' && staff.has(name)) continue;
        if (later === '0235_whatsapp_sim_fixes.sql' && sim.has(name)) continue;
        if (later === '0246_whatsapp_book_call.sql' && book.has(name)) continue;
        if (later === '0256_phone_inbound_screening.sql' && inbound.has(name)) continue;
        if (later === '0257_phone_inbound_requests.sql' && name === 'whatsapp_plan') continue;
        if (later === '0260_whatsapp_natural_chat.sql' && natural.has(name)) continue;
        if (later === '0261_whatsapp_natural_times.sql' && times.has(name)) continue;
        if (later === '0267_whatsapp_call_offer_held.sql' && held.has(name)) continue;
        if (later === '0268_whatsapp_ask_for_call.sql' && asked.has(name)) continue;
        expect(text, `${later} ${name}`).not.toContain(`function screening_v2.${name}(`);
      }
    }
  });
});

describe('rule 7: re-declared bodies are the newest byte for byte plus marked hunks', () => {
  const cases: [string, string, string, string[]][] = [
    ['phone_route_admit', FILE_0216, '0216', ['whatsapp declare', 'whatsapp gate']],
    ['phone_due_row_dialable', FILE_0216, '0216', ['whatsapp']],
    ['phone_due_sibling_blocked', FILE_0216, '0216', ['whatsapp']],
    ['partner_phone_facts', FILE_0217, '0217', ['whatsapp declare', 'whatsapp', 'whatsapp']],
  ];
  for (const [name, file, mig, tags] of cases) {
    it(`${name} (${mig})`, () => {
      const live = bodyIn(read(file), name);
      const prior = newestBefore(name, file);
      const s = stripHunks(live, mig);
      expect(s.tags).toEqual(tags);
      expect(s.residue).toBe(prior.body);
    });
  }

  it('the newest prior bodies are the expected files', () => {
    expect(newestBefore('phone_route_admit', FILE_0216).file).toBe('0208_phone_routing_lanes.sql');
    expect(newestBefore('phone_due_row_dialable', FILE_0216).file).toBe('0208_phone_routing_lanes.sql');
    expect(newestBefore('phone_due_sibling_blocked', FILE_0216).file).toBe('0186_m045_phone_due_read.sql');
    expect(newestBefore('partner_phone_facts', FILE_0217).file).toBe('0213_hiku_ashby_christy.sql');
  });

  it('the sibling hunk replaces exactly the one last line of 0186', () => {
    const s = stripHunks(bodyIn(M0216, 'phone_due_sibling_blocked'), '0216');
    expect(s.wasLines).toEqual(['and not screening_v2.phone_due_row_dialable(a.id, p_now))']);
  });

  it('0217 re-declares only partner_phone_facts; 0216 re-declares only the three phone functions', () => {
    const declared = (sql: string) => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);
    expect(declared(M0217)).toEqual(['partner_phone_facts']);
    const before = files().filter((f) => f < FILE_0216);
    const redeclared = declared(M0216).filter((n) =>
      before.some((f) => read(f).includes(`function screening_v2.${n}(`)));
    expect(redeclared.sort()).toEqual(['phone_due_row_dialable', 'phone_due_sibling_blocked', 'phone_route_admit']);
  });
});

describe('rule 8: posture of every new function', () => {
  const declared = [...M0216.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);
  it('security definer with a pinned search_path (the grant loop covers whatsapp_* and the gate)', () => {
    for (const name of declared) {
      const head = bodyIn(M0216, name).split('$$')[0]!;
      if (name === 'phone_due_sibling_blocked' || name === 'phone_route_admit' || name === 'phone_due_row_dialable') continue;
      expect(head, name).toContain('security definer');
      expect(head, name).toMatch(/set search_path = pg_catalog, screening_v2\b/);
      expect(
        name.startsWith('whatsapp_') || name === 'phone_whatsapp_gate' || name === 'set_whatsapp_switch',
        `${name} is covered by the service_role-only grant loop`,
      ).toBe(true);
    }
    expect(M0216).toContain("revoke all on function %s from public, anon, authenticated");
    expect(M0216).toContain("grant execute on function %s to service_role");
  });

  it('the gate bypass is set by exactly two helpers, each putting the old value back', () => {
    const setters = declared.filter((n) => bodyIn(M0216, n).includes("set_config('hiku.whatsapp_gate'"));
    expect(setters.sort()).toEqual(['whatsapp_dialable_ungated', 'whatsapp_row_ready']);
    for (const n of setters) {
      const calls = bodyIn(M0216, n).match(/set_config\('hiku\.whatsapp_gate', [^)]*\)/g);
      expect(calls, n).toEqual([
        "set_config('hiku.whatsapp_gate', 'bypass', true)", "set_config('hiku.whatsapp_gate', v_prior, true)"]);
    }
    expect(M0216.match(/set_config\('hiku\.whatsapp_gate'/g)).toHaveLength(4);
    // A custom setting in a SET clause needs a superuser, and production's migration role is not one.
    for (const sql of [M0216, M0217]) expect(sql).not.toMatch(/^\s*set\s+(local\s+)?[a-z_]+\.[a-z_]+\s*(=|to\b)/im);
  });

  it('the constants live in SQL (W17)', () => {
    expect(bodyIn(M0216, 'whatsapp_wait_minutes')).toContain('select 10');
    expect(bodyIn(M0216, 'whatsapp_question_hours')).toContain('select 48');
    expect(bodyIn(M0216, 'whatsapp_retention_days')).toContain('select 90');
  });

  it('every table has RLS on and is revoked from public, anon and authenticated', () => {
    const tables = [...M0216.matchAll(/create table if not exists screening_v2\.(whatsapp_\w+)/g)].map((m) => m[1]!);
    expect(tables.sort()).toEqual([
      'whatsapp_chat_messages', 'whatsapp_chat_usage', 'whatsapp_control', 'whatsapp_control_events',
      'whatsapp_inbound_receipts', 'whatsapp_messages', 'whatsapp_threads',
    ]);
    const loop = M0216.slice(M0216.indexOf("foreach t in array array['whatsapp_control'"));
    for (const t of tables) expect(loop.slice(0, 400)).toContain(`'${t}'`);
    expect(loop).toContain('enable row level security');
  });

  it('no foreign key onto a phone or Ashby table; the whatsapp ones cascade', () => {
    const refs = [...M0216.matchAll(/references screening_v2\.(\w+)\(id\) on delete (\w+)/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(new Set(refs)).toEqual(new Set(['whatsapp_threads:cascade']));
  });
});

describe('rule 6: no number, name, text or Meta id where it must not be', () => {
  it('only whatsapp_chat_messages has a text body; the rest keep digests and codes', () => {
    const tableSql = (t: string) => {
      const at = M0216.indexOf(`create table if not exists screening_v2.${t} (`);
      return M0216.slice(at, M0216.indexOf('\n);', at));
    };
    for (const t of ['whatsapp_threads', 'whatsapp_messages', 'whatsapp_inbound_receipts', 'whatsapp_control',
                     'whatsapp_control_events', 'whatsapp_chat_usage']) {
      const cols = tableSql(t);
      expect(cols, t).not.toMatch(/\b(phone|e164|name|body|text|wa_id|wamid)\b\s+text/);
    }
    expect(tableSql('whatsapp_chat_messages')).toContain('body       text null');
  });

  it('the close writes a ledger row of codes only', () => {
    const close = bodyIn(M0216, 'whatsapp_close_cycle');
    expect(close).toContain("'engagement.whatsapp_closed'");
    expect(close).toContain("jsonb_build_object('prior_state', v_eng.state, 'reason', p_reason, 'site', 'whatsapp')");
    expect('engagement.whatsapp_closed').toMatch(/^[a-z][a-z0-9_.]{1,63}$/);
  });

  it('the new close reasons fit state_reason and never reuse candidate_not_interested (W8)', () => {
    for (const r of ['whatsapp_not_interested', 'whatsapp_no_reply', 'whatsapp_undeliverable', 'whatsapp_opt_out']) {
      expect(r).toMatch(/^[a-z0-9_.:-]{1,64}$/);
      expect(M0216).toContain(`'${r}'`);
    }
    expect(bodyIn(M0216, 'whatsapp_close_cycle')).not.toContain('candidate_not_interested');
  });

  it('the inbound receipt keeps a digest and a class, never the words', () => {
    const rec = bodyIn(M0216, 'whatsapp_record_inbound');
    expect(rec).toMatch(/insert into screening_v2\.whatsapp_inbound_receipts \(provider_sha256, kind, class, received_at\)/);
  });
});

describe('0214 comment on call_now_at is updated in 0216, not by editing 0214', () => {
  it('0216 restates the column comment', () => {
    expect(M0216).toContain('comment on column screening_v2.phone_engagements.call_now_at is');
    expect(M0216).toContain('the WhatsApp gate');
  });
});

describe('the production drift check knows the new bodies', () => {
  const DRIFT = readFileSync(fileURLToPath(new URL('../../../../scripts/verify-prod-function-drift.sh', import.meta.url)), 'utf8');
  const pins: [string, string, string, string][] = [
    ['phone_route_admit', '(uuid,text,timestamptz)', 'phone_whatsapp_gate', FILE_0216],
    ['phone_due_row_dialable', '(uuid,timestamptz)', 'phone_whatsapp_gate', FILE_0216],
    ['phone_due_sibling_blocked', '(uuid,timestamptz,integer,boolean)', 'whatsapp_dialable_ungated', FILE_0216],
    ['phone_whatsapp_gate', '(uuid,text,timestamptz)', 'wa_not_asked', FILE_0216],
    ['partner_phone_facts', '(uuid,timestamptz)', 'whatsapp_phone_facts', FILE_0217],
  ];

  it.each(pins)('%s is pinned on a token only its newest body has', (name, sig, token, file) => {
    expect(DRIFT).toContain(`"screening_v2.${name}${sig}|${token}"`);
    expect(bodyIn(read(file), name)).toContain(token);
    if (name !== 'phone_whatsapp_gate') expect(newestBefore(name, file).body).not.toContain(token);
  });
});
