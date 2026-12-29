/**
 * 0254 (the opt-out said before consent): structural pins.
 *
 * apply_phone_event is the 0252 body BYTE FOR BYTE plus exactly four blocks marked `0254 opt-out`
 * (H1: one local; H2: in the CASE right after 0114 C1-e, a `dialing` internal candidate.opt_out on an
 * answered attempt is applied with the in-call #24 result whether or not the session is
 * consented-live; H3: after the ledger insert, the safety net that writes the do-not-call row for an
 * answered opt-out no branch applied; H4: in the tail, the cancel of the engagement's live
 * appointments after an H2 opt-out). Stripping the four blocks gives the 0252 body. The file declares
 * only that function and re-issues 0252's ACL; it changes no table, row, index or trigger.
 *
 * Behaviour runs on real Postgres: app/supabase/tests/phone_optout_pre_consent_assert.sql (the bug,
 * the 0252 reference installed under a scratch name, the consented and in-call opt-outs equal to it,
 * the safety net and its exclusions, no rejection or hang-up counted, later dials refused, the
 * appointment cancel).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { PHONE_MIGRATIONS, functionBody } from './support/phone-migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const FILE = '0254_phone_opt_out_before_consent.sql';
const SOURCE = '0252_phone_rejections.sql';
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readMig = (f: string): string => lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
/** SQL with `--` comments removed (no string literal in these bodies contains `--`). */
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim().toLowerCase();

const M0254 = readMig(FILE);
const M0252 = readMig(SOURCE);
const ANCHOR = 'create or replace function screening_v2.apply_phone_event(';

function applyBody(sql: string): string {
  const start = sql.indexOf(ANCHOR);
  const end = sql.indexOf('\n$$;', start);
  if (start === -1 || end === -1) throw new Error('apply_phone_event missing');
  return sql.slice(start, end + 4);
}

const BLOCK = /[ ]*-- ▼ 0254 opt-out\n[\s\S]*?-- ▲ 0254 opt-out\n/g;
const blocks = (): string[] => applyBody(M0254).match(BLOCK) ?? [];
const hunks = (): string => blocks().join('');
const code = (i: number): string => stripComments(blocks()[i]!).replace(/\s+/g, ' ').trim();

/** The file with every `$$ ... $$` function body cut out: what runs outside the function. */
function outsideBodies(sql: string): string {
  return stripComments(sql).replace(/\$\$[\s\S]*?\$\$/g, '$$ $$');
}

describe('0254: frame', () => {
  it('is the only migration with its number', () => {
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0254_'))).toEqual([FILE]);
  });

  it('opens with a LOCAL lock_timeout of 5s', () => {
    expect(flat(M0254).startsWith("set local lock_timeout = '5s';")).toBe(true);
  });

  it('carries the declaring text of apply_phone_event exactly once and ends it with `end;\\n$$;`', () => {
    expect(M0254.split(ANCHOR).length - 1).toBe(1);
    const end = M0254.indexOf('\n$$;', M0254.indexOf(ANCHOR));
    expect(M0254.slice(end - 'end;'.length, end + 4)).toBe('end;\n$$;');
    expect(M0254.match(/\$\$/g)).toHaveLength(2);
  });

  it('declares exactly one function and changes no table, row, index or trigger outside its body', () => {
    const declared = [...flat(M0254).matchAll(/create (?:or replace )?function ([a-z0-9_.]+)\s*\(/g)].map((m) => m[1]);
    expect(declared).toEqual(['screening_v2.apply_phone_event']);
    const outside = outsideBodies(M0254).toLowerCase();
    expect(outside).not.toMatch(/\b(update|insert|delete|truncate|drop)\b/);
    expect(outside).not.toMatch(/\balter table\b|create (unique )?index|create (or replace )?trigger|create table|create view|\bdo \$/);
  });

  it("re-issues exactly 0252's ACL and nothing else after the body", () => {
    const tail = (sql: string): string => flat(sql.slice(sql.indexOf('\n$$;', sql.indexOf(ANCHOR)) + 4));
    expect(tail(M0254)).toBe(tail(M0252));
    expect(tail(M0254)).toBe(
      'revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) from public, anon, authenticated; ' +
        'grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) to service_role;',
    );
  });

  it("keeps 0252's header byte for byte: search_path is the only SET clause (the migration role is no superuser)", () => {
    const header = (sql: string): string => {
      const b = applyBody(sql);
      return b.slice(0, b.indexOf('\nas $$\n') + 7);
    };
    expect(header(M0254)).toBe(header(M0252));
    expect(header(M0254).toLowerCase().match(/^\s*set /gm)).toEqual(['set ']);
  });

  it('lifts the NEWEST earlier definition: no migration between 0252 and 0254 declares apply_phone_event', () => {
    const between = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f) && f > SOURCE && f < FILE);
    for (const f of between) expect(readMig(f), f).not.toContain(ANCHOR);
  });

  it('is registered before 0252 (only 0268, 0266, 0265, 0257, 0256 and 0255 sit before it); the apply_phone_event of 0256 is this body plus marked blocks', () => {
    // 0256 (a candidate calls in) re-declares apply_phone_event from here (m065-inbound-migration.test.ts).
    // 0265 and 0266 (a caller's own time) re-declare schedule_phone_appointment and confirm_candidate_voice_callback from
    // 0257 plus marked blocks, so they sit first.
    // 0268 (a call the candidate asks for on WhatsApp) re-declares admit, the due row and the re-screen with marked places, so it sits first.
    // 0269 (no call straight back after a hang-up) re-declares several of these bodies plus marked blocks, so it sits first.
    expect(PHONE_MIGRATIONS[0]!.name).toBe('0269');
    expect(PHONE_MIGRATIONS[1]!.name).toBe('0268');
    expect(PHONE_MIGRATIONS[2]!.name).toBe('0266');
    expect(PHONE_MIGRATIONS[3]!.name).toBe('0265');
    expect(PHONE_MIGRATIONS[4]!.name).toBe('0257');
    expect(PHONE_MIGRATIONS[5]!.name).toBe('0256');
    expect(PHONE_MIGRATIONS[6]!.name).toBe('0255');
    expect(PHONE_MIGRATIONS[7]!.name).toBe('0254');
    expect(PHONE_MIGRATIONS[8]!.name).toBe('0252');
    expect(functionBody('apply_phone_event')).toContain('v_optout_pre_consent');
  });
});

describe('0254 apply_phone_event: the 0252 body plus exactly four marked blocks', () => {
  it('has four open and four close markers', () => {
    const body = applyBody(M0254);
    expect(body.match(/-- ▼ 0254 opt-out/g)).toHaveLength(4);
    expect(body.match(/-- ▲ 0254 opt-out/g)).toHaveLength(4);
    expect(blocks()).toHaveLength(4);
  });

  it('stripping the four blocks gives the 0252 body byte for byte', () => {
    expect(applyBody(M0254).replace(BLOCK, '')).toBe(applyBody(M0252));
  });

  it('H1 sits after the 0252 locals, right before begin, and defaults to false', () => {
    expect(applyBody(M0254)).toContain('  -- ▲ 0252 rejections\n' + blocks()[0] + 'begin\n');
    expect(code(0)).toBe('v_optout_pre_consent boolean := false;');
  });

  it('H2 follows the 0114 C1-e block and precedes the 0043 pre-disclosure branch', () => {
    const body = applyBody(M0254);
    expect(body).toContain('      -- ▲ 0114 C1-e\n' + blocks()[1]);
    expect(body.indexOf(blocks()[1]!)).toBeLessThan(body.indexOf('-- ── from `dialing`, ANSWERED but PRE-DISCLOSURE (0043 / P3-1)'));
  });

  it('H3 follows the ledger insert and precedes the duplicate read-back and the ignored return', () => {
    const body = applyBody(M0254);
    expect(body).toContain('  on conflict do nothing\n  returning id into v_row_id;\n' + blocks()[2] + '\n  if v_row_id is null then');
    expect(body.indexOf(blocks()[2]!)).toBeLessThan(
      body.indexOf("return jsonb_build_object('status', 'ignored', 'applied', false,"),
    );
  });

  it('H4 follows the C7 appointment cancel and precedes the session statements (the pinned lock order)', () => {
    const body = applyBody(M0254);
    expect(body).toContain("       and source = 'system_deferral';\n  end if;\n" + blocks()[3] + '\n  -- call_sessions is LAST');
    expect(body.indexOf(blocks()[3]!)).toBeLessThan(body.indexOf('  if v_detach_session then'));
  });
});

describe('0254: what the hunks do', () => {
  it('H2: the C1-e gate without the consented-live condition, and the in-call #24 result', () => {
    expect(code(1)).toBe(
      "when v_eng.state = 'dialing' and p_event_type = 'candidate.opt_out' and p_source = 'internal' " +
        "and v_att.state in ('answered_unclassified','human') then " +
        "v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out'; " +
        "v_reason := 'candidate_opt_out'; v_optout_pre_consent := true;",
    );
    // the same result the in_call #24 branch writes
    const inCall = stripComments(applyBody(M0252)).replace(/\s+/g, ' ');
    expect(inCall).toContain(
      "when v_eng.state = 'in_call' and p_event_type = 'candidate.opt_out' then v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out'; v_reason := 'candidate_opt_out';",
    );
    expect(code(1)).not.toContain('v_charge');
  });

  it('H3: internal, answered attempt of this engagement, unapplied (stale included), epoch not ahead, held back only by the candidate\'s own later booking', () => {
    const h3 = code(2);
    expect(h3.startsWith(
      "if (v_ignored in ('unexpected_event','terminal','stale_epoch') or (v_ignored is null and v_row_id is null)) and p_event_type = 'candidate.opt_out' and p_source = 'internal' " +
        'and v_att.id is not null and v_att.engagement_id = v_eng.id ' +
        "and (v_att.answered_at is not null or v_att.state in ('answered_unclassified','human')) " +
        "and v_att.state is distinct from 'machine' and v_att.outcome_class is distinct from 'voicemail' " +
        'and (p_epoch is null or p_epoch <= v_eng.epoch) ' +
        'and not (v_att.ended_at is not null ' +
        'and exists ( select 1 from screening_v2.phone_appointments ap where ap.engagement_id = v_eng.id ' +
        "and ap.status in ('scheduled','confirmed') and ap.source in ('candidate_voice','candidate_whatsapp') " +
        'and ap.created_at > v_att.ended_at)) then',
    )).toBe(true);
    // one rule for every ignored reason: no shape of its own for a stale epoch or a window-closed drop
    expect(h3.match(/stale_epoch/g)).toHaveLength(1);
    expect(h3).not.toMatch(/window_closed|state_reason|system_deferral|hr_manual/);
    expect(h3).not.toMatch(/unknown_attempt/);
  });

  it("H3 writes the live block's suppression values, idempotently, and audits only a row it added", () => {
    const h3 = code(2);
    expect(h3).toContain(
      "insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at) values (v_eng.candidate_id, v_digest, 'candidate_opt_out', 'candidate', p_now) on conflict (phone_sha256) do nothing; if found then insert into screening_v2.audit_events",
    );
    const live = stripComments(applyBody(M0252)).replace(/\s+/g, ' ');
    // the live block writes the same row for an opted_out engagement
    expect(live).toContain(
      "values (v_eng.candidate_id, v_digest, case when v_new_state = 'opted_out' then 'candidate_opt_out' else 'wrong_number' end, 'candidate', p_now) on conflict (phone_sha256) do nothing;",
    );
    // it moves neither the engagement nor the attempt, and writes no ledger row
    expect(h3).not.toMatch(/update screening_v2\.(phone_engagements|phone_call_attempts)|phone_call_events/);
    expect(h3.match(/\binsert\b/g)).toHaveLength(2);
  });

  it('H4: every live slot of the engagement, only after an H2 opt-out, status-only', () => {
    expect(code(3)).toBe(
      "if v_optout_pre_consent then update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'engagement_cancelled', version = version + 1, updated_at = p_now where engagement_id = v_eng.id and status in ('scheduled','confirmed'); end if;",
    );
  });

  it('the hunks read no clock, swallow no error and add no status literal', () => {
    expect(hunks()).not.toMatch(
      /now\s*\(|current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|localtimestamp|current_date/i,
    );
    expect(hunks()).not.toMatch(/when\s+others|\bexception\b|\braise\b/i);
    expect(hunks()).not.toMatch(/'status'/);
    expect(hunks()).not.toMatch(/scorecard|stage_move|ashby_operations|pg_advisory/i);
  });
});

describe('0254: the real-Postgres assertion file', () => {
  const assert = lf(readFileSync(path.resolve(here, '../../../supabase/tests/phone_optout_pre_consent_assert.sql'), 'utf8'));
  const sql = stripComments(assert);

  it('is one rolled-back transaction with its own fixtures and no halt write', () => {
    expect(sql).toMatch(/^\s*\\set ON_ERROR_STOP on\s+begin;/);
    expect(sql.trimEnd().endsWith('rollback;')).toBe(true);
    expect(sql).not.toMatch(/_phone_canary|phone_control|set_phone_halt|clear_phone_halt/);
  });

  it('installs the 0252 reference by cutting the four blocks and reproduces the bug on it', () => {
    expect(sql).toContain('_po.ref_apply_phone_event');
    expect(sql).toContain("'R four blocks cut', v_n = 4");
    expect(sql).toContain("'R 0252 reference: unexpected_event, no row'");
  });

  it('runs in CI from supabase-test.sh', () => {
    const suite = readFileSync(path.resolve(here, '../../../../scripts/supabase-test.sh'), 'utf8');
    expect(suite).toContain('< app/supabase/tests/phone_optout_pre_consent_assert.sql');
  });

  it('holds no real phone number: numbers are built from parts', () => {
    expect(assert).not.toMatch(/\+91[6-9]\d{9}/);
    expect(sql).toContain("'+91' || '9' || lpad(");
  });
});
