/**
 * 0253 the call-back line (M064 WP-B, the database half): the migration text.
 *
 * phone_callback_press is a copy of 0230's whatsapp_tap_press with hunks marked
 * `-- ▼ 0253 callback <tag>` / `-- ▲ 0253 callback <tag>`; every line a hunk changes keeps its 0230 text
 * in a `-- was: ` line, so putting the was-lines back must give the 0230 body byte for byte. The
 * behaviour on rows is proven by app/supabase/tests/m064_callback_assert.sql.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { withoutBlocks } from './support/m065-migration.js';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0253_phone_callback_line.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const SQL = read(FILE);
const TAP = read('0230_whatsapp_tap_to_call.sql');

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

/** Put every hunk's was-lines back in its place (a hunk with none is a pure insert). */
function restore(body: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const re = /^[ \t]*-- ▼ 0253 callback ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0253 callback ([^\n]+)\n/gm;
  const text = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    return inner
      .split('\n')
      .filter((l) => /^[ \t]*-- was: /.test(l))
      .map((l) => `${l.replace(/^[ \t]*-- was: /, '')}\n`)
      .join('');
  });
  if (/▼ 0253|▲ 0253/.test(text)) throw new Error('unbalanced 0253 hunk marker');
  return { text, tags };
}

const fromReturns = (body: string): string => body.slice(body.indexOf('\nreturns '));
const code = (sql: string): string => sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
const declared = (sql: string): string[] =>
  [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

const FUNCTIONS = [
  'phone_inbound_retention',
  'phone_callback_honoured',
  'phone_callback_press',
  'phone_callback_answer',
  'phone_callback_digits',
  'list_phone_callback_due',
  'phone_callback_hangup',
  'phone_callback_report',
];

const SIGNATURES: Record<string, string> = {
  phone_inbound_retention: 'phone_inbound_retention(timestamptz)',
  phone_callback_honoured: 'phone_callback_honoured(uuid, timestamptz)',
  phone_callback_press: 'phone_callback_press(uuid, timestamptz)',
  phone_callback_answer: 'phone_callback_answer(text, text, text, timestamptz)',
  phone_callback_digits: 'phone_callback_digits(text, text, text, timestamptz)',
  list_phone_callback_due: 'list_phone_callback_due(timestamptz, integer, integer, boolean)',
  phone_callback_hangup: 'phone_callback_hangup(text, integer, timestamptz)',
  phone_callback_report: 'phone_callback_report(date, date)',
};
const INTERNAL = ['phone_inbound_retention', 'phone_callback_press'];

const PRESS_TAGS = [
  'row-declare', 'shape-declare', 'input', 'row', 'link-peek', 'again', 'link-lock', 'link-eng', 'fx6',
  'shape', 'soon', 'ledger', 'raise-once', 'raise-moved', 'shorten', 'stamp', 'raise-dialable', 'handler', 'write',
];

describe('0253 placement and shape', () => {
  it('owns its number, comes after 0250 and 0246, and needs neither 0251 nor 0252', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0253_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0250_phone_caller_lines.sql'));
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0246_whatsapp_book_call.sql'));
    // the only objects of the stage it reads are 0250's (the inbound table, the ttl, the lines)
    expect(SQL).not.toMatch(/phone_dial_rules|phone_retry_slot|stamp_phone_attempt_dial|phone_max_rejections/);
  });

  it('first statement is the lock_timeout; last is the schema reload', () => {
    const statements = code(SQL).split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    expect(statements[0]).toBe("set local lock_timeout = '10s';");
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('declares exactly the eight functions, each once, and re-declares nothing earlier', () => {
    expect(declared(SQL).sort()).toEqual([...FUNCTIONS].sort());
    for (const n of FUNCTIONS) bodyIn(SQL, n);
    const before = files().filter((f) => f < FILE).map(read);
    for (const n of FUNCTIONS) {
      for (const t of before) expect(t.includes(`function screening_v2.${n}(`), n).toBe(false);
    }
  });

  it('every function: security definer, search_path the only SET clause', () => {
    for (const n of FUNCTIONS) {
      const body = bodyIn(SQL, n);
      const header = body.slice(0, body.indexOf('as $$'));
      expect(header, n).toContain('security definer\nset search_path = pg_catalog, screening_v2\n');
      expect(header.match(/^set /gm), n).toHaveLength(1);
      expect(header, n).not.toMatch(/security invoker|owner to/i);
    }
    expect(SQL).not.toMatch(/alter function|owner to|set role|create extension/i);
  });

  it('no clock and no catch-all handler anywhere in the file, comments included', () => {
    expect(SQL).not.toMatch(/\bnow\s*\(/i);
    expect(SQL).not.toMatch(/current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|localtimestamp/i);
    expect(SQL).not.toMatch(/when\s+others/i);
  });

  it('no phone number: no +91 literal and no run of ten digits', () => {
    expect(code(SQL)).not.toMatch(/'\+91\d/);
    expect(SQL).not.toMatch(/\d{10}/);
  });

  it('privileges: revoked from the browser roles; six to service_role; the two helpers to nobody', () => {
    for (const n of FUNCTIONS) {
      const sig = SIGNATURES[n]!;
      const internal = INTERNAL.includes(n);
      expect(SQL, n).toContain(
        `revoke all on function screening_v2.${sig} from public, anon, authenticated${internal ? ', service_role' : ''};`,
      );
      expect(SQL.includes(`grant execute on function screening_v2.${sig} to service_role;`), n).toBe(!internal);
    }
    expect(SQL.match(/^grant /gm)).toHaveLength(6);
    expect(SQL).not.toMatch(/to (anon|authenticated|public)\b/);
  });
});

describe('phone_callback_press: 0230 whatsapp_tap_press with marked hunks', () => {
  const press = bodyIn(SQL, 'phone_callback_press');
  const tap = bodyIn(TAP, 'whatsapp_tap_press');

  it('putting the was-lines back gives the 0230 body byte for byte (from returns on)', () => {
    const r = restore(press);
    expect(r.tags).toEqual(PRESS_TAGS);
    expect(fromReturns(r.text)).toBe(fromReturns(tap));
  });

  it('0230 itself is still the newest whatsapp_tap_press, apart from the marked blocks of 0257', () => {
    for (const [fn, base] of [['whatsapp_tap_press', '0230_whatsapp_tap_to_call.sql'], ['phone_callback_press', FILE]] as const) {
      const relift = withoutBlocks('0257_phone_inbound_requests.sql', base, fn);
      expect(relift.stripped, fn).toBe(relift.source);
    }
    // 0268 (a call the candidate asks for) changes one marked place of it: the one automatic call a day.
    const after = files().filter((f) => f > '0230_whatsapp_tap_to_call.sql' && f !== '0257_phone_inbound_requests.sql'
      && f !== '0268_whatsapp_ask_for_call.sql'
      // the 0257 body of the press and the 0268 body of the tap, plus marked blocks (m069-drop-rule-migration.test.ts)
      && f !== '0269_phone_no_quick_redial.sql');
    for (const f of after) expect(read(f).includes('function screening_v2.whatsapp_tap_press('), f).toBe(false);
  });

  it('its own sqlstate and ledger key; none of the tap ones in code', () => {
    const c = code(press);
    expect(c.match(/errcode = 'PCB01'/g)).toHaveLength(3);
    expect(c).toContain("when sqlstate 'PCB01' then");
    expect(c).not.toContain('PWT01');
    expect(c).toContain("'callback:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none')");
    expect(c).not.toContain('wa_tap:');
    expect(c).toContain("jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'callback_line', 'site', 'callback_line')");
    expect(c).not.toMatch(/whatsapp_threads|whatsapp_tap_honoured/);
  });

  it('v_park and v_grace are 0230 word for word', () => {
    const end = "'ready', 'failed'));";
    const slice = (b: string): string => b.slice(b.indexOf('        v_park := '), b.indexOf(end) + end.length);
    expect(slice(press).length).toBeGreaterThan(500);
    expect(slice(press)).toBe(slice(tap));
  });

  it('v_shape: tomorrow-opening hold after today\'s pre-disclosure or rejected attempt, never under an infra backoff', () => {
    const hunk = press.slice(press.indexOf('-- ▼ 0253 callback shape\n'), press.indexOf('-- ▲ 0253 callback shape\n'));
    expect(hunk).toContain("v_shape := v_eng.state = 'eligible'");
    expect(hunk).toContain("(screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata')");
    expect(hunk).toContain('and a.ist_date = screening_v2.phone_ist_date(p_now)');
    expect(hunk).toContain("and (a.outcome_class = 'abandoned_pre_disclosure' or a.rejection is not null))");
    expect(hunk).toContain("coalesce(a.ended_at, a.admitted_at) > p_now - interval '1 hour');");
  });
});

describe('the API-facing functions', () => {
  it('digits answers status, say and outcome (S1); no handler around the opt-out loop', () => {
    const d = bodyIn(SQL, 'phone_callback_digits');
    expect(d).toContain("return jsonb_build_object('status', 'ok', 'say', v_say, 'outcome', v_out);");
    expect(d).toContain("return jsonb_build_object('status', 'stale');");
    expect(d).toContain("v_in.created_at <= p_now - interval '180 seconds'");
    expect(d).toContain("where c.phone_e164 = p_from order by c.id limit 50 loop");
    expect(d).toContain("screening_v2.suppress_candidate_phone(v_cid, 'candidate_opt_out', 'candidate', null, p_now)");
    expect(code(d)).not.toMatch(/\bexception\b/);
  });

  it('hangup: a missing bill duration stays null (N7)', () => {
    const h = bodyIn(SQL, 'phone_callback_hangup');
    expect(h).toContain(
      'bill_seconds = coalesce(bill_seconds,\n'
        + '                                 case when p_bill_seconds is null then null\n'
        + '                                      else greatest(0, least(p_bill_seconds, 86400)) end),',
    );
    expect(h).not.toMatch(/coalesce\(bill_seconds, greatest/);
  });

  it('answer stores a digest only when matched, and caller_valid as a flag', () => {
    const a = bodyIn(SQL, 'phone_callback_answer');
    expect(a).toContain("v_valid := p_from is not null and p_from ~ '^\\+91[6-9][0-9]{9}$';");
    expect(a).toContain("and a.created_at > p_now - interval '7 days'");
    expect(a.indexOf('v_sha := screening_v2.sha256_hex(p_from);')).toBeGreaterThan(a.indexOf('if v_eng is not null then'));
    expect(a).toContain('on conflict (plivo_call_uuid) do nothing');
  });

  it('the urgent read keeps list_phone_wa_tap_due\'s columns and its limit of five', () => {
    const l = bodyIn(SQL, 'list_phone_callback_due');
    const t = bodyIn(TAP, 'list_phone_wa_tap_due');
    const cols = (b: string): string => b.slice(b.indexOf('returns table ('), b.indexOf(')\nlanguage sql'));
    expect(cols(l)).toBe(cols(t));
    expect(l).toContain('limit greatest(1, least(coalesce(p_limit, 5), 5));');
    expect(l).toContain('and screening_v2.phone_due_row_dialable(e.id, p_now)');
    expect(l).toContain('and not screening_v2.phone_due_sibling_blocked(e.id, p_now, p_reconnect_backoff_seconds,');
  });

  it('the report names every outcome code of chk_phone_inbound_outcome', () => {
    const m0250 = read('0250_phone_caller_lines.sql');
    const chk = m0250.slice(m0250.indexOf('constraint chk_phone_inbound_outcome'), m0250.indexOf('constraint chk_phone_inbound_stamp'));
    const codes = [...chk.matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1]!);
    expect(codes).toHaveLength(15);
    const report = bodyIn(SQL, 'phone_callback_report');
    for (const c of codes) expect(report, c).toContain(`'${c}', count(*) filter (where i.outcome = '${c}')`);
  });
});
