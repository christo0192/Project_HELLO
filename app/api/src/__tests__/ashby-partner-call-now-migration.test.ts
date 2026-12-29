/**
 * Call now (Christy) (0214): static pins on the migration and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the SQL executes only in CI (scripts/test-ashby-partner.sh runs
 * app/supabase/tests/ashby_partner_call_now_assert.sql) and in PGlite locally. These pins keep the file
 * to what it claims:
 *
 *   - partner_start_phone_assessment, partner_cancel_phone_assessment and partner_assessment_view as
 *     0213, VERBATIM except marked hunks (`-- ▼ 0214 <tag>` ... `-- ▲ 0214 <tag>`); every hunk is a
 *     pure insertion, so stripping them gives 0213's body byte for byte;
 *   - partner_stop_phone is NOT re-declared (N17): a Call now cancel only withdraws its request;
 *   - no phone function re-declared (N1): admit_phone_attempt, list_phone_due, phone_due_row_dialable,
 *     phone_due_sibling_blocked and every other function an earlier migration declares, other than the
 *     three partner ones, is untouched;
 *   - the only tables altered are phone_engagements (one nullable column) and the two partner tables;
 *     no trigger, table, view, policy, foreign key, dropped index or `drop not null`;
 *   - the urgent read returns list_phone_due's columns, at most 5 rows, ordered by the request (N4, N7);
 *   - posture, the store's and the reader's RPC arguments, the drift check, the harness order.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { withoutBlocks } from './support/m065-migration.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0214_hiku_ashby_call_now.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
const M0213 = read(`${MIG_DIR}/0213_hiku_ashby_christy.sql`);
const M0186 = read(`${MIG_DIR}/0186_m045_phone_due_read.sql`);
/** SQL with `--` comments removed, so a pin never matches prose. */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');

/** New in 0214. */
const NEW: Readonly<Record<string, string>> = {
  partner_call_now_day: 'timestamptz',
  partner_call_now_open: 'text',
  partner_call_now_requests: 'uuid, timestamptz',
  partner_call_now_clear: 'text',
  partner_press_call_now: 'uuid, uuid, timestamptz',
  partner_reconcile_call_now: 'timestamptz, integer',
  list_phone_call_now_due: 'timestamptz, integer, integer, boolean',
};
/** 0213's, re-declared with marked hunks. */
const REDECLARED: Readonly<Record<string, string>> = {
  partner_start_phone_assessment: 'uuid, uuid, text, text, text, text, text, timestamptz',
  partner_cancel_phone_assessment: 'uuid, uuid, timestamptz',
  partner_assessment_view: 'uuid, uuid',
};
const ALL = { ...NEW, ...REDECLARED };

function declaration(text: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = text.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (text.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = text.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return text.slice(start, end + '\n$$;\n'.length);
}

const HUNK_RE = /^[ \t]*-- ▼ 0214 ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0214 ([^\n]+)\n/gm;

/** Remove every marked 0214 hunk (all are pure insertions: nothing is put back). */
function restore(body: string): { residue: string; tags: string[]; hunks: Record<string, string> } {
  const tags: string[] = [];
  const hunks: Record<string, string> = {};
  const residue = body.replace(HUNK_RE, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    hunks[open] = inner;
    return '';
  });
  if (/▼ 0214|▲ 0214/.test(residue)) throw new Error('unbalanced 0214 hunk marker');
  return { residue, tags, hunks };
}
const codeOf = (hunk: string | undefined) => (hunk ?? '').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

const files = () => readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();

describe('0214 placement', () => {
  it('owns its number alone and comes right after 0213', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0214_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBe(all.indexOf('0213_hiku_ashby_christy.sql') + 1);
  });

  it('no later migration re-declares a function 0214 declares', () => {
    // 0257 (requests on an inbound screening) re-declares the press: exactly this body plus marked blocks.
    const relift = withoutBlocks('0257_phone_inbound_requests.sql', FILE, 'partner_press_call_now');
    expect(relift.stripped).toBe(relift.source);
    // 0268 (a call asked for on WhatsApp) lifts that body again with two marked places (whatsapp-asked-call.test.ts).
    const again = ['0257_phone_inbound_requests.sql', '0268_whatsapp_ask_for_call.sql'];
    const all = files();
    for (const later of all.slice(all.indexOf(FILE) + 1)) {
      const text = read(`${MIG_DIR}/${later}`);
      const names = Object.keys(ALL)
        .filter((n) => !(again.includes(later) && n === 'partner_press_call_now'));
      for (const name of names) expect(text, `${later} ${name}`).not.toContain(`function screening_v2.${name}(`);
    }
  });
});

describe('N1: every phone function stays byte-identical', () => {
  it('declares only its own seven functions and the three partner ones (never partner_stop_phone, N17)', () => {
    expect(code).not.toContain('function screening_v2.partner_stop_phone(');
    const declared = [...code.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]).sort();
    expect(declared).toEqual(Object.keys(ALL).sort());
    for (const name of Object.keys(NEW)) {
      for (const earlier of files().slice(0, files().indexOf(FILE))) {
        expect(read(`${MIG_DIR}/${earlier}`), `${earlier} ${name}`).not.toContain(`function screening_v2.${name}(`);
      }
    }
  });

  it('no trigger, table, view, policy or foreign key; no top-level DML; no dropped index or not null', () => {
    expect(code).not.toMatch(/\btrigger\b/i);
    expect(code).not.toMatch(/create (table|view|materialized view|policy|type|schema)/);
    expect(code).not.toMatch(/\breferences\b|foreign key/i);
    expect(code).not.toMatch(/drop index|drop not null|drop column|drop function/i);
    const topLevel = code.replace(/\$\$[\s\S]*?\$\$/g, '$$$$');
    expect(topLevel).not.toMatch(/^\s*(insert|update|delete|truncate)\b/im);
  });

  it('alters only phone_engagements (one nullable column, no default) and the two partner tables', () => {
    expect(new Set([...code.matchAll(/alter table screening_v2\.(\w+)/g)].map((m) => m[1])))
      .toEqual(new Set(['phone_engagements', 'partner_assessments', 'partner_assessment_types']));
    const phone = [...code.matchAll(/alter table screening_v2\.phone_engagements\n([^;]*);/g)].map((m) => m[1].trim());
    expect(phone).toEqual(['add column if not exists call_now_at timestamptz']);
  });

  it('engagement writes: the stamp and the put-back (call_now_at, next_eligible_at); one state change, awaiting_retry -> eligible, in the press only (N15)', () => {
    // The new functions only.
    const writesOf = (text: string) => [...text.matchAll(/update screening_v2\.phone_engagements\b[^;]*?\bset\b([^;]*?)\bwhere\b([^;]*);/g)]
      .map((m) => ({ set: m[1], where: m[2] }));
    const colsOf = (set: string) => [...set.matchAll(/(?:^|,)\s*(\w+)\s*=/g)].map((m) => m[1]);
    const stateWrites: string[] = [];
    let stamps = 0;
    for (const name of Object.keys(NEW)) {
      for (const w of writesOf(declaration(code, name))) {
        const cols = colsOf(w.set);
        if (cols.includes('state')) {
          expect(name).toBe('partner_press_call_now');
          stateWrites.push(`${w.set.replace(/\s+/g, ' ').trim()} | ${w.where.replace(/\s+/g, ' ').trim()}`);
        } else {
          expect(cols.every((c) => c === 'call_now_at' || c === 'next_eligible_at'), w.set).toBe(true);
          stamps += 1;
        }
      }
    }
    expect(stamps).toBeGreaterThan(0);
    // Exactly what apply_phone_event writes on #27b (no session detach, no budget, next_eligible_at kept),
    // guarded on the state it leaves.
    expect(stateWrites).toEqual([
      "state = 'eligible', state_reason = 'call_now', version = version + 1, updated_at = p_now"
        + " | id = v_eng.id and state = 'awaiting_retry' and terminal_at is null",
    ]);
    expect(code).not.toMatch(/insert into screening_v2\.(phone_engagements|phone_call_attempts|phone_appointments)/);
  });

  it('the one ledger row: in the press, internal, keyed per retry, written as partner_stop_phone writes its own', () => {
    const inserts = Object.keys(NEW).flatMap((n) => [...declaration(code, n).matchAll(/insert into screening_v2\.phone_call_events/g)].map(() => n));
    expect(inserts).toEqual(['partner_press_call_now']);
    const press = declaration(code, 'partner_press_call_now');
    expect(press).toContain("'internal', 'call_now:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none')");
    expect(press).toContain("'engagement.call_now_retry'");
    expect(press).toContain('on conflict (source, provider_event_id) do nothing');
  });
});

describe('the three 0213 bodies are verbatim except marked hunks', () => {
  for (const name of Object.keys(REDECLARED)) {
    it(`${name}: stripping the hunks gives 0213's body byte for byte`, () => {
      expect(restore(declaration(sql, name)).residue).toBe(declaration(M0213, name));
    });
  }

  it('carries exactly these hunks, in this order', () => {
    expect(restore(declaration(sql, 'partner_start_phone_assessment')).tags).toEqual(['call now repeat', 'call now cap', 'call now request']);
    expect(restore(declaration(sql, 'partner_cancel_phone_assessment')).tags).toEqual(['call now withdraw']);
    expect(restore(declaration(sql, 'partner_assessment_view')).tags).toEqual(['call now']);
  });

  it('what the hunks say', () => {
    const start = restore(declaration(sql, 'partner_start_phone_assessment')).hunks;
    expect(codeOf(start['call now cap'])).toContain("'call_now_cap_reached'");
    expect(codeOf(start['call now cap'])).toContain('>= 100');
    expect(codeOf(start['call now request'])).toContain('call_now_requested_at');
    const cancel = codeOf(restore(declaration(sql, 'partner_cancel_phone_assessment')).hunks['call now withdraw']);
    // N17: a Call now cancel withdraws the request and returns before 0213's stop: never a stop, never
    // a stop pending, never a booking.
    expect(cancel).toContain('if v_a.call_now then');
    expect(cancel).toContain('partner_call_now_clear');
    expect(cancel).toContain("then 'cancelled'");
    expect(cancel).toContain("return jsonb_build_object('status', 'cancelled', 'stop', 'withdrawn')");
    expect(cancel).not.toMatch(/phone_stop_pending|partner_stop_phone|phone_appointments/);
    const view = restore(declaration(sql, 'partner_assessment_view')).hunks;
    for (const k of ['requested_at', 'day', 'outcome', 'call_at', 'opens_at', 'hold_until', 'asked_later']) {
      expect(codeOf(view['call now'])).toContain(`'${k}'`);
    }
  });
});

describe('the urgent read (N4, N7)', () => {
  const body = declaration(sql, 'list_phone_call_now_due');
  const cols = (text: string) => text.slice(text.indexOf('returns table ('), text.indexOf(')', text.indexOf('returns table ('))).replace(/\s+/g, ' ');

  it('returns list_phone_due\'s columns', () => {
    expect(cols(body)).toBe(cols(declaration(M0186, 'list_phone_due')));
  });

  it('eligible only, dialable, not sibling-blocked, nothing attempted since the request; first requested first; at most 5', () => {
    expect(body).toContain("e.state = 'eligible'");
    expect(body).toContain('screening_v2.phone_due_row_dialable(e.id, p_now)');
    expect(body).toMatch(/not screening_v2\.phone_due_sibling_blocked\(/);
    expect(body).toContain('a.call_now_requested_at');
    expect(body).toMatch(/order by a\.call_now_requested_at, a\.id/);
    expect(body).toContain('limit greatest(1, least(coalesce(p_limit, 5), 5))');
    expect(body).toContain("interval '30 minutes'");
  });
});

describe('the reconcile (N21)', () => {
  it('returns the open requests as ids only: stable, no lock, no press, no write', () => {
    const body = declaration(code, 'partner_reconcile_call_now');
    expect(body).toMatch(/language plpgsql stable security definer/);
    expect(body).not.toMatch(/for update|partner_press_call_now|\b(insert|update|delete)\b/);
    expect(body).toContain("'connection_id', q.connection_id, 'assessment_id', q.id");
    expect(body).toMatch(/order by q\.call_now_requested_at, q\.id/);
  });
});

describe('0214 posture (N14)', () => {
  it('SECURITY DEFINER, search_path pinned, executable by service_role only', () => {
    for (const [name, args] of Object.entries(ALL)) {
      const b = declaration(sql, name).replace(/\s+/g, ' ');
      expect(b, name).toMatch(/ security definer set search_path = pg_catalog, screening_v2 as \$\$/);
      expect(code).toContain(`revoke all on function screening_v2.${name}(${args})\n  from public, anon, authenticated;`);
      expect(code).toContain(`grant execute on function screening_v2.${name}(${args})\n  to service_role;`);
    }
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });

  it('no answer carries an address, a name or a number', () => {
    for (const name of Object.keys(NEW)) {
      const answers = [...declaration(code, name).matchAll(/jsonb_build_object\(([^;]*)/g)].map((m) => m[1]).join('\n');
      expect(answers, name).not.toMatch(/'invite_email'|'email'|'name'|candidate_name|candidate_email|phone_e164/);
    }
  });
});

describe('callers pass exactly the parameters', () => {
  const params = (name: string) => {
    const head = declaration(sql, name);
    return [...head.slice(0, head.indexOf(') returns') === -1 ? head.indexOf(')\nreturns') : head.indexOf(') returns'))
      .matchAll(/\b(p_\w+)\s+[a-z]+/g)].map((m) => m[1]).sort();
  };
  const passed = (file: string, name: string) => {
    const text = read(file);
    const at = text.indexOf(`'${name}'`);
    expect(at, `${file} ${name}`).toBeGreaterThan(-1);
    return [...text.slice(at, text.indexOf('}', at)).matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort();
  };
  it('the store', () => {
    for (const name of ['partner_press_call_now', 'partner_reconcile_call_now']) {
      expect(passed('app/api/src/integrations/ashby-partner/store.ts', name)).toEqual(params(name));
    }
  });
  it('the due reader', () => {
    expect(passed('app/api/src/lib/phone-runtime/due-read.ts', 'list_phone_call_now_due')).toEqual(params('list_phone_call_now_due'));
  });
});

describe('the drift check', () => {
  it('pins the re-declared cancel and the urgent read on tokens their bodies contain', () => {
    const script = read('scripts/verify-prod-function-drift.sh');
    // 0213's own stop line stays; 0214 adds none for the stop (it is not re-declared).
    expect(script).not.toContain('"screening_v2.partner_stop_phone(uuid,uuid,timestamptz)|o.id <> v_a.id"');
    expect(script).toContain('"screening_v2.partner_cancel_phone_assessment(uuid,uuid,timestamptz)|partner_call_now_clear"');
    expect(declaration(code, 'partner_cancel_phone_assessment')).toContain('partner_call_now_clear');
    expect(declaration(M0213, 'partner_cancel_phone_assessment')).not.toContain('partner_call_now_clear');
    // Every token is pasted into position('<token>' ...): none may hold a quote.
    for (const m of script.matchAll(/^  "[^|"]+\|([^"]*)"$/gm)) expect(m[1], m[1]).not.toContain("'");
    expect(script).toContain('"screening_v2.list_phone_call_now_due(timestamptz,integer,integer,boolean)|phone_due_sibling_blocked"');
    expect(declaration(code, 'list_phone_call_now_due')).toContain('phone_due_sibling_blocked');
  });
});

describe('the SQL harness runs in CI', () => {
  it('test-ashby-partner.sh runs the Call now assertions after Christy and before the race', () => {
    const script = read('scripts/test-ashby-partner.sh');
    const christy = script.indexOf('< "$TESTS/ashby_partner_christy_assert.sql"');
    const callNow = script.indexOf('< "$TESTS/ashby_partner_call_now_assert.sql"');
    const race = script.indexOf('< "$TESTS/ashby_partner_race_setup.sql"');
    expect(christy).toBeGreaterThan(-1);
    expect(callNow).toBeGreaterThan(christy);
    expect(race).toBeGreaterThan(callNow);
  });

  it('the assert file covers every section and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_call_now_assert.sql');
    for (const label of ["'S ", "'P ", "'A ", "'W ", "'R ", "'O ", "'L ", "'N ", "'X ", "'C ", "'U ", "'F ", "'T ", "'V ", "'Z "]) {
      expect(assert, label).toContain(label);
    }
    expect(assert).toMatch(/\nbegin;\n/);
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
    expect(assert).not.toMatch(/\bcommit;/);
  });
});
