/**
 * Migration 0186 (M045 S5a): the frame, and the drift guards between its SQL
 * and the TypeScript and SQL it copies.
 *
 * 0186 is set aside by exact name in the 0114 / 0125 / 0130 newest-file pins
 * (it is not in PHONE_MIGRATIONS). That is safe only while it redeclares no
 * function, CHECK or table any newest-first extractor reads, which the frame
 * block below pins: it declares exactly six NEW functions and one new index,
 * and nothing else.
 *
 * The dialable read copies admission's row refusals, so it is coupled to the
 * newest definition of the admission function (0130). The coupling block
 * fails, with a message that says what to do, the moment a later migration
 * redeclares it, and pins every copied predicate against 0130's text.
 *
 * The behaviour (the gate against phone_backlog, the dialable read against
 * the admission function refusal by refusal, the plans, the grants) is proven
 * on real Postgres by app/supabase/tests/m045_phone_due_assert.sql.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { functionBody, withoutInboundBlocks } from './support/phone-migration.js';
import {
  PHONE_DUE_STATES,
  PHONE_SESSION_MODE,
  RESUMABLE_SESSION_STATUSES,
} from '../lib/phone-runtime/read.js';
import { PHONE_LIVE_APPOINTMENT_STATUSES } from '../lib/phone-screening/vocabulary.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const FILE = '0186_m045_phone_due_read.sql';
const DUE_READ_TS = path.resolve(here, '../lib/phone-runtime/due-read.ts');

const lf = (s: string): string => s.replace(/\r\n/g, '\n');
const read = (f: string): string => lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
/** SQL with `--` comments removed (no string literal in this file contains `--`). */
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => code(sql).replace(/\s+/g, ' ').trim().toLowerCase();

const SQL = read(FILE);
const CODE = flat(SQL);
const allFiles = (): string[] =>
  readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const NEW_FUNCTIONS = [
  'phone_due_gate',
  'phone_due_row_dialable',
  'phone_due_sibling_blocked',
  'list_phone_due',
  'phone_due_any',
  'phone_due_stuck_sessions',
] as const;

/** The body of one 0186 function, between its `as $$` and `$$;`. */
function body(name: string): string {
  const start = CODE.indexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`0186 does not declare ${name}`);
  const open = CODE.indexOf('$$', start);
  const close = CODE.indexOf('$$', open + 2);
  if (open < 0 || close < 0) throw new Error(`0186 ${name}: body not found`);
  return CODE.slice(open + 2, close);
}

/** The declared parameter names of one 0186 function, in order. */
function params(name: string): string[] {
  const start = CODE.indexOf(`create or replace function screening_v2.${name}(`);
  const open = CODE.indexOf('(', start);
  const close = CODE.indexOf(') returns', open);
  const inner = CODE.slice(open + 1, close).trim();
  return inner === '' ? [] : inner.split(',').map((p) => p.trim().split(' ')[0]!);
}

/** The single-quoted members of the first `<column> in (...)` after an anchor in a text. */
function inList(text: string, anchor: string): string[] {
  const at = text.indexOf(anchor);
  if (at < 0) throw new Error(`anchor not found: ${anchor}`);
  const open = text.indexOf('(', at);
  const close = text.indexOf(')', open);
  return [...text.slice(open + 1, close).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('0186: frame', () => {
  it('is the only migration with its number', () => {
    expect(allFiles().filter((f) => f.startsWith('0186_'))).toEqual([FILE]);
  });

  it('opens with a LOCAL lock_timeout and ends with the PostgREST reload, once', () => {
    expect(CODE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
    expect(CODE.split("notify pgrst, 'reload schema';").length - 1).toBe(1);
  });

  it('declares exactly six functions, none of which any earlier migration declares', () => {
    const declared = [...CODE.matchAll(/create (?:or replace )?function screening_v2\.([a-z0-9_]+)\s*\(/g)]
      .map((m) => m[1]);
    expect(declared).toEqual([...NEW_FUNCTIONS]);
    for (const f of allFiles().filter((x) => x < FILE)) {
      const text = lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
      for (const name of NEW_FUNCTIONS) {
        expect(text, `${f} already mentions ${name}`).not.toMatch(new RegExp(`function screening_v2\\.${name}\\b`));
      }
    }
  });

  it('adds exactly one index, idempotently, on the small suppression table, and changes nothing else', () => {
    expect([...CODE.matchAll(/create (unique )?index[^;]*;/g)].map((m) => m[0])).toEqual([
      'create index if not exists idx_phone_suppressions_candidate on screening_v2.phone_suppressions (candidate_id);',
    ]);
    expect(CODE).not.toMatch(/\b(alter|drop|truncate|insert|delete)\b/);
    expect(CODE).not.toMatch(/\bupdate\b/);
    expect(CODE).not.toMatch(/create (table|trigger|view|policy|materialized)|\bdo \$/);
    // The raw text too (comments included): no line a newest-first extractor could take for a
    // redeclaration of an existing phone function.
    for (const existing of ['admit_phone_attempt', 'phone_backlog', 'arm_phone_test_gate', 'apply_phone_event']) {
      expect(lf(SQL)).not.toMatch(new RegExp(`function screening_v2\\.${existing}\\b`));
    }
  });

  it('every function is STABLE, SECURITY DEFINER, search_path pinned, service_role only', () => {
    for (const name of NEW_FUNCTIONS) {
      const start = CODE.indexOf(`create or replace function screening_v2.${name}(`);
      const header = CODE.slice(start, CODE.indexOf('$$', start));
      expect(header, name).toContain(' stable ');
      expect(header, name).toContain(' security definer ');
      expect(header, name).toContain('set search_path = pg_catalog, screening_v2');
      expect(CODE, name).toMatch(new RegExp(
        `revoke all on function screening_v2\\.${name}\\([^)]*\\) from public, anon, authenticated;`,
      ));
      expect(CODE, name).toMatch(new RegExp(
        `grant execute on function screening_v2\\.${name}\\([^)]*\\) to service_role;`,
      ));
      expect(CODE, name).not.toMatch(new RegExp(`grant [a-z ,]+ on function screening_v2\\.${name}\\([^)]*\\) to (anon|authenticated|public)`));
    }
  });

  it('the sibling block is one clearly marked predicate, and list_phone_due applies it to both batches', () => {
    expect(SQL).toContain('SIBLING BLOCK, kept to match the legacy pass; removing it is the owner\'s decision.');
    const list = body('list_phone_due');
    expect(list.split('screening_v2.phone_due_sibling_blocked(').length - 1).toBe(2);
    expect(list.split('screening_v2.phone_due_row_dialable(').length - 1).toBe(2);
  });

  it('the per-row checks run after the due rows are ordered and fenced, so the limit stops them', () => {
    const list = body('list_phone_due');
    expect(list).toContain('due as not materialized (');
    expect(list).toMatch(/order by e\.updated_at asc, e\.id asc offset 0 \)/);
  });
});

describe('0186: the API calls the functions by their declared parameter names', () => {
  const ts = lf(readFileSync(DUE_READ_TS, 'utf8'));
  const sent = (rpc: string): string[] => {
    const at = ts.indexOf(`client.rpc('${rpc}'`);
    expect(at, rpc).toBeGreaterThan(-1);
    const close = ts.indexOf(');', at);
    return [...ts.slice(at, close).matchAll(/\n\s+(p_[a-z_]+):/g)].map((m) => m[1]!);
  };

  it('phone_due_gate: p_now', () => {
    expect(params('phone_due_gate')).toEqual(['p_now']);
    expect(sent('phone_due_gate')).toEqual(['p_now']);
  });

  it('list_phone_due: all five, in order', () => {
    expect(params('list_phone_due')).toEqual([
      'p_now', 'p_limit', 'p_reconnect_backoff_seconds', 'p_only_engagement_id', 'p_exclude_phone_parsing',
    ]);
    expect(sent('list_phone_due')).toEqual(params('list_phone_due'));
  });

  it('phone_due_stuck_sessions: none', () => {
    expect(params('phone_due_stuck_sessions')).toEqual([]);
    expect(sent('phone_due_stuck_sessions')).toEqual([]);
  });

  it('phone_due_any: the dialable read with the same predicate (and nothing calls it yet)', () => {
    expect(params('phone_due_any')).toEqual(['p_now', 'p_reconnect_backoff_seconds', 'p_exclude_phone_parsing']);
    expect(body('phone_due_any')).toContain('screening_v2.list_phone_due(');
    expect(ts).not.toContain('phone_due_any');
  });
});

describe('0186: the lists it copies cannot drift from their sources', () => {
  const list = body('list_phone_due');
  const row = body('phone_due_row_dialable');
  const stuck = body('phone_due_stuck_sessions');

  it('the due states are the reader\'s, in the read, the sibling block and the stuck count', () => {
    expect(inList(list, 'e.state in')).toEqual([...PHONE_DUE_STATES]);
    expect(inList(body('phone_due_sibling_blocked'), 'a.state in')).toEqual([...PHONE_DUE_STATES]);
    expect(inList(stuck, 'e.state in')).toEqual([...PHONE_DUE_STATES]);
  });

  it('a bound session must be in RESUMABLE_SESSION_STATUSES and mode live, as the session port requires', () => {
    expect(inList(row, 's.status in')).toEqual([...RESUMABLE_SESSION_STATUSES]);
    expect(row).toContain(`s.mode = '${PHONE_SESSION_MODE}'`);
    expect(inList(stuck, 's.status in')).toEqual([...RESUMABLE_SESSION_STATUSES]);
    expect(stuck).toContain(`s.mode = '${PHONE_SESSION_MODE}'`);
  });

  it('the live appointment statuses are PHONE_LIVE_APPOINTMENT_STATUSES', () => {
    expect(inList(row, 'a.status in')).toEqual([...PHONE_LIVE_APPOINTMENT_STATUSES]);
    expect(inList(body('phone_due_sibling_blocked'), 'ap.status in')).toEqual([...PHONE_LIVE_APPOINTMENT_STATUSES]);
  });
});

describe('0186: coupled to the admission function (0130)', () => {
  it('no migration after 0130 redeclares the admission function', () => {
    const declares = (f: string): boolean =>
      /create\s+or\s+replace\s+function\s+screening_v2\.admit_phone_attempt\s*\(/i.test(read(f));
    // CONTROL: the pattern finds the declaration this read was derived from.
    expect(declares('0130_ashby_phone_parsing_intake.sql')).toBe(true);
    const after = allFiles().filter((f) => Number(f.slice(0, 4)) > 130 && f !== FILE);
    expect(after.length).toBeGreaterThan(0);
    const redeclaring = after.filter(declares);
    // 0199 (three dials per cycle) re-declares it as the 0130 body plus two
    // marked `0199` hunks: a refusal the due read does NOT mirror on purpose.
    // A row at the dial limit is listed once more, and its admission closes it
    // (engagement_terminal, a benign row refusal of the due pass), after which
    // it is terminal and never listed again. Any other re-declaration means:
    // re-derive list_phone_due.
    // 0208 (cold / warm routing) re-declares it as the 0199 body plus two marked `0208` hunks (the
    // routing gate); the due read mirrors that gate in its own marked hunk of phone_due_row_dialable
    // (lane refusals leave the read, stage_conflict stays so admission closes it), and
    // phone-routing-migration.test.ts strips both back to 0199 / 0186 byte for byte.
    // 0256 (a candidate calls in) re-declares it as the 0208 body plus one marked block: a cycle opened by an
    // inbound call is refused, and phone_due_row_dialable leaves it out in its own marked block.
    // 0268 (a call the candidate asks for) re-declares it as the 0256 body with one condition more on guard B: a call they
    // asked for in the chat goes out while the second call of the day is left. phone_due_row_dialable has the same condition
    // in the same file; whatsapp-asked-call.test.ts pins both.
    expect(redeclaring, 'admit_phone_attempt changed: re-derive list_phone_due')
      .toEqual(['0199_phone_dial_limit.sql', '0208_phone_routing_lanes.sql', '0256_phone_inbound_screening.sql', '0268_whatsapp_ask_for_call.sql']);
    const asked = 'screening_v2.whatsapp_asked_call(X, p_now) and screening_v2.whatsapp_day_left(X, p_now)';
    expect(functionBody('admit_phone_attempt')).toContain(asked.replaceAll('X', 'p_engagement_id'));
    expect(functionBody('phone_due_row_dialable')).toContain(asked.replaceAll('X', 'e.id'));
    const body = (sql: string): string => {
      const start = sql.indexOf('create or replace function screening_v2.admit_phone_attempt(');
      return sql.slice(start, sql.indexOf('\n$$;\n', start));
    };
    const stripped = body(read('0199_phone_dial_limit.sql'))
      .replace(/^[ \t]*-- ▼ 0199 ([^\n]+)\n[\s\S]*?^[ \t]*-- ▲ 0199 \1\n/gm, '');
    expect(stripped, '0199 changed admit beyond its marked hunks: re-derive list_phone_due')
      .toBe(body(read('0130_ashby_phone_parsing_intake.sql')));
    const stripped0208 = body(read('0208_phone_routing_lanes.sql'))
      .replace(/^[ \t]*-- ▼ 0208 ([^\n]+)\n[\s\S]*?^[ \t]*-- ▲ 0208 \1\n/gm, '');
    expect(stripped0208, '0208 changed admit beyond its marked hunks: re-derive list_phone_due')
      .toBe(body(read('0199_phone_dial_limit.sql')));
    const m0256 = read('0256_phone_inbound_screening.sql');
    expect(withoutInboundBlocks(body(m0256)), '0256 changed admit beyond its marked block: re-derive list_phone_due')
      .toBe(body(read('0208_phone_routing_lanes.sql')));
    expect(body(m0256)).toContain('if v_eng.inbound_only then');
    expect(functionBody('phone_due_row_dialable')).toContain('and not e.inbound_only');
  });

  const admit = functionBody('admit_phone_attempt').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').toLowerCase();
  const row = body('phone_due_row_dialable');

  it('the same dialable-number pattern', () => {
    const pattern = (text: string): string => {
      const m = /~ '(\^\\\+91\[6-9\]\[0-9\]\{9\}\$)'/.exec(text);
      if (m === null) throw new Error('pattern not found');
      return m[1]!;
    };
    expect(pattern(row)).toBe(pattern(admit));
  });

  it('the application, mapping and intake gates', () => {
    expect(admit).toContain('if v_link.terminal_state is not null then');
    expect(row).toContain('l.terminal_state is null');
    expect(admit).toContain("if v_link.lifecycle in ('completed','cancelled') then");
    expect(row).toContain("l.lifecycle not in ('completed', 'cancelled')");
    expect(admit).toContain("if not found or v_map.status <> 'enabled' then");
    expect(row).toContain("m.id = l.job_mapping_id and m.status = 'enabled'");
    expect(admit).toContain("if v_link.intake_type is distinct from 'phone_parsing' then");
    expect(row).toContain("l.intake_type is distinct from 'phone_parsing'");
    expect(admit).toContain("if v_ing_state is distinct from 'ready' then");
    expect(row).toContain("is distinct from 'ready'");
  });

  it('consent: the latest record, granted and unexpired, and the active template\'s set', () => {
    expect(admit).toContain('order by created_at desc, id desc');
    expect(admit).toContain("if v_consent.status <> 'granted' then");
    expect(admit).toContain('if v_consent.expires_at is not null and v_consent.expires_at <= p_now then');
    expect(admit).toContain('where is_active order by updated_at desc, id desc');
    expect(admit).toContain('if not (v_required <@ v_consent.consents) then');
    expect(row).toContain('order by cr.created_at desc, cr.id desc');
    expect(row).toContain("cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)");
    expect(row).toContain('order by t.updated_at desc, t.id desc');
    expect(row).toContain('limit 1) <@ cr.consents');
  });

  it('suppression on the line or on the person', () => {
    expect(admit).toContain('where phone_sha256 = v_digest or candidate_id = v_eng.candidate_id');
    expect(row).toContain('s1.phone_sha256 = screening_v2.sha256_hex(c.phone_e164)');
    expect(row).toContain('s2.candidate_id = e.candidate_id');
  });

  it('not_yet_eligible: every kind, against p_now', () => {
    expect(admit).toContain('if v_eng.next_eligible_at is not null and v_eng.next_eligible_at > p_now then');
    expect(row).toContain('(e.next_eligible_at is null or e.next_eligible_at <= p_now)');
  });

  it('the no-answer budget: initial, no_answer_retry and scheduled only (a reconnect is exempt)', () => {
    expect(admit).toContain(
      "if p_kind in ('initial','no_answer_retry','scheduled') and v_eng.no_answer_attempts >= v_eng.no_answer_limit then",
    );
    expect(row).toContain("(e.state = 'reconnecting' or e.no_answer_attempts < e.no_answer_limit)");
  });

  it('the engagement\'s own day: at most two dials, the same kinds and the infra-deferred narrowing', () => {
    expect(admit).toContain('if v_day_seq > 2 then');
    expect(admit).toContain("and a.kind = any (array['initial','no_answer_retry','scheduled'])");
    expect(row).toContain("and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])");
    expect(row).toContain('< 2)');
    expect(admit).toContain("or a.abandon_reason is distinct from 'infra_deferred'");
    expect(row).toContain("or a.abandon_reason is distinct from 'infra_deferred'");
  });

  it('Guard A (call in flight): line-scoped, every kind, live states with an unexpired lease, other engagements only', () => {
    // The line set: every candidate row on this number, plus this row itself.
    expect(admit).toContain('where c.phone_e164 = v_phone or c.id = v_eng.candidate_id');
    expect(row).toContain('where e2.candidate_id = e.candidate_id and e2.id <> e.id');
    expect(row).toContain('where c2.phone_e164 = c.phone_e164 and e2.id <> e.id');
    expect(admit).toContain('and a.engagement_id <> p_engagement_id');
    const live = (text: string): string[] => inList(text, "a.state in ('admitted'");
    expect(live(row)).toEqual(live(admit));
    expect(admit).toContain('and a.lease_expires_at > p_now');
    expect(row).toContain('and a.lease_expires_at > p_now');
  });

  it('Guard B (dialled today): line-scoped, only for initial and no_answer_retry (scheduled and reconnect exempt)', () => {
    // 0268: a call they asked for in the chat passes while the second call of the day is left; everything else as before.
    expect(admit).toContain(
      "if p_kind in ('initial','no_answer_retry') and not (screening_v2.whatsapp_asked_call(p_engagement_id, p_now)" +
        ' and screening_v2.whatsapp_day_left(p_engagement_id, p_now)) then select e.candidate_id into v_hit_candidate',
    );
    expect(admit).toContain("and a.kind in ('initial','no_answer_retry','scheduled')");
    // An eligible engagement is exactly the initial / no_answer_retry kinds (dueAttemptKind).
    expect(row).toContain("(e.state <> 'eligible' or ( not exists");
    expect(row.split("and a.kind in ('initial', 'no_answer_retry', 'scheduled')").length - 1).toBe(2);
  });
});
