/**
 * 0208 (cold / warm call routing) and 0209 (Business impact leaves New Lead leads out): structural
 * pins, asserted against the migration TEXT.
 *
 * 0208 re-declares three live functions from their NEWEST declarations, byte for byte, plus hunks
 * marked `-- ▼ 0208 <tag>` / `-- ▲ 0208 <tag>`: admit_phone_attempt (0199), ensure_ashby_phone_
 * engagement (0130) and phone_due_row_dialable (0186). A line `-- was: <text>` inside a hunk is the
 * one original line that hunk replaces. Stripping every hunk and restoring its `was:` line must give
 * the newest body back exactly: with the hunks inert (both switches off, no pass, no lane agent)
 * the functions are today's. 0209 does the same for v_ashby_application_impact (0144) and
 * impact_application_compute (0190) with one `0209` hunk.
 *
 * Behaviour runs on real Postgres: app/supabase/tests/phone_routing_assert.sql (PGlite locally,
 * after scripts/phone-canary/fixtures.sql), plus every existing phone suite on top of 0208.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

import { functionBody, functionStatuses, PHONE_MIGRATIONS, withoutAskedCall, withoutInboundBlocks } from './support/phone-migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readMigration = (file: string): string => lf(readFileSync(path.join(MIGRATIONS, file), 'utf8'));
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const MACHINE_CLOCK =
  /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b|\blocaltimestamp\b/i;

const ROUTING_FILE = '0208_phone_routing_lanes.sql';
const IMPACT_FILE = '0209_impact_routing_lane.sql';
const ROUTING = readMigration(ROUTING_FILE);
const IMPACT = readMigration(IMPACT_FILE);
const M0199 = readMigration('0199_phone_dial_limit.sql');
const M0130 = readMigration('0130_ashby_phone_parsing_intake.sql');
const M0186 = readMigration('0186_m045_phone_due_read.sql');
const M0144 = readMigration('0144_r1_meet_public_import.sql');
const M0190 = readMigration('0190_impact_application_facts.sql');

/** One declaration of `screening_v2.<name>(`, header to the closing `$$;` (or `$compute$;`). */
function bodyIn(sql: string, name: string, close = '\n$$;\n'): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf(close, start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + close.length);
}

const VIEW_HEAD = 'create or replace view screening_v2.v_ashby_application_impact\n  with (security_invoker = true) as\n';
function viewIn(sql: string): string {
  const start = sql.indexOf(VIEW_HEAD);
  if (start === -1 || sql.indexOf(VIEW_HEAD, start + 1) !== -1) throw new Error('view not declared once');
  const end = sql.indexOf('\nfrom facts f;\n', start);
  return sql.slice(start, end + '\nfrom facts f;\n'.length);
}

/** The revoke / grant statements of one function, whitespace folded. */
function privilegeLines(sql: string, name: string): string[] {
  return [...stripComments(sql).matchAll(/^(revoke|grant) [^;]*;/gm)]
    .map((m) => m[0].replace(/\s+/g, ' '))
    .filter((s) => s.includes(`screening_v2.${name}(`));
}

interface Stripped { residue: string; tags: string[]; hunks: Record<string, string>; wasLines: string[] }

/** Remove every `-- ▼ <mig> tag` … `-- ▲ <mig> tag` hunk, restoring its `-- was: ` lines. */
function stripHunks(body: string, mig: string): Stripped {
  const tags: string[] = [];
  const hunks: Record<string, string> = {};
  const wasLines: string[] = [];
  const re = new RegExp(`^[ \\t]*-- ▼ ${mig} ([^\\n]+)\\n([\\s\\S]*?)^[ \\t]*-- ▲ ${mig} ([^\\n]+)\\n`, 'gm');
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    hunks[open] = inner;
    let restored = '';
    for (const line of inner.split('\n')) {
      const was = /^([ \t]*)-- was: (.*)$/.exec(line);
      if (was) {
        restored += `${was[1]}${was[2]}\n`;
        wasLines.push(was[2]);
      }
    }
    return restored;
  });
  if (new RegExp(`▼ ${mig}|▲ ${mig}`).test(residue)) throw new Error(`unbalanced ${mig} hunk marker`);
  return { residue, tags, hunks, wasLines };
}

const ADMIT = stripHunks(bodyIn(ROUTING, 'admit_phone_attempt'), '0208');
const ENSURE = stripHunks(bodyIn(ROUTING, 'ensure_ashby_phone_engagement'), '0208');
const DUE = stripHunks(bodyIn(ROUTING, 'phone_due_row_dialable'), '0208');

describe('0208 / 0209: frame', () => {
  it('each is the only migration with its number', () => {
    const files = readdirSync(MIGRATIONS);
    expect(files.filter((f) => f.startsWith('0208_'))).toEqual([ROUTING_FILE]);
    expect(files.filter((f) => f.startsWith('0209_'))).toEqual([IMPACT_FILE]);
  });

  it('each sets a LOCAL lock_timeout of 10 s before anything else and ends with a schema reload', () => {
    for (const sql of [ROUTING, IMPACT]) {
      const lines = stripComments(sql).split('\n').map((l) => l.trim()).filter((l) => l !== '');
      expect(lines[0]).toBe("set local lock_timeout = '10s';");
      expect(lines[lines.length - 1]).toBe("notify pgrst, 'reload schema';");
    }
  });

  it('drops nothing, truncates nothing, deletes nothing at apply time; triggers are create or replace', () => {
    for (const sql of [ROUTING, IMPACT]) {
      const code = stripComments(sql);
      const topLevel = code.split(/\$\$/).filter((_s, i) => i % 2 === 0).join('\n');
      expect(code).not.toMatch(/\bdrop\s+(table|view|function|trigger|index|schema|constraint|column)\b/i);
      expect(code).not.toMatch(/\btruncate\b/i);
      expect(topLevel).not.toMatch(/\bdelete\s+from\b/i);
      expect(code).not.toMatch(/create trigger/i);
    }
    expect([...stripComments(ROUTING).matchAll(/create or replace trigger (\w+)/g)].map((m) => m[1]))
      .toEqual(['trg_ashby_links_routing_locked', 'trg_phone_routing_passes_erased']);
    // The only delete in a function body: an erased person's test passes (N6).
    const deletes = [...stripComments(ROUTING).matchAll(/delete from screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(deletes).toEqual(['phone_routing_test_passes']);
    expect(stripComments(bodyIn(ROUTING, 'phone_routing_on_erased_link'))).toContain(
      'delete from screening_v2.phone_routing_test_passes where external_candidate_id = v_ext;');
  });

  it('writes no candidate, phone or Ashby row at apply time: the only top-level write seeds the control row', () => {
    // Top level = outside every $$ … $$ body.
    const topLevel = stripComments(ROUTING).split(/\$\$/).filter((_s, i) => i % 2 === 0).join('\n');
    const writes = [...topLevel.matchAll(/\b(insert\s+into|update|delete\s+from)\s+screening_v2\.(\w+)/gi)]
      .map((m) => `${m[1].toLowerCase().replace(/\s+/g, ' ')} ${m[2]}`);
    expect(writes).toEqual(['insert into phone_routing_control']);
    expect(topLevel).toMatch(/insert into screening_v2\.phone_routing_control \(control_key\) values \('default'\)\s+on conflict \(control_key\) do nothing;/);
  });

  it('new tables: if not exists, RLS on, revoked from public, anon and authenticated', () => {
    const tables = [...ROUTING.matchAll(/create table if not exists screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(tables).toEqual(['phone_routing_control', 'phone_routing_events', 'phone_routing_test_passes']);
    expect(stripComments(ROUTING)).not.toMatch(/create table (?!if not exists)/);
    for (const t of tables) {
      expect(ROUTING).toContain(`alter table screening_v2.${t} enable row level security;`);
      expect(ROUTING).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated;`);
    }
  });

  it('the hot-table columns are nullable with no default and their checks are added NOT VALID, then validated', () => {
    for (const col of ['call_lane', 'routing_block', 'routing_blocked_at', 'cold_role_id', 'warm_role_id']) {
      const line = ROUTING.split('\n').find((l) => l.includes(`add column if not exists ${col} `));
      expect(line, col).toBeDefined();
      expect(line).toMatch(/ null[ ,;]|null references/);
      expect(line).not.toMatch(/\bdefault\b|not null/);
    }
    for (const chk of ['chk_ashby_job_mappings_lane_agents_screening', 'chk_ashby_application_links_call_lane',
      'chk_ashby_application_links_routing_block']) {
      const add = ROUTING.indexOf(`add constraint ${chk}`);
      expect(add, chk).toBeGreaterThan(0);
      expect(ROUTING.slice(add, ROUTING.indexOf(';', add))).toMatch(/not valid$/);
      expect(ROUTING).toContain(`validate constraint ${chk};`);
    }
  });

  it('every function pins its search_path and is service_role only', () => {
    const blocks = ROUTING.split('create or replace function ').slice(1);
    expect(blocks.length).toBe(29);
    for (const block of blocks) {
      const name = /^screening_v2\.(\w+)\(/.exec(block)![1];
      const header = block.slice(0, block.indexOf('\nas $$'));
      expect(header, name).toMatch(/set search_path = pg_catalog, screening_v2/);
      expect(ROUTING, name).toMatch(new RegExp(`revoke all on function screening_v2\\.${name}\\([^)]*\\)\\s+from public, anon, authenticated;`));
      if (name !== 'reject_ashby_link_routing_change' && name !== 'phone_routing_on_erased_link') {
        expect(ROUTING, name).toMatch(new RegExp(`grant execute on function screening_v2\\.${name}\\([^)]*\\)\\s+to service_role;`));
      }
    }
  });

  it('the dial-path functions take the instant as an argument and never read the clock', () => {
    for (const name of ['phone_route_verdict', 'phone_route_admit', 'phone_route_sync_agent', 'phone_route_close',
      'phone_route_block_link', 'phone_route_stage_conflict', 'phone_route_link_lane', 'phone_route_pass_active',
      'phone_routing_agent_ok', 'phone_routing_lane_agent', 'phone_routing_lane_reason',
      'phone_route_conversation_begun', 'phone_routing_new_lead_ids', 'phone_routing_go_live', 'phone_routing_state']) {
      const body = bodyIn(ROUTING, name);
      const code = stripComments(body.slice(body.indexOf('\nas $$')));
      expect(code, name).not.toMatch(MACHINE_CLOCK);
      expect(code, name).not.toMatch(/\bexception\s+when\b/i);
    }
  });
});

describe('0208: admit_phone_attempt is the 0199 body plus two marked hunks', () => {
  it('has exactly the two hunks, in order, and no was: line', () => {
    expect(ADMIT.tags).toEqual(['routing declare', 'routing']);
    expect(ADMIT.wasLines).toEqual([]);
  });

  it('stripping them gives the 0199 body back byte for byte', () => {
    expect(ADMIT.residue).toBe(bodyIn(M0199, 'admit_phone_attempt'));
  });

  it('the declare hunk only declares the one local', () => {
    expect(stripComments(ADMIT.hunks['routing declare']).replace(/\s+/g, ' ').trim()).toBe('v_route jsonb;');
  });

  it('the gate is one call and one return, directly after the halt check and before the 0199 dial limit', () => {
    expect(stripComments(ADMIT.hunks.routing).replace(/\s+/g, ' ').trim()).toBe(
      'v_route := screening_v2.phone_route_admit(v_eng.id, p_kind, p_now); if v_route is not null then return v_route; end if;');
    const body = bodyIn(ROUTING, 'admit_phone_attempt');
    const halt = "  if v_halted_at is not null then\n    return jsonb_build_object('status', 'halted');\n  end if;\n";
    const at = body.indexOf(halt);
    expect(at).toBeGreaterThan(body.indexOf('from screening_v2.phone_control'));
    expect(body.slice(at + halt.length).startsWith('  -- ▼ 0208 routing\n')).toBe(true);
    const close = body.indexOf('  -- ▲ 0208 routing\n') + '  -- ▲ 0208 routing\n'.length;
    expect(body.slice(close).startsWith('  -- ▼ 0199 dial limit\n')).toBe(true);
    // LOCK 1 is still the first statement.
    const begin = body.indexOf('\nbegin\n');
    expect(stripComments(body.slice(begin + 7)).trim().startsWith("perform pg_advisory_xact_lock(hashtext('phone_admission'));")).toBe(true);
  });

  it('adds no status (29, as 0199): the gate returns only existing ones, built in phone_route_admit', () => {
    expect(functionStatuses('admit_phone_attempt').size).toBe(29);
    const route = bodyIn(ROUTING, 'phone_route_admit');
    expect([...route.matchAll(/'status', '([a-z_]+)'/g)].map((m) => m[1]).sort())
      .toEqual(['engagement_terminal', 'mapping_not_enabled']);
    for (const s of ['engagement_terminal', 'mapping_not_enabled']) expect(functionStatuses('admit_phone_attempt').has(s)).toBe(true);
  });

  it('the support extractors read the 0208 admission body (0256 adds one marked block to it)', () => {
    const decl = bodyIn(ROUTING, 'admit_phone_attempt');
    // 0268 (a call the candidate asks for) adds one marked condition to guard B.
    expect(withoutInboundBlocks(withoutAskedCall(functionBody('admit_phone_attempt')))).toBe(decl.slice(0, decl.lastIndexOf('\n$$;\n')));
    // 0212 (one person on a new job) re-declares ensure only, so it sits first and 0208 stays the
    // newest admit body.
    // 0215 (the 1,500-character job description) re-declares get_phone_assessment_state, so it sits first.
    // 0246 (WhatsApp call booking) re-declares schedule_phone_appointment and the appointment source CHECK, so it sits first.
    // 0252 (M064, the rejection rule) re-declares apply_phone_event, so it sits first.
    // 0254 (the opt-out said before consent) re-declares apply_phone_event, so it sits third.
    // 0255 (the put-back of a booked call) re-declares abandon_phone_attempt_infra, so it sits second.
    // 0256 (a candidate calls in) re-declares eight phone bodies plus marked blocks, so it sits first.
    // 0265 and 0266 (a caller's own time) re-declare schedule_phone_appointment and confirm_candidate_voice_callback from
    // 0257 plus marked blocks, so they sit first.
    // 0268 (a call the candidate asks for on WhatsApp) re-declares admit, the due row and the re-screen with marked places, so it sits first.
    // 0269 (no call straight back after a hang-up) re-declares several of these bodies plus marked blocks, so it sits first.
    expect(PHONE_MIGRATIONS[0].name).toBe('0269');
    expect(PHONE_MIGRATIONS[1].name).toBe('0268');
    expect(PHONE_MIGRATIONS[2].name).toBe('0266');
    expect(PHONE_MIGRATIONS[3].name).toBe('0265');
    expect(PHONE_MIGRATIONS[4].name).toBe('0257');
    expect(PHONE_MIGRATIONS[5].name).toBe('0256');
    expect(PHONE_MIGRATIONS[6].name).toBe('0255');
    expect(PHONE_MIGRATIONS[7].name).toBe('0254');
    expect(PHONE_MIGRATIONS[8].name).toBe('0252');
    expect(PHONE_MIGRATIONS[9].name).toBe('0246');
    expect(PHONE_MIGRATIONS[10].name).toBe('0215');
    expect(PHONE_MIGRATIONS[11].name).toBe('0212');
    expect(PHONE_MIGRATIONS[12].name).toBe('0208');
  });

  it('re-issues the 0199 revoke and grant', () => {
    expect(privilegeLines(ROUTING, 'admit_phone_attempt')).toEqual(privilegeLines(M0199, 'admit_phone_attempt'));
  });
});

describe('0208: ensure_ashby_phone_engagement is the 0130 body plus marked hunks', () => {
  it('has exactly these hunks, in order, and one was: line (the mapping role check)', () => {
    expect(ENSURE.tags).toEqual([
      'routing declare', 'routing hand-over', 'routing block', 'role check',
      'role family open', 'role family else', 'cold consent basis',
    ]);
    expect(ENSURE.wasLines).toEqual([
      "if not found or v_map.status <> 'enabled' or v_map.role_id is distinct from v_candidate.role_id then",
    ]);
  });

  it('stripping them (restoring the was: line) gives the 0130 body back byte for byte', () => {
    expect(ENSURE.residue).toBe(bodyIn(M0130, 'ensure_ashby_phone_engagement'));
  });

  it('a legacy link keeps the 0130 role test; any other lane checks the job role family', () => {
    const code = stripComments(ENSURE.hunks['role check']).replace(/\s+/g, ' ').trim();
    expect(code).toContain("case when screening_v2.phone_route_link_lane(v_link.id, p_now) = 'legacy' then v_map.role_id is distinct from v_candidate.role_id");
    expect(code).toContain('array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id]');
  });

  it('the duplicate hold is the 0114 text with no lane column, or before go-live for a Hello Christy link', () => {
    expect(stripComments(ENSURE.hunks['role family open']).replace(/\s+/g, ' ').trim())
      .toBe("if (v_map.cold_role_id is null and v_map.warm_role_id is null) or (v_link.call_lane is distinct from 'cold' and screening_v2.phone_routing_go_live() is null) then");
    const els = stripComments(ENSURE.hunks['role family else']);
    expect(els.trim().startsWith('else')).toBe(true);
    expect(els).toContain("pg_advisory_xact_lock(hashtext('ashby_person_identity'), hashtext(v_lane_role::text))");
    expect(els).toMatch(/order by x/);
  });

  it('the routing block comes before the mapping and role checks (a paused job too)', () => {
    const body = bodyIn(ROUTING, 'ensure_ashby_phone_engagement');
    expect(body.indexOf('-- ▼ 0208 routing block')).toBeLessThan(body.indexOf('from screening_v2.ashby_job_mappings'));
    expect(body.indexOf('-- ▼ 0208 routing block')).toBeGreaterThan(body.indexOf("'application_terminal', 'engagement_id'"));
  });

  it('the routing block returns an existing status and mints no consent', () => {
    const code = stripComments(ENSURE.hunks['routing block']);
    expect([...code.matchAll(/'status', '([a-z_]+)'/g)].map((m) => m[1])).toEqual(['engagement_terminal']);
    expect(code).not.toMatch(/consent_records/);
    const body = bodyIn(ROUTING, 'ensure_ashby_phone_engagement');
    expect(body.indexOf('-- ▼ 0208 routing block')).toBeLessThan(body.indexOf('insert into screening_v2.consent_records'));
  });

  it('the hand-over sits before the identity check and the role check', () => {
    const body = bodyIn(ROUTING, 'ensure_ashby_phone_engagement');
    expect(body.indexOf('-- ▼ 0208 routing hand-over')).toBeLessThan(body.indexOf("'identity_mismatch'"));
    expect(body.indexOf('-- ▼ 0208 routing hand-over')).toBeLessThan(body.indexOf('-- ▼ 0208 role check'));
  });

  it('no hunk reads the machine clock', () => {
    for (const [tag, inner] of Object.entries(ENSURE.hunks)) expect(stripComments(inner), tag).not.toMatch(MACHINE_CLOCK);
  });

  it('the support extractors read the newest ensure body (0212: the 0208 body plus two marked same-job hunks); the 0130 revoke and grant are re-issued', () => {
    const decl = bodyIn(ROUTING, 'ensure_ashby_phone_engagement');
    // 0212 (one person on a new job) re-declares ensure from 0208 plus two `0212 same job` hunks
    // (ashby-tag-new-application-migration.test.ts); stripping them gives this body back. 0256 adds two more
    // marked blocks (m065-inbound-migration.test.ts).
    expect(withoutInboundBlocks(functionBody('ensure_ashby_phone_engagement'))
      .replace(/[ ]*-- ▼ 0212 same job[\s\S]*?-- ▲ 0212 same job\n/g, ''))
      .toBe(decl.slice(0, decl.lastIndexOf('\n$$;\n')));
    expect(privilegeLines(ROUTING, 'ensure_ashby_phone_engagement'))
      .toEqual(privilegeLines(M0130, 'ensure_ashby_phone_engagement'));
  });
});

describe('0208: phone_due_row_dialable is the 0186 body plus one marked hunk', () => {
  it('has exactly the one hunk', () => {
    expect(DUE.tags).toEqual(['routing']);
    expect(DUE.wasLines).toEqual([]);
  });

  it('stripping it gives the 0186 body back byte for byte', () => {
    expect(DUE.residue).toBe(bodyIn(M0186, 'phone_due_row_dialable'));
  });

  it('drops lane refusals only, right after the mapping check', () => {
    expect(stripComments(DUE.hunks.routing).replace(/\s+/g, ' ').trim()).toBe(
      "and screening_v2.phone_route_verdict( e.id, case e.state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled' else 'initial' end, p_now) in ('ok', 'stage_conflict')");
    const body = bodyIn(ROUTING, 'phone_due_row_dialable');
    expect(body.indexOf('-- ▼ 0208 routing')).toBeGreaterThan(body.indexOf("m.status = 'enabled'"));
    expect(body.indexOf('-- ▼ 0208 routing')).toBeLessThan(body.indexOf('ingestion_not_ready is a STARVING refusal'));
  });

  it('re-issues the 0186 revoke and grant', () => {
    expect(privilegeLines(ROUTING, 'phone_due_row_dialable')).toEqual(privilegeLines(M0186, 'phone_due_row_dialable'));
  });
});

describe('0208: the routing rule', () => {
  it('the verdict vocabulary is closed', () => {
    const verdict = stripComments(bodyIn(ROUTING, 'phone_route_verdict'));
    expect([...new Set([...verdict.matchAll(/return '([a-z_]+)';/g)].map((m) => m[1]))].sort())
      .toEqual(['lane_agent_type', 'lane_no_agent', 'lane_off', 'ok', 'stage_conflict']);
  });

  it('a link is legacy unless cold, or Hello Christy is governed (warm ever on, or a warm pass ever armed)', () => {
    const lane = stripComments(bodyIn(ROUTING, 'phone_route_link_lane'));
    expect(lane).toContain("when l.call_lane = 'cold' then 'cold'");
    expect(lane).toContain('c.warm_first_on_at is not null');
    expect(lane).toContain("t.lane = 'warm'");
    expect(lane).toContain('t.armed_at <= p_now');
    expect(lane).toContain("else 'legacy'");
  });

  it('the conflict check is off until go-live and needs both stages, the later entry at or after go-live', () => {
    const c = stripComments(bodyIn(ROUTING, 'phone_route_stage_conflict')).replace(/\s+/g, ' ');
    expect(c).toContain('least(c.cold_first_on_at, c.warm_first_on_at) as go_live');
    expect(c).toContain('where ctl.go_live is not null');
    expect(c).toContain('nl.entered is not null and hc.entered is not null and greatest(nl.entered, hc.entered) >= ctl.go_live');
    expect(c).toContain('i.gone_at is null');
  });

  it('the effective agent is the explicit column, else the job role when it carries the lane type', () => {
    const a = stripComments(bodyIn(ROUTING, 'phone_routing_lane_agent')).replace(/\s+/g, ' ');
    expect(a).toContain("when 'cold' then coalesce(m.cold_role_id, case when r.bot_type = 'cold' then m.role_id end)");
    expect(a).toContain("when 'warm' then coalesce(m.warm_role_id, case when r.bot_type = 'warm' then m.role_id end)");
    const ok = stripComments(bodyIn(ROUTING, 'phone_routing_agent_ok')).replace(/\s+/g, ' ');
    expect(ok).toContain('r.is_active and r.bot_type is not distinct from p_lane');
  });

  it('the hand-over never touches a legacy link, a begun conversation, or a finished row', () => {
    const s = stripComments(bodyIn(ROUTING, 'phone_route_sync_agent')).replace(/\s+/g, ' ');
    expect(s).toContain('v_eng.terminal_at is not null');
    expect(s).toContain('if screening_v2.phone_route_conversation_begun(v_eng.id) then return false;');
    expect(s).toContain('and phone_engagement_id = v_eng.id');
    expect(s).not.toContain('phone_engagement_id is null');
    const begun = stripComments(bodyIn(ROUTING, 'phone_route_conversation_begun')).replace(/\s+/g, ' ');
    expect(begun).toContain("e.session_id is not null or e.state = 'reconnecting'");
    expect(begun).toContain("ap.source = 'candidate_voice'");
    expect(begun).toContain('join screening_v2.phone_session_plans sp on sp.session_id = a.session_id');
    expect(s).toContain("v_lane is distinct from 'cold' and v_lane is distinct from 'warm' then return false");
    expect(s).toContain("status in ('created', 'waiting')");
    expect(s).not.toMatch(/delete|assessments/);
  });
});

describe('0208 / 0209: the production drift check pins the new bodies', () => {
  const drift = lf(readFileSync(path.resolve(here, '../../../../scripts/verify-prod-function-drift.sh'), 'utf8'));
  const lines: Array<[string, string, string]> = [
    [ROUTING, 'admit_phone_attempt(uuid,text,text,integer,timestamptz)', 'phone_route_admit'],
    [ROUTING, 'ensure_ashby_phone_engagement(uuid,timestamptz)', 'phone_route_sync_agent'],
    [ROUTING, 'phone_due_row_dialable(uuid,timestamptz)', 'phone_route_verdict'],
    [ROUTING, 'phone_route_verdict(uuid,text,timestamptz)', 'lane_no_agent'],
    [ROUTING, 'ashby_cold_lanes(timestamptz)', 'new_lead_ids'],
    [IMPACT, 'impact_application_compute(uuid[])', 'call_lane'],
    [IMPACT, 'impact_facts_sources()', 'call_lane'],
  ];

  it.each(lines)('%#: a token only the new body carries', (sql, sig, token) => {
    expect(drift).toContain(`"screening_v2.${sig}|${token}"`);
    const name = sig.slice(0, sig.indexOf('('));
    const close = name === 'impact_application_compute' ? '\n$compute$;\n' : '\n$$;\n';
    expect(stripComments(bodyIn(sql, name, close))).toContain(token);
    const anchor = `create or replace function screening_v2.${name}(`;
    for (const f of readdirSync(MIGRATIONS).filter((x) => x < '0208')) {
      const text = readMigration(f);
      for (let at = text.indexOf(anchor); at !== -1; at = text.indexOf(anchor, at + 1)) {
        const end = text.indexOf(close, at);
        expect(stripComments(text.slice(at, end === -1 ? text.length : end)), f).not.toContain(token);
      }
    }
  }, 30_000);
});

describe('0209: the impact read model leaves cold leads out', () => {
  const HUNK = "and l.call_lane is distinct from 'cold'";

  it('the view is the 0144 view plus the one hunk', () => {
    const v = stripHunks(viewIn(IMPACT), '0209');
    expect(v.tags).toEqual(['routing a New Lead (cold) lead is not an application Christy screens']);
    expect(stripComments(v.hunks[v.tags[0]]).trim()).toBe(HUNK);
    expect(v.residue).toBe(viewIn(M0144));
  });

  it('the compute is the 0190 compute plus the same hunk', () => {
    const c = stripHunks(bodyIn(IMPACT, 'impact_application_compute', '\n$compute$;\n'), '0209');
    expect(c.tags).toEqual(['routing a New Lead (cold) lead is not an application Christy screens']);
    expect(stripComments(c.hunks[c.tags[0]]).trim()).toBe(HUNK);
    expect(c.residue).toBe(bodyIn(M0190, 'impact_application_compute', '\n$compute$;\n'));
  });

  it('impact_facts_sources is the 0190 list with call_lane added to the links\' watched columns', () => {
    const src = stripHunks(bodyIn(IMPACT, 'impact_facts_sources'), '0209');
    expect(src.tags).toEqual(['routing watched']);
    expect(src.wasLines).toHaveLength(1);
    expect(src.residue).toBe(bodyIn(M0190, 'impact_facts_sources'));
    expect(stripComments(src.hunks['routing watched']).trim())
      .toBe("'external_stage_id', 'terminal_reason', 'intake_type', 'call_lane'], true),");
  });

  it('keeps the 0144 grants and the compute stays owner-only', () => {
    expect(IMPACT).toContain('revoke all on screening_v2.v_ashby_application_impact from anon, authenticated, public;');
    expect(IMPACT).toContain('grant select on screening_v2.v_ashby_application_impact to service_role;');
    expect(IMPACT).toContain('revoke all on function screening_v2.impact_application_compute(uuid[]) from public, anon, authenticated, service_role;');
    expect(stripComments(IMPACT)).not.toMatch(/grant execute/);
  });
});
