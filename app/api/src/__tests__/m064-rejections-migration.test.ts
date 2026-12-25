/**
 * 0252 (M064 part C2, the rejection rule): structural pins.
 *
 * apply_phone_event is the 0195 body BYTE FOR BYTE plus exactly three blocks marked
 * `0252 rejections` (H1: three locals; H2: after the budget block, the rejection test, the close at
 * phone_max_rejections_per_cycle() rejections and the next-day deferral of a first decline; H3: after
 * the attempt update, the mark). Stripping the three blocks gives the 0195 body. The file declares
 * only that function and re-issues 0195's ACL; it changes no table, row, index or trigger.
 *
 * Behaviour runs on real Postgres: app/supabase/tests/m064_reject_assert.sql (inertness against the
 * 0195 body installed under a scratch name, every rejection shape, the same-day deferral through every
 * read and admission path, the caps, the 0246 booking interplay).
 *
 * 0252 is not yet in support/phone-migration.ts's PHONE_MIGRATIONS (the integration package registers
 * it together with the positional tests), so this file reads the migrations directly.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { PHONE_OUTCOME_MIGRATION_REASONS } from '../lib/phone-screening/budget.js';
import { PHONE_PROGRESS_REASON_ALLOWLIST } from '../lib/candidate-phone-progress.js';
import {
  PHONE_ABANDONED_REASON_DISPLAY_KEY,
  VIEWER_VISIBLE_PHONE_REASONS,
} from '../lib/candidate-facts/status-key.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const FILE = '0252_phone_rejections.sql';
const SOURCE = '0195_phone_pre_consent_hangup_cap.sql';
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readMig = (f: string): string => lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
/** SQL with `--` comments removed (no string literal in these bodies contains `--`). */
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim().toLowerCase();

const M0252 = readMig(FILE);
const M0195 = readMig(SOURCE);
const ANCHOR = 'create or replace function screening_v2.apply_phone_event(';

function applyBody(sql: string): string {
  const start = sql.indexOf(ANCHOR);
  const end = sql.indexOf('\n$$;', start);
  if (start === -1 || end === -1) throw new Error('apply_phone_event missing');
  return sql.slice(start, end + 4);
}

const BLOCK = /[ ]*-- ▼ 0252 rejections\n[\s\S]*?-- ▲ 0252 rejections\n/g;
const blocks = (): string[] => applyBody(M0252).match(BLOCK) ?? [];
const hunks = (): string => blocks().join('');

/** The file with every `$$ ... $$` function body cut out: what runs outside the function. */
function outsideBodies(sql: string): string {
  return stripComments(sql).replace(/\$\$[\s\S]*?\$\$/g, '$$ $$');
}

// The three hunks as the design (design-v4 §4.2) gives them, whole lines.
const H1 = [
  '  -- ▼ 0252 rejections',
  '  v_reject                 text;',
  '  v_reject_limit           integer;',
  '  v_rejections             integer;',
  '  -- ▲ 0252 rejections',
  '',
].join('\n');
const H2 = [
  '  -- ▼ 0252 rejections',
  '  v_reject_limit := screening_v2.phone_max_rejections_per_cycle();',
  '  if v_reject_limit > 0',
  '     and v_att.id is not null',
  '     and v_att.requested_by is null',
  "     and v_att.kind in ('initial', 'no_answer_retry')",
  '     and v_att.dial_started_at is not null then',
  "    if v_outcome = 'busy'",
  '       and p_now >= v_att.dial_started_at',
  '       and p_now - v_att.dial_started_at',
  '           <= make_interval(secs => screening_v2.phone_reject_ring_seconds()) then',
  "      v_reject := 'declined';",
  "    elsif v_outcome = 'abandoned_pre_disclosure'",
  "          and p_event_type = 'sip.participant_left'",
  "          and v_att.state in ('answered_unclassified', 'human')",
  '          and v_att.answered_at is not null',
  '          and p_now >= v_att.answered_at',
  '          and p_now - v_att.answered_at',
  '              <= make_interval(secs => screening_v2.phone_reject_talk_seconds()) then',
  "      v_reject := 'early_hangup';",
  '    end if;',
  "    if v_reject is not null and v_new_state in ('awaiting_retry', 'eligible') then",
  '      select count(*)::integer into v_rejections',
  '        from screening_v2.phone_call_attempts a',
  '       where a.engagement_id = v_eng.id',
  '         and a.id <> v_att.id',
  '         and a.rejection is not null;',
  '      if v_rejections + 1 >= v_reject_limit then',
  "        v_new_state := 'abandoned_no_answer';",
  "        v_reason    := 'rejected_twice';",
  '        v_defer_at  := null;',
  "      elsif v_new_state = 'awaiting_retry' then",
  '        v_defer_at  := screening_v2.phone_next_window_open(',
  '                         (screening_v2.phone_ist_date(p_now) + 1)::timestamp',
  "                           at time zone 'Asia/Kolkata');",
  '      end if;',
  '    end if;',
  '  end if;',
  '  -- ▲ 0252 rejections',
  '',
].join('\n');
const H3 = [
  '  -- ▼ 0252 rejections',
  '  if v_reject is not null then',
  '    update screening_v2.phone_call_attempts set rejection = v_reject where id = v_att.id;',
  '  end if;',
  '  -- ▲ 0252 rejections',
  '',
].join('\n');

describe('0252: frame', () => {
  it('is the only migration with its number', () => {
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0252_'))).toEqual([FILE]);
  });

  it('opens with a LOCAL lock_timeout', () => {
    expect(flat(M0252).startsWith("set local lock_timeout = '10s';")).toBe(true);
  });

  it('carries the declaring text of apply_phone_event exactly once, comments included (bodyIn "declared twice")', () => {
    expect(M0252.split(ANCHOR).length - 1).toBe(1);
  });

  it('ends the re-declared body with a newline followed by `$$;` (the extractors cut there)', () => {
    const start = M0252.indexOf(ANCHOR);
    const end = M0252.indexOf('\n$$;', start);
    expect(end).toBeGreaterThan(start);
    expect(M0252.slice(end - 'end;'.length, end + 4)).toBe('end;\n$$;');
    // the only `$$` pair in the file is the body's
    expect(M0252.match(/\$\$/g)).toHaveLength(2);
  });

  it('declares exactly one function, apply_phone_event', () => {
    const declared = [...flat(M0252).matchAll(/create (?:or replace )?function ([a-z0-9_.]+)\s*\(/g)].map((m) => m[1]);
    expect(declared).toEqual(['screening_v2.apply_phone_event']);
  });

  it('changes no table, row, index or trigger outside the function body', () => {
    const code = outsideBodies(M0252).toLowerCase();
    expect(code).not.toMatch(/\b(update|insert|delete|truncate|drop)\b/);
    expect(code).not.toMatch(/\balter table\b|create (unique )?index|create (or replace )?trigger|create table|create view|\bdo \$/);
    expect(code).toContain('revoke all on function screening_v2.apply_phone_event(');
  });

  it('re-issues exactly 0195\'s ACL on apply_phone_event and nothing else outside the body', () => {
    const tail = (sql: string): string => flat(sql.slice(sql.indexOf('\n$$;', sql.indexOf(ANCHOR)) + 4));
    expect(tail(M0252)).toBe(
      'revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) from public, anon, authenticated; ' +
        'grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) to service_role;',
    );
    expect(M0195).toContain(
      'revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz)\n  from public, anon, authenticated;\n' +
        'grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz)\n  to service_role;',
    );
  });

  it('keeps 0195\'s header byte for byte: signature, plpgsql, SECURITY DEFINER, search_path the only SET clause', () => {
    const header = (sql: string): string => {
      const b = applyBody(sql);
      return b.slice(0, b.indexOf('\nas $$\n') + 7);
    };
    expect(header(M0252)).toBe(header(M0195));
    const h = header(M0252).toLowerCase();
    expect(h).toContain('security definer');
    expect(h.match(/^\s*set /gm)).toEqual(['set ']);
    expect(h).toContain('set search_path = pg_catalog, screening_v2');
  });

  it('lifts the NEWEST earlier definition: no migration between 0195 and 0252 declares apply_phone_event', () => {
    const between = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f) && f > SOURCE && f < FILE);
    expect(between.length).toBeGreaterThan(0);
    for (const f of between) expect(readMig(f), f).not.toContain(ANCHOR);
  });

  it('no earlier migration writes rejected_twice or reads the rejection knobs in an event apply', () => {
    for (const f of readdirSync(MIGRATIONS).filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < FILE)) {
      expect(readMig(f), f).not.toContain('rejected_twice');
    }
  });
});

describe('0252 apply_phone_event: the 0195 body plus exactly three marked blocks (AC-D1)', () => {
  it('has three open and three close markers', () => {
    const body = applyBody(M0252);
    expect(body.match(/-- ▼ 0252 rejections/g)).toHaveLength(3);
    expect(body.match(/-- ▲ 0252 rejections/g)).toHaveLength(3);
    expect(blocks()).toHaveLength(3);
  });

  it('stripping the three blocks gives the 0195 body byte for byte', () => {
    expect(applyBody(M0252).replace(BLOCK, '')).toBe(applyBody(M0195));
  });

  it('each block is the design text exactly', () => {
    expect(blocks()).toEqual([H1, H2, H3]);
  });

  it('H1 sits at the end of the declare block, after the 0195 cap local, right before begin', () => {
    const body = applyBody(M0252);
    expect(body).toContain('  -- ▲ 0195 hangup cap\n' + H1 + 'begin\n');
  });

  it('H2 sits right after the budget block and before the epoch bump, after the CASE (§B b)', () => {
    const body = applyBody(M0252);
    expect(body).toContain(
      "                         at time zone 'Asia/Kolkata');\n    end if;\n  end if;\n" +
        H2 +
        "\n  -- #18 bumps the engagement's fencing epoch;",
    );
    const h2 = body.indexOf(H2);
    expect(h2).toBeGreaterThan(body.indexOf('    end case;'));
    expect(h2).toBeGreaterThan(body.indexOf('-- ── from `in_call`'));
    expect(h2).toBeGreaterThan(body.indexOf('  -- ── Apply. Budgets move HERE and nowhere else'));
    // after the ignored / duplicate returns, so an ignored event never reaches it
    expect(h2).toBeGreaterThan(body.indexOf("return jsonb_build_object('status', 'ignored', 'applied', false,"));
  });

  it('H3 sits right after the attempt update and before the window-closed slot', () => {
    const body = applyBody(M0252);
    expect(body).toContain(
      "           lease_owner   = case when v_att_state = 'ended' then null else lease_owner end\n" +
        '     where id = v_att.id;\n  end if;\n' +
        H3 +
        '\n  -- #20: a window-closed reconnect',
    );
    expect(body.indexOf(H3)).toBeLessThan(body.indexOf('  if v_new_state is not null then\n    update screening_v2.phone_engagements'));
  });
});

describe('0252: text rules on the hunks (§B b, §7 general rules, AC-D1)', () => {
  it('read no clock, not even in a comment; p_now is the only clock', () => {
    expect(hunks()).not.toMatch(
      /now\s*\(|current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|localtimestamp|current_date/i,
    );
    expect(hunks()).toContain('p_now');
  });

  it('the whole lifted body (comments included) reads no clock and swallows no error; the header default is before the body', () => {
    const body = applyBody(M0252);
    const inner = body.slice(body.indexOf('\nas $$\n') + 7);
    expect(inner).not.toMatch(/\bnow\s*\(|current_timestamp|clock_timestamp\s*\(|statement_timestamp\s*\(/i);
    expect(body).not.toMatch(/when\s+others/i);
  });

  it('contain no "when others" and no exception block', () => {
    expect(hunks()).not.toMatch(/when\s+others/i);
    expect(hunks()).not.toMatch(/\bexception\b|\braise\b/i);
  });

  it("add no 'status' literal (phone-screening-rpc-contract counts distinct statuses)", () => {
    expect(hunks()).not.toMatch(/'status'/);
    expect(hunks()).not.toMatch(/jsonb_build_object/);
  });

  it("contain no outcome writer (v_outcome := ') and no v_charge (phone-screening-budget looks for writers)", () => {
    expect(hunks()).not.toContain("v_outcome := '");
    expect(hunks()).not.toContain('v_charge');
  });

  it('hard-code no threshold: the ring and talk seconds and the limit come from the knob functions', () => {
    const code = stripComments(hunks());
    expect(code).not.toMatch(/\b(10|13|15|18)\b/);
    expect(code).not.toContain('phone_dial_rules');
    expect(code).toContain('make_interval(secs => screening_v2.phone_reject_ring_seconds())');
    expect(code).toContain('make_interval(secs => screening_v2.phone_reject_talk_seconds())');
    expect(code).toContain('v_reject_limit := screening_v2.phone_max_rejections_per_cycle();');
    expect(code).toContain('if v_rejections + 1 >= v_reject_limit then');
  });

  it('write only the attempt mark: no insert, no delete, one update of phone_call_attempts.rejection', () => {
    const code = stripComments(hunks());
    expect(code).not.toMatch(/\binsert\b|\bdelete\b|suppress|opted_out|audit_events/);
    expect(code.match(/\bupdate\b/g)).toHaveLength(1);
    expect(code).toContain('update screening_v2.phone_call_attempts set rejection = v_reject where id = v_att.id;');
  });

  it('are inert with the limit at 0: everything after the knob read is inside `if v_reject_limit > 0`, H3 needs a mark', () => {
    const h2 = stripComments(blocks()[1]!).trim();
    expect(h2.startsWith('v_reject_limit := screening_v2.phone_max_rejections_per_cycle();\n  if v_reject_limit > 0')).toBe(true);
    expect(h2.endsWith('end if;\n  end if;')).toBe(true);
    // v_reject is assigned only inside that branch
    expect(h2.match(/v_reject := /g)).toHaveLength(2);
    expect(stripComments(blocks()[2]!)).toContain('if v_reject is not null then');
    expect(stripComments(blocks()[0]!)).not.toMatch(/:=/); // declared without defaults: null
  });
});

describe('0252: the rule (design-v4 §4.1)', () => {
  const h2 = (): string => stripComments(blocks()[1]!).replace(/\s+/g, ' ');

  it('counts only cold dials the candidate did not ask for and that carry the dial stamp', () => {
    expect(h2()).toContain('and v_att.requested_by is null');
    expect(h2()).toContain("and v_att.kind in ('initial', 'no_answer_retry')");
    expect(h2()).not.toMatch(/'scheduled'|'reconnect'/);
    expect(h2()).toContain('and v_att.dial_started_at is not null then');
  });

  it('declined: a busy outcome no earlier than the stamp and within the ring threshold', () => {
    expect(h2()).toContain(
      "if v_outcome = 'busy' and p_now >= v_att.dial_started_at and p_now - v_att.dial_started_at <= make_interval(secs => screening_v2.phone_reject_ring_seconds()) then v_reject := 'declined';",
    );
  });

  it('early hang-up: sip.participant_left only, on an answered, unconsented attempt, within the talk threshold', () => {
    expect(h2()).toContain(
      "elsif v_outcome = 'abandoned_pre_disclosure' and p_event_type = 'sip.participant_left' and v_att.state in ('answered_unclassified', 'human') and v_att.answered_at is not null and p_now >= v_att.answered_at and p_now - v_att.answered_at <= make_interval(secs => screening_v2.phone_reject_talk_seconds()) then v_reject := 'early_hangup';",
    );
    expect(h2()).not.toMatch(/sip\.connection_aborted|candidate\.deferred_pre_disclosure/);
  });

  it('changes only a row still going back to awaiting_retry / eligible: a budget or 0195-cap close keeps its reason', () => {
    expect(h2()).toContain("if v_reject is not null and v_new_state in ('awaiting_retry', 'eligible') then");
  });

  it('counts this engagement row only (one cycle), without the current attempt', () => {
    expect(h2()).toContain(
      'select count(*)::integer into v_rejections from screening_v2.phone_call_attempts a where a.engagement_id = v_eng.id and a.id <> v_att.id and a.rejection is not null;',
    );
  });

  it('closes as abandoned_no_answer / rejected_twice keeping next_eligible_at', () => {
    expect(h2()).toContain(
      "v_new_state := 'abandoned_no_answer'; v_reason := 'rejected_twice'; v_defer_at := null;",
    );
  });

  it('defers a first decline to the next IST day opening with the expression the pre-disclosure branch uses', () => {
    const expr =
      "v_defer_at := screening_v2.phone_next_window_open( (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');";
    expect(h2()).toContain("elsif v_new_state = 'awaiting_retry' then " + expr);
    const pre = stripComments(applyBody(M0195)).replace(/\s+/g, ' ');
    expect(pre).toContain("v_new_state := 'eligible'; v_reason := 'abandoned_pre_disclosure'; " + expr);
  });
});

describe('0252: the TS mirrors (design-v4 §4.4)', () => {
  it('rejected_twice is documented for busy and abandoned_pre_disclosure, beside the existing reasons', () => {
    expect(PHONE_OUTCOME_MIGRATION_REASONS.busy).toEqual(['no_answer_budget_exhausted', 'rejected_twice']);
    expect(PHONE_OUTCOME_MIGRATION_REASONS.abandoned_pre_disclosure).toEqual([
      'abandoned_pre_disclosure',
      'pre_consent_hangup_limit',
      'rejected_twice',
    ]);
    expect(M0252).toContain("'rejected_twice'");
  });

  it('rejected_twice is the LAST entry of the progress allowlist', () => {
    expect(PHONE_PROGRESS_REASON_ALLOWLIST[PHONE_PROGRESS_REASON_ALLOWLIST.length - 1]).toBe('rejected_twice');
    expect(PHONE_PROGRESS_REASON_ALLOWLIST.filter((r) => r === 'rejected_twice')).toHaveLength(1);
  });

  it('is not given a display key nor made viewer-visible (generic "not reached" label, no facts-version bump)', () => {
    expect(Object.keys(PHONE_ABANDONED_REASON_DISPLAY_KEY)).not.toContain('rejected_twice');
    expect(VIEWER_VISIBLE_PHONE_REASONS.has('rejected_twice')).toBe(false);
  });
});

describe('0252: the real-Postgres assertion file', () => {
  const assert = lf(readFileSync(path.resolve(here, '../../../supabase/tests/m064_reject_assert.sql'), 'utf8'));
  const code = stripComments(assert);

  it('is one rolled-back transaction with its own fixtures, no canary helper, no halt write', () => {
    expect(code).toMatch(/^\s*\\set ON_ERROR_STOP on\s+begin;/);
    expect(code.trimEnd().endsWith('rollback;')).toBe(true);
    expect(code).not.toContain('_phone_canary');
    expect(code).not.toMatch(/phone_control|set_phone_halt|clear_phone_halt/);
  });

  it('sets the thresholds itself and hard-codes none of the shipped values', () => {
    expect(code).toContain('update screening_v2.phone_dial_rules');
    expect(code).not.toMatch(/\b(13|18)\b/);
  });

  it('installs the 0195 reference by cutting the three blocks and compares the live function with it', () => {
    expect(code).toContain('_m064d.ref_apply_phone_event');
    expect(code).toContain("'S1 reference: three hunks cut'");
  });

  it('holds no real phone number: numbers are built from parts', () => {
    expect(assert).not.toMatch(/\+91[6-9]\d{9}/);
    expect(code).toContain("'+91' || '9' || lpad(");
  });
});
