/**
 * 0222 Lexy on WhatsApp (M052): the migration text.
 *
 * The four 0216 functions 0222 re-declares are 0216's body byte for byte plus hunks marked
 * `-- ▼ 0222 lexy <tag>` / `-- ▲ 0222 lexy <tag>`, pinned here by stripping the hunks back. No phone
 * function is touched. The behaviour on rows is proven by app/supabase/tests/whatsapp_lexy_assert.sql
 * (scripts/test-whatsapp-lexy.sh) and, for Christy, by whatsapp_assert.sql with 0222 applied.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0222_whatsapp_lexy.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const SQL = read(FILE);
const M0216 = read('0216_whatsapp.sql');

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
  const re = /^[ \t]*-- ▼ 0222 lexy ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0222 lexy ([^\n]+)\n/gm;
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    if (/-- was: /.test(inner)) throw new Error(`hunk ${open} changes a line; 0222 only inserts`);
    tags.push(open);
    return '';
  });
  if (/▼ 0222|▲ 0222/.test(residue)) throw new Error('unbalanced 0222 hunk marker');
  return { residue, tags };
}

const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

describe('0222 placement', () => {
  it('owns its number and comes after 0216 and 0217 (numbers need not be consecutive)', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0222_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0217_whatsapp_partner_facts.sql'));
  });
});

describe('the four re-declared 0216 functions: 0216 byte for byte plus marked hunks', () => {
  const cases: [string, string[]][] = [
    ['whatsapp_claim', ['claim', 'cold pause']],
    ['whatsapp_settle', ['settle']],
    ['whatsapp_apply_action', ['dispatch']],
    ['whatsapp_record_inbound', ['route declare', 'route', 'call ask']],
  ];
  for (const [name, tags] of cases) {
    it(name, () => {
      const s = stripHunks(bodyIn(SQL, name));
      expect(s.tags).toEqual(tags);
      expect(s.residue).toBe(bodyIn(M0216, name));
    });
  }

  it('re-declares no other earlier function, and no phone function at all', () => {
    const before = files().filter((f) => f < FILE).map(read);
    const redeclared = declared(SQL).filter((n) => before.some((t) => t.includes(`function screening_v2.${n}(`)));
    expect(redeclared.sort()).toEqual(['whatsapp_apply_action', 'whatsapp_claim', 'whatsapp_record_inbound', 'whatsapp_settle']);
    expect(SQL).not.toMatch(/function screening_v2\.(phone_|admit_|apply_phone_event|ensure_ashby|partner_)/);
  });

  it('every hunk acts only on Lexy rows, but the cold pause hunk (F4)', () => {
    expect(bodyIn(SQL, 'whatsapp_apply_action')).toContain("if v_thr.lane = 'lexy' and v_action <> 'stop' then");
    expect(bodyIn(SQL, 'whatsapp_claim')).toContain("if r.purpose in ('lexy_invite', 'lexy_reminder') then");
    expect(bodyIn(SQL, 'whatsapp_settle')).toContain("if v_m.purpose in ('lexy_invite', 'lexy_reminder') then");
    expect(bodyIn(SQL, 'whatsapp_record_inbound')).toContain("if v_n > 1 and v_action = 'ambiguous' then");
    // The call_ask flag (FIXER B, inbound.ts) is read only once the thread is known to be Lexy's.
    const inbound = bodyIn(SQL, 'whatsapp_record_inbound');
    const ask = inbound.slice(inbound.indexOf('-- ▼ 0222 lexy call ask'), inbound.indexOf('-- ▲ 0222 lexy call ask'));
    expect(ask.indexOf("t.lane = 'lexy'")).toBeGreaterThan(-1);
    expect(ask.indexOf("t.lane = 'lexy'")).toBeLessThan(ask.indexOf("v_item ->> 'call_ask'"));
    expect(inbound.split("'call_ask'")).toHaveLength(2); // read in that hunk only
    // The routing helper does nothing for a number with no Lexy thread.
    expect(bodyIn(SQL, 'whatsapp_route_open_thread')).toContain("and t.lane = 'lexy'");
  });

  it('while paused no first message of either bot is left queued (M4, F4): failed `paused` instead', () => {
    const claim = bodyIn(SQL, 'whatsapp_claim');
    const lexy = claim.slice(claim.indexOf('-- ▼ 0222 lexy claim'), claim.indexOf('-- ▲ 0222 lexy claim'));
    const lexyPaused = lexy.slice(lexy.indexOf('if v_ctl.paused_at is not null then'), lexy.indexOf('v_why := screening_v2.whatsapp_lexy_send_check'));
    expect(lexyPaused).toContain("set status = 'failed', failure_code = 'paused'");
    const cold = claim.slice(claim.indexOf('-- ▼ 0222 lexy cold pause'), claim.indexOf('-- ▲ 0222 lexy cold pause'));
    // The cold pause hunk acts on a queued cold question while paused, and on nothing else.
    expect(cold).toContain("if r.purpose = 'cold_question' and v_ctl.paused_at is not null then");
    expect(cold).toContain("set status = 'failed', failure_code = 'paused'");
    expect(cold.match(/\bif\b/g)).toHaveLength(2); // the one `if` and its `end if`
    // It comes before 0216's own paused branch, which would `continue` (leave it queued).
    expect(claim.indexOf('-- ▲ 0222 lexy cold pause')).toBeLessThan(claim.indexOf("if r.purpose in ('warm_notice', 'cold_question') then"));
  });
});

describe('two API machines at once (M1, minor 1): what only real connections could race', () => {
  it('reconcile steps 3 and 5 lock the invites they take and skip those another machine holds', () => {
    const rec = bodyIn(SQL, 'whatsapp_lexy_reconcile');
    expect(rec.match(/for update of i skip locked/g)).toHaveLength(2);
    const step5 = rec.slice(rec.indexOf('-- 5.'), rec.indexOf('-- 6.'));
    expect(step5).toContain('for update of i skip locked');
    // Every write re-checks the state it read, and "booked" is queued only when this machine wrote it.
    expect(step5).toContain("where id = r.id and closed_reason is not distinct from r.closed_reason;\n      get diagnostics v_rows = row_count;\n      if v_rows = 1 then");
    // S6: never the booked message after STOP: a stopped invite only records booked_at.
    expect(step5).toContain("if v_code = 'already_booked' and coalesce(r.stopped, false) then");
    expect(step5).toContain("where id = r.id and closed_reason = 'booked';");
    const step3 = rec.slice(rec.indexOf('-- 3.'), rec.indexOf('-- 4.'));
    expect(step3).toContain('for update of i skip locked');
    expect(step3).toContain("where id = r.id and closed_reason is distinct from 'stopped';");
  });

  it('a request locks all its people first, in one sorted order, so two bulk requests cannot deadlock (N3)', () => {
    const req = bodyIn(SQL, 'whatsapp_lexy_request');
    const up = req.slice(req.indexOf('for v_lock in'), req.indexOf('for v_item in select * from jsonb_array_elements(p_items) loop'));
    expect(up).toContain('select distinct hashtext(screening_v2.whatsapp_lexy_person_key(l.id))');
    expect(up).toContain('order by 1');
    expect(up).toContain("perform pg_advisory_xact_lock(hashtext('wa_lexy_person'), v_lock);");
    // The same key as the per-item lock, so that one only re-enters.
    expect(bodyIn(SQL, 'whatsapp_lexy_lock_person')).toContain('hashtext(screening_v2.whatsapp_lexy_person_key(p_link_id))');
  });

  it('a request and an auto settle take the person lock before the open-invite check', () => {
    expect(bodyIn(SQL, 'whatsapp_lexy_lock_person')).toContain("pg_advisory_xact_lock(hashtext('wa_lexy_person')");
    const req = bodyIn(SQL, 'whatsapp_lexy_request');
    expect(req.indexOf('whatsapp_lexy_lock_person(v_link.id)')).toBeGreaterThan(-1);
    expect(req.indexOf('whatsapp_lexy_lock_person(v_link.id)')).toBeLessThan(req.indexOf('whatsapp_lexy_refusal('));
    const auto = bodyIn(SQL, 'whatsapp_lexy_auto_settle');
    expect(auto.indexOf('whatsapp_lexy_lock_person(v_link.id)')).toBeGreaterThan(-1);
    expect(auto.indexOf('whatsapp_lexy_lock_person(v_link.id)')).toBeLessThan(auto.indexOf('whatsapp_lexy_refusal('));
  });
});

describe('posture', () => {
  it('every function is security definer with the pinned search_path and is covered by the grant loop', () => {
    for (const name of declared(SQL)) {
      const head = bodyIn(SQL, name).split('$$')[0]!;
      expect(head, name).toContain('security definer');
      expect(head, name).toMatch(/set search_path = pg_catalog, screening_v2\b/);
      expect(name.startsWith('whatsapp_') || name === 'set_whatsapp_lexy_switch', name).toBe(true);
    }
    const loop = SQL.slice(SQL.lastIndexOf('declare f regprocedure;'));
    expect(loop).toContain("p.proname like 'whatsapp\\_%'");
    expect(loop).toContain("'set_whatsapp_lexy_switch'");
    expect(loop).toContain('revoke all on function %s from public, anon, authenticated');
    expect(loop).toContain('grant execute on function %s to service_role');
  });

  it('no custom setting in a SET clause (the migration role is no superuser)', () => {
    expect(SQL).not.toMatch(/^\s*set\s+(local\s+)?[a-z_]+\.[a-z_]+\s*(=|to\b)/im);
    expect(SQL).not.toMatch(/set_config\(/);
  });

  it('the constants live in SQL', () => {
    expect(bodyIn(SQL, 'whatsapp_lexy_reminder_hours')).toContain('select 48');
    expect(bodyIn(SQL, 'whatsapp_lexy_expire_hours')).toContain('select 120');
    expect(bodyIn(SQL, 'whatsapp_lexy_request_days')).toContain('select 3');
    expect(bodyIn(SQL, 'whatsapp_lexy_auto_burst')).toContain('select 50');
  });

  it('the five new tables have RLS on and are revoked from public, anon and authenticated', () => {
    const tables = [...SQL.matchAll(/create table if not exists screening_v2\.(\w+)/g)].map((m) => m[1]!);
    expect(tables.sort()).toEqual(['whatsapp_answers', 'whatsapp_lexy_invites', 'whatsapp_lexy_job_plans',
      'whatsapp_open_questions', 'whatsapp_staff_events']);
    const loop = SQL.slice(SQL.indexOf("foreach t in array array['whatsapp_lexy_invites'"));
    for (const t of tables) expect(loop.slice(0, 300)).toContain(`'${t}'`);
    expect(loop).toContain('enable row level security');
  });

  it('no foreign key onto a phone or Ashby table; the WhatsApp ones cascade', () => {
    const refs = [...SQL.matchAll(/references screening_v2\.(\w+)\(id\) on delete (\w+)/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(new Set(refs)).toEqual(new Set(['whatsapp_threads:cascade']));
  });

  it('constraint swaps are drop-if-exists, add not valid, validate', () => {
    for (const c of ['chk_whatsapp_threads_lane', 'chk_whatsapp_messages_purpose', 'chk_whatsapp_messages_first',
      'chk_whatsapp_control_events_switch', 'chk_whatsapp_control_lexy']) {
      expect(SQL).toContain(`drop constraint if exists ${c};`);
      expect(SQL).toMatch(new RegExp(`add constraint ${c}\\s+check[\\s\\S]*?not valid;`));
      expect(SQL).toContain(`validate constraint ${c};`);
    }
  });
});

describe('privacy: no number, name, Meta id or free text outside the chat and the approved answers', () => {
  const tableSql = (t: string) => {
    const at = SQL.indexOf(`create table if not exists screening_v2.${t} (`);
    return SQL.slice(at, SQL.indexOf('\n);', at));
  };
  it('the new tables keep digests, ids and codes', () => {
    for (const t of ['whatsapp_lexy_invites', 'whatsapp_open_questions', 'whatsapp_staff_events', 'whatsapp_lexy_job_plans']) {
      expect(tableSql(t), t).not.toMatch(/\b(phone|e164|name|body|text|wa_id|wamid|email|question|answer)\b\s+text/);
    }
    // The approved answers are staff text by design, with no link, email or phone number in them.
    expect(tableSql('whatsapp_answers')).toContain('whatsapp_text_has_contact(question)');
    expect(tableSql('whatsapp_answers')).toContain('whatsapp_text_has_contact(answer)');
  });

  it('the control row stores test digests, never numbers', () => {
    expect(SQL).toContain('add column if not exists lexy_test_digests     text[] not null default');
    expect(bodyIn(SQL, 'whatsapp_lexy_test_number')).toContain("p_digest !~ '^[0-9a-f]{64}$'");
  });
});

describe('dark at release', () => {
  it('both Lexy switches default off and the nudge reads one row while auto is off', () => {
    expect(SQL).toContain('add column if not exists lexy_manual_on        boolean not null default false');
    expect(SQL).toContain('add column if not exists lexy_auto_on          boolean not null default false');
    const nudge = bodyIn(SQL, 'whatsapp_lexy_stage_nudge');
    const off = nudge.indexOf("'result', 'off'");
    expect(off).toBeGreaterThan(-1);
    expect(nudge.slice(0, off).match(/\bfrom screening_v2\.\w+/g)).toEqual(['from screening_v2.whatsapp_control']);
  });

  it('nothing is written at apply time but the constraint swaps and the new objects', () => {
    const top = SQL.split(/\ncreate or replace function /)[0]!;
    expect(top).not.toMatch(/\b(insert into|update|delete from)\s+screening_v2\./);
  });
});
