/**
 * Migration 0186 (M045 S5a): the frame, and the drift guards between its SQL
 * and the TypeScript and SQL it copies.
 *
 * 0186 is set aside by exact name in the 0114 / 0125 / 0130 newest-file pins
 * (it is not in PHONE_MIGRATIONS). That is safe only while it redeclares no
 * function, CHECK or table any newest-first extractor reads, which the frame
 * block below pins: it declares exactly three NEW functions and nothing else.
 *
 * The behaviour (the gate against phone_backlog, the dialable read against
 * the admission function refusal by refusal, the grants) is proven on real
 * Postgres by app/supabase/tests/m045_phone_due_assert.sql.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { functionBody } from './support/phone-migration.js';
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

const NEW_FUNCTIONS = ['phone_due_gate', 'list_phone_due', 'phone_due_any'] as const;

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
  return CODE.slice(open + 1, close).split(',').map((p) => p.trim().split(' ')[0]!);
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

  it('declares exactly three functions, none of which any earlier migration declares', () => {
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

  it('changes nothing else: no table, column, index, trigger, view, policy or row', () => {
    expect(CODE).not.toMatch(/\b(alter|drop|truncate|insert|delete)\b/);
    expect(CODE).not.toMatch(/\bupdate\b/);
    expect(CODE).not.toMatch(/create (table|index|unique|trigger|view|policy|materialized)|\bdo \$/);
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
});

describe('0186: the API calls the functions by their declared parameter names', () => {
  const ts = lf(readFileSync(DUE_READ_TS, 'utf8'));
  const sent = (rpc: string): string[] => {
    const at = ts.indexOf(`client.rpc('${rpc}', {`);
    expect(at, rpc).toBeGreaterThan(-1);
    const close = ts.indexOf('});', at);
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

  it('phone_due_any: the dialable read with the same predicate (and nothing calls it yet)', () => {
    expect(params('phone_due_any')).toEqual(['p_now', 'p_reconnect_backoff_seconds', 'p_exclude_phone_parsing']);
    expect(body('phone_due_any')).toContain('screening_v2.list_phone_due(');
    expect(ts).not.toContain('phone_due_any');
  });
});

describe('0186: the lists it copies cannot drift from their sources', () => {
  const list = body('list_phone_due');

  it('the due states are the reader\'s', () => {
    expect(inList(list, 'e.state in')).toEqual([...PHONE_DUE_STATES]);
  });

  it('a bound session must be in RESUMABLE_SESSION_STATUSES and mode live, as the session port requires', () => {
    expect(inList(list, 's.status in')).toEqual([...RESUMABLE_SESSION_STATUSES]);
    expect(list).toContain(`s.mode = '${PHONE_SESSION_MODE}'`);
  });

  it('the live appointment statuses are PHONE_LIVE_APPOINTMENT_STATUSES', () => {
    expect(inList(list, 'a.status in')).toEqual([...PHONE_LIVE_APPOINTMENT_STATUSES]);
  });

  describe('against the newest admission body (0130)', () => {
    const admit = functionBody('admit_phone_attempt').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').toLowerCase();

    it('the same dialable-number pattern', () => {
      const pattern = (text: string): string => {
        const m = /~ '(\^\\\+91\[6-9\]\[0-9\]\{9\}\$)'/.exec(text);
        if (m === null) throw new Error('pattern not found');
        return m[1]!;
      };
      expect(pattern(list)).toBe(pattern(admit));
    });

    it('the same live attempt states (candidate_call_in_flight)', () => {
      expect(inList(list, "and a.state in ('admitted'")).toEqual(
        inList(admit, "a.state in ('admitted'"),
      );
    });

    it('the same refusals, and the same terminal and lifecycle tests', () => {
      expect(admit).toContain("v_map.status <> 'enabled'");
      expect(list).toContain("m.status = 'enabled'");
      expect(admit).toContain("v_link.lifecycle in ('completed','cancelled')");
      expect(list).toContain("d.lifecycle not in ('completed', 'cancelled')");
      expect(admit).toContain('v_link.terminal_state is not null');
      expect(list).toContain('d.terminal_state is null');
      expect(admit).toContain("v_consent.status <> 'granted'");
      expect(list).toContain("k.status = 'granted'");
      expect(admit).toContain('order by created_at desc, id desc');
      expect(admit).toContain('order by updated_at desc, id desc');
      expect(list).toContain('order by cr.created_at desc, cr.id desc');
      expect(list).toContain('order by t.updated_at desc, t.id desc');
      // Two dials of one engagement a day, at most (0095).
      expect(admit).toContain('if v_day_seq > 2 then');
      expect(list).toContain('< 2)');
      // The infra-deferred narrowing, word for word.
      expect(admit).toContain("or a.abandon_reason is distinct from 'infra_deferred'");
      expect(list).toContain("or a.abandon_reason is distinct from 'infra_deferred'");
      // Suppression on the line or on the person.
      expect(admit).toContain('where phone_sha256 = v_digest or candidate_id = v_eng.candidate_id');
      expect(list).toContain('s1.phone_sha256 = screening_v2.sha256_hex(d.phone_e164)');
      expect(list).toContain('s2.candidate_id = d.candidate_id');
      // The intake gate: only resume-backed applications must have a ready ingestion.
      expect(admit).toContain("if v_link.intake_type is distinct from 'phone_parsing' then");
      expect(list).toContain("d.intake_type is distinct from 'phone_parsing'");
    });
  });
});
