/**
 * Christy's phone screening in the Ashby partner API: static pins on migration 0213 and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the SQL executes only in CI (scripts/test-ashby-partner.sh runs
 * app/supabase/tests/ashby_partner_christy_assert.sql). These pins keep the file to what it claims:
 *
 *   - partner tables only: the phone channel on partner_assessments (columns, checks, the closed phone
 *     cancel codes, two indexes, the failed-send index widened), a role-less phone type and one active
 *     phone type per connection; no trigger, table, view, policy or foreign key, and no phone or Ashby
 *     table, constraint, trigger or function altered (R4, R7);
 *   - five new partner functions; the ONLY phone writes are partner_stop_phone's (the engagement, its
 *     live appointments, one ledger row), and nothing in the file names call_sessions;
 *   - partner_start_r1_invitation and partner_assessment_view as 0211, and partner_requeue_failed_updates
 *     as 0210, VERBATIM except marked hunks (`-- ▼ 0213 <tag>` ... `-- ▲ 0213 <tag>`): stripping them
 *     and putting back the lines a replacing hunk stands for gives the earlier body byte for byte;
 *   - what the hunks say (R1's caps count R1 rows only, the view adds the phone facts for a phone row,
 *     the requeue covers both channels);
 *   - posture, the store's RPC arguments, the drift check, the harness order.
 *
 * WHAT THIS FILE CANNOT DO is prove behaviour: the SQL assert file does, in CI (and in PGlite locally).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0213_hiku_ashby_christy.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
const M0210 = read(`${MIG_DIR}/0210_hiku_ashby_updates.sql`);
const M0211 = read(`${MIG_DIR}/0211_hiku_invite_mail_by.sql`);
/** SQL with `--` comments removed, so a pin never matches prose (no literal here contains `--`). */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');

const SIGS: Readonly<Record<string, string>> = {
  partner_phone_facts: 'uuid, timestamptz',
  partner_start_phone_assessment: 'uuid, uuid, text, text, text, text, text, timestamptz',
  partner_stop_phone: 'uuid, uuid, timestamptz',
  partner_cancel_phone_assessment: 'uuid, uuid, timestamptz',
  partner_reconcile_phone_assessments: 'timestamptz, integer',
  partner_start_r1_invitation: 'uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz',
  partner_assessment_view: 'uuid, uuid',
  partner_requeue_failed_updates: 'timestamptz, integer',
};

/** One `create or replace function screening_v2.<name>(` from its header to its own `\n$$;\n`. */
function declaration(text: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = text.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (text.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = text.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return text.slice(start, end + '\n$$;\n'.length);
}

const HUNK_RE = /^[ \t]*-- ▼ 0213 ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0213 ([^\n]+)\n/gm;

/**
 * The earlier text each REPLACING hunk stands for. A tag not listed is a pure insertion (stands for
 * nothing). Kept here, beside the pin, so a reviewer sees every changed line in one place.
 */
const REPLACED: Readonly<Record<string, string>> = {
  'r1 daily cap': '   where a.connection_id = p_connection_id and a.created_at >= v_day_start;\n',
  'phone facts': "    'decision_use_blocked_at', v_blocked);\n",
  'both channels': "     where a.channel = 'book'\n",
};

/** Remove every marked 0213 hunk, putting back what a replacing hunk stands for. */
function restore(body: string): { residue: string; tags: string[]; hunks: Record<string, string> } {
  const tags: string[] = [];
  const hunks: Record<string, string> = {};
  const residue = body.replace(HUNK_RE, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    hunks[open] = inner;
    return REPLACED[open] ?? '';
  });
  if (/▼ 0213|▲ 0213/.test(residue)) throw new Error('unbalanced 0213 hunk marker');
  return { residue, tags, hunks };
}

/** A hunk's lines without its comment lines. */
const codeOf = (hunk: string | undefined) => (hunk ?? '').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

const START = restore(declaration(sql, 'partner_start_r1_invitation'));
const VIEW = restore(declaration(sql, 'partner_assessment_view'));
const REQUEUE = restore(declaration(sql, 'partner_requeue_failed_updates'));

describe('0213 placement', () => {
  it('owns its number alone and comes after 0211, the newest partner migration it lifts from', () => {
    const files = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0213_'))).toEqual([FILE]);
    expect(files.indexOf('0211_hiku_invite_mail_by.sql')).toBeGreaterThan(-1);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0211_hiku_invite_mail_by.sql'));
  });

  it('no later migration re-declares a function 0213 declares (0214 re-declares three, verbatim plus marked hunks; never partner_stop_phone)', () => {
    const files = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();
    // Pinned byte for byte against 0213 by ashby-partner-call-now-migration.test.ts.
    const by0214 = new Set(['partner_start_phone_assessment', 'partner_cancel_phone_assessment', 'partner_assessment_view']);
    for (const later of files.slice(files.indexOf(FILE) + 1)) {
      const text = read(`${MIG_DIR}/${later}`);
      for (const name of [...Object.keys(SIGS), 'partner_cancel_phone_assessment']) {
        if (later === '0214_hiku_ashby_call_now.sql' && by0214.has(name)) continue;
        // 0217 (WhatsApp in Ashby) re-declares partner_phone_facts byte for byte plus marked hunks,
        // pinned against 0213 by whatsapp-migration.test.ts.
        if (later === '0217_whatsapp_partner_facts.sql' && name === 'partner_phone_facts') continue;
        expect(text, `${later} ${name}`).not.toContain(`function screening_v2.${name}(`);
      }
    }
  });
});

describe('0213 is partner-only (R4, R7)', () => {
  it('no trigger, table, view, policy, type or foreign key; no top-level DML', () => {
    expect(code).not.toMatch(/\btrigger\b/i);
    expect(code).not.toMatch(/create (table|view|materialized view|policy|type|schema)/);
    expect(code).not.toMatch(/\breferences\b|foreign key/i);
    const topLevel = code.replace(/\$\$[\s\S]*?\$\$/g, '$$$$');
    expect(topLevel).not.toMatch(/^\s*(insert|update|delete|truncate)\b/im);
  });

  it('alters only partner_assessments and partner_assessment_types; drops only its own constraints, never an index', () => {
    expect(new Set([...code.matchAll(/alter table screening_v2\.(\w+)/g)].map((m) => m[1])))
      .toEqual(new Set(['partner_assessments', 'partner_assessment_types']));
    expect([...code.matchAll(/add column if not exists (\w+)/g)].map((m) => m[1]))
      .toEqual(['application_link_id', 'phone_stop_pending', 'phone_stop_requested_at', 'call_now']);
    expect([...code.matchAll(/\bdrop\b[^;\n]*/g)].map((m) => m[0].trim())).toEqual([
      'drop constraint if exists chk_partner_assessments_channel',
      'drop constraint if exists chk_partner_assessments_candidate_or_phone',
      'drop not null', // candidate_id, only after its check is validated (the TST-15 gate)
      'drop constraint if exists chk_partner_assessments_phone_channel',
      'drop constraint if exists chk_partner_assessments_phone_stop',
      'drop constraint if exists chk_partner_assessments_phone_cancel_code',
      'drop constraint if exists chk_partner_assessment_types_role',
      'drop not null', // role_id, the same
      'drop constraint if exists chk_partner_assessment_types_call_now',
    ]);
    expect([...code.matchAll(/create (unique )?index if not exists (\w+)\s+on screening_v2\.(\w+)/g)].map((m) => `${m[1] ?? ''}${m[2]} ${m[3]}`)).toEqual([
      'idx_partner_assessments_phone_reconcile partner_assessments',
      'idx_partner_assessments_phone_stop partner_assessments',
      'idx_partner_assessments_update_failed_any partner_assessments',
      'unique uq_partner_assessment_types_active_phone partner_assessment_types',
    ]);
    const flat = code.replace(/\s+/g, ' ');
    // The reconcile index is the reconcile's own filter (a settled phone row is final, R-B).
    expect(flat).toContain('create index if not exists idx_partner_assessments_phone_reconcile on screening_v2.partner_assessments '
      + "(reconciled_at asc nulls first, id) where channel = 'phone' and (state in ('starting', 'active') or phone_stop_pending);");
    expect(flat).toContain('create unique index if not exists uq_partner_assessment_types_active_phone on screening_v2.partner_assessment_types '
      + "(connection_id, call_now) where product = 'phone' and active;");
  });

  it('the checks: phone is the phone channel, home only; only a phone row may wait for its candidate; a stop knows its time', () => {
    const flat = code.replace(/\s+/g, ' ');
    expect(flat).toContain("check ( channel in ('browser', 'book', 'phone')) not valid;");
    expect(flat).toContain("check ( candidate_id is not null or product = 'phone') not valid;");
    expect(flat).toContain("check ( (product = 'phone') = (channel = 'phone') and (channel <> 'phone' or origin = 'home_link')) not valid;");
    expect(flat).toContain("check ( not phone_stop_pending or (channel = 'phone' and phone_stop_requested_at is not null)) not valid;");
    expect(flat).toContain("check ( role_id is not null or product = 'phone') not valid;");
    expect(flat).toContain("check ( channel <> 'phone' or cancel_code is null "
      + "or cancel_code in ('cancelled_in_ashby', 'phone_expired', 'phone_unscored')) not valid;");
    for (const c of ['chk_partner_assessments_channel', 'chk_partner_assessments_candidate_or_phone', 'chk_partner_assessments_phone_channel',
      'chk_partner_assessments_phone_stop', 'chk_partner_assessments_phone_cancel_code', 'chk_partner_assessment_types_role']) {
      expect(flat, c).toMatch(new RegExp(`validate constraint ${c};`));
    }
  });

  it('declares only partner functions, once each', () => {
    expect([...code.matchAll(/create or replace function screening_v2\.(\w+)/g)].map((m) => m[1])).toEqual([
      'partner_phone_facts', 'partner_start_phone_assessment', 'partner_stop_phone', 'partner_cancel_phone_assessment',
      'partner_reconcile_phone_assessments', 'partner_start_r1_invitation', 'partner_assessment_view',
      'partner_requeue_failed_updates',
    ]);
  });

  it('the only phone writes are partner_stop_phone\'s; nothing names call_sessions; no Ashby or candidate write', () => {
    const writes = (text: string) => [...text.matchAll(/(insert into|update|delete from) screening_v2\.(\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
    const stop = declaration(code, 'partner_stop_phone');
    expect(writes(stop)).toEqual([
      'update partner_assessments', 'update partner_assessments',
      'update phone_appointments', 'update phone_engagements', 'insert into phone_call_events',
      'update partner_assessments',
    ]);
    // Every other NEW function writes partner rows and update jobs only (the lifted R1 start keeps
    // 0211's own writes, pinned byte for byte below).
    for (const name of ['partner_phone_facts', 'partner_start_phone_assessment', 'partner_cancel_phone_assessment',
      'partner_reconcile_phone_assessments', 'partner_requeue_failed_updates', 'partner_assessment_view']) {
      expect(writes(declaration(code, name)).filter((w) => !/ (partner_assessments|job_queue)$/.test(w)), name).toEqual([]);
    }
    expect(code).not.toMatch(/call_sessions/);
  });

  it('the stop takes the phone lane order (advisory lock, link, newest engagement) and touches waiting cycles only', () => {
    const stop = declaration(code, 'partner_stop_phone');
    const partner = stop.indexOf('for update;');
    const peek = stop.indexOf('select e.* into v_peek from screening_v2.phone_engagements e');
    const advisory = stop.indexOf("pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link_id::text))");
    // R-D: one read without phone locks first; it only ever answers pending, and writes nothing.
    expect(peek).toBeGreaterThan(partner);
    expect(peek).toBeLessThan(advisory);
    const peekBlock = stop.slice(peek, advisory);
    expect(peekBlock).not.toMatch(/for update|\bupdate screening_v2|insert into/);
    expect([...peekBlock.matchAll(/'status', '(\w+)'/g)].map((m) => m[1])).toEqual(['pending']);
    const link = stop.indexOf('from screening_v2.ashby_application_links where id = v_link_id for update');
    const eng = stop.lastIndexOf('from screening_v2.phone_engagements e');
    expect(partner).toBeGreaterThan(-1);
    expect(advisory).toBeGreaterThan(partner);
    expect(link).toBeGreaterThan(advisory);
    expect(eng).toBeGreaterThan(link);
    expect(stop).toContain("if v_eng.state not in ('pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry') then");
    expect(stop.indexOf("if v_eng.state not in ('pending_prereqs'")).toBeLessThan(stop.indexOf('update screening_v2.phone_engagements'));
    expect(stop).toContain('(v_eng.cycle_number > 1 and v_eng.created_at > v_a.phone_stop_requested_at)');
  });

  it('the reconcile skips locked rows, reads open or stop-pending rows only, and expires with the closed codes', () => {
    const rec = declaration(code, 'partner_reconcile_phone_assessments');
    expect(rec).toContain('for update skip locked');
    expect(rec.replace(/\s+/g, ' ')).toContain("where a.channel = 'phone' and (a.state in ('starting', 'active') or a.phone_stop_pending)");
    expect(rec).not.toMatch(/48 hours/);
    expect([...rec.matchAll(/v_code := '(\w+)'/g)].map((m) => m[1])).toEqual(['phone_expired', 'phone_unscored']);
    expect(rec).toContain("if v_ended < p_now - interval '7 days' then");
  });

  it('the facts hold on a data-subject request with exactly the start\'s dsar_hold predicate', () => {
    const pred = (body: string) => {
      const at = body.indexOf('from screening_v2.data_subject_requests d');
      expect(at, 'no data-subject read').toBeGreaterThan(-1);
      return body.slice(at, body.indexOf(")", body.indexOf("'fulfilled'", at))).replace(/\s+/g, ' ');
    };
    expect(pred(declaration(code, 'partner_phone_facts')).replace('v_cand', 'X'))
      .toBe(pred(declaration(code, 'partner_start_phone_assessment')).replace('v_link.candidate_id', 'X'));
  });
});

describe('0213 lifts 0211 and 0210 verbatim apart from marked hunks', () => {
  it('partner_start_r1_invitation: the residue with the replaced lines put back IS 0211\'s body', () => {
    expect(START.residue).toBe(declaration(M0211, 'partner_start_r1_invitation'));
  });

  it('partner_assessment_view: the residue with the replaced lines put back IS 0211\'s body', () => {
    expect(VIEW.residue).toBe(declaration(M0211, 'partner_assessment_view'));
  });

  it('partner_requeue_failed_updates: the residue with the replaced line put back IS 0210\'s body', () => {
    expect(REQUEUE.residue).toBe(declaration(M0210, 'partner_requeue_failed_updates'));
  });

  it('carries exactly these hunks, in this order', () => {
    expect(START.tags).toEqual(['r1 daily cap', 'r1 live cap']);
    expect(VIEW.tags).toEqual(['phone facts']);
    expect(REQUEUE.tags).toEqual(['both channels']);
  });

  it('the hunks: R1 caps count R1 rows; the view adds the facts for a phone row only; the requeue covers both channels', () => {
    expect(codeOf(START.hunks['r1 daily cap']))
      .toBe("   where a.connection_id = p_connection_id and a.created_at >= v_day_start and a.product = 'r1';\n");
    expect(codeOf(START.hunks['r1 live cap'])).toBe("     and a.product = 'r1'\n");
    expect(codeOf(VIEW.hunks['phone facts'])).toBe("    'decision_use_blocked_at', v_blocked,\n"
      + "    'phone', case when v_a.product = 'phone' then screening_v2.partner_phone_facts(v_a.id, now()) end);\n");
    expect(codeOf(REQUEUE.hunks['both channels'])).toBe("     where a.channel in ('book', 'phone')\n");
  });
});

describe('0213 answers', () => {
  it('the facts carry exactly the closed keys the store parses', () => {
    const facts = declaration(code, 'partner_phone_facts');
    const ret = facts.slice(facts.lastIndexOf('return jsonb_build_object('));
    const keys = [...ret.matchAll(/^ {4}'([a-z_]+)',/gm)].map((m) => m[1]);
    expect(keys).toEqual(['linked', 'late', 'candidate_id', 'block', 'engagement', 'calls_made', 'calls_max', 'call_at', 'result',
      'decision_blocked']);
    const store = read('app/api/src/integrations/ashby-partner/store.ts');
    for (const k of keys) expect(store, k).toContain(`'${k}'`);
  });

  it('no 0213 body returns an address, a name or a number', () => {
    for (const name of Object.keys(SIGS)) {
      const body = declaration(code, name);
      const answers = [...body.matchAll(/jsonb_build_object\(([^;]*)/g)].map((m) => m[1]).join('\n');
      expect(answers, name).not.toMatch(/'invite_email'|'email'|'name'|candidate_name|candidate_email|phone_e164/);
    }
  });
});

describe('0213 posture', () => {
  it('SECURITY DEFINER, search_path pinned, executable by service_role only', () => {
    for (const [name, args] of Object.entries(SIGS)) {
      const b = declaration(sql, name);
      expect(b, name).toMatch(/\) returns jsonb\nlanguage plpgsql (stable )?security definer set search_path = pg_catalog, screening_v2 as \$\$/);
      expect(code).toContain(`revoke all on function screening_v2.${name}(${args})\n  from public, anon, authenticated;`);
      expect(code).toContain(`grant execute on function screening_v2.${name}(${args})\n  to service_role;`);
    }
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });
});

describe('the store', () => {
  const store = read('app/api/src/integrations/ashby-partner/store.ts');
  for (const name of ['partner_start_phone_assessment', 'partner_cancel_phone_assessment', 'partner_reconcile_phone_assessments']) {
    it(`passes exactly the parameters of ${name}`, () => {
      const at = store.indexOf(`'${name}'`);
      expect(at).toBeGreaterThan(-1);
      const call = store.slice(at, store.indexOf('}', at));
      const head = declaration(sql, name);
      const params = [...head.slice(0, head.indexOf(') returns')).matchAll(/\b(p_\w+)\s+[a-z]+/g)].map((m) => m[1]).sort();
      expect([...call.matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort()).toEqual(params);
    });
  }
});

describe('the drift check', () => {
  it('pins partner_stop_phone on cancelled_in_ashby, a token its body contains', () => {
    const script = read('scripts/verify-prod-function-drift.sh');
    expect(script).toContain('"screening_v2.partner_stop_phone(uuid,uuid,timestamptz)|cancelled_in_ashby"');
    expect(declaration(code, 'partner_stop_phone')).toContain('cancelled_in_ashby');
  });
});

describe('the SQL harness runs in CI', () => {
  it('test-ashby-partner.sh runs the Christy assertions after S3b and before the race', () => {
    const script = read('scripts/test-ashby-partner.sh');
    const s3b = script.indexOf('< "$TESTS/ashby_partner_s3b_assert.sql"');
    const christy = script.indexOf('< "$TESTS/ashby_partner_christy_assert.sql"');
    const race = script.indexOf('< "$TESTS/ashby_partner_race_setup.sql"');
    expect(s3b).toBeGreaterThan(-1);
    expect(christy).toBeGreaterThan(s3b);
    expect(race).toBeGreaterThan(christy);
  });

  it('the assert file covers every section and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_christy_assert.sql');
    for (const label of ["'S ", "'P ", "'C ", "'A ", "'G ", "'R ", "'K ", "'F ", "'X ", "'E ", "'V ", "'Z "]) {
      expect(assert, label).toContain(label);
    }
    expect(assert).toContain('call_sessions are never touched');
    expect(assert).toMatch(/\nbegin;\n/);
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
    expect(assert).not.toMatch(/\bcommit;/);
  });
});
