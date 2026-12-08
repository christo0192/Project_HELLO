/**
 * 0167 (the opening interest check): structural pins.
 *
 * apply_phone_event is the 0114 body BYTE FOR BYTE plus exactly the two blocks
 * marked `0167`; the session terminal-reason CHECK is 0042's plus
 * 'not_interested'; roles.interest_check defaults to false.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { MIGRATION_0114, MIGRATION_0167, functionBody } from './support/phone-migration.js';

const M0042 = readFileSync(
  fileURLToPath(new URL('../../../supabase/migrations/0042_phone_screening.sql', import.meta.url)), 'utf8');

function body(sql: string): string {
  const start = sql.indexOf('create or replace function screening_v2.apply_phone_event(');
  const end = sql.indexOf('$$;', start);
  if (start === -1 || end === -1) throw new Error('apply_phone_event missing');
  return sql.slice(start, end + 3);
}

function without0167(sql: string): string {
  return sql.replace(/[ ]*-- ▼ 0167 not interested[\s\S]*?-- ▲ 0167 not interested\n/g, '');
}

describe('0167 apply_phone_event', () => {
  it('is the 0114 body plus exactly the two marked blocks', () => {
    const lifted = body(MIGRATION_0167);
    expect(lifted.match(/-- ▼ 0167 not interested/g)).toHaveLength(2);
    expect(without0167(lifted)).toBe(body(MIGRATION_0114));
  });

  it('is the body the extractors resolve', () => {
    expect(functionBody('apply_phone_event')).toContain("p_event_type = 'candidate.not_interested'");
  });

  it('cancels this engagement only: declined attempt, own reason, no suppression, session not_interested', () => {
    const blocks = body(MIGRATION_0167).match(/-- ▼ 0167 not interested[\s\S]*?-- ▲ 0167 not interested/g)!;
    expect(blocks[0]).toContain("when v_eng.state = 'in_call' and p_event_type = 'candidate.not_interested' then");
    expect(blocks[0]).toContain("v_new_state := 'cancelled'; v_att_state := 'ended'; v_outcome := 'declined';");
    expect(blocks[0]).toContain("v_reason := 'candidate_not_interested';");
    expect(blocks[1]).toContain("terminal_reason = 'not_interested'");
    const code = blocks.join('\n').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(code).not.toMatch(/suppress|opted_out|v_charge/);
  });
});

describe('0167 session terminal-reason CHECK and the roles column', () => {
  it("re-declares 0042's CHECK with only 'not_interested' added", () => {
    const grab = (sql: string) => {
      const s = sql.indexOf('alter table screening_v2.call_sessions\n  drop constraint if exists chk_call_sessions_terminal_reason;');
      const e = sql.indexOf('validate constraint chk_call_sessions_terminal_reason;', s);
      return sql.slice(s, e);
    };
    const added = grab(MIGRATION_0167);
    expect(added).toContain("'not_interested'");
    const back = added.replace(
      "        'candidate_opt_out', 'wrong_number',\n        -- 0167: the candidate said no to the opening interest question.\n        'not_interested'\n",
      "        'candidate_opt_out', 'wrong_number'\n");
    expect(back).toBe(grab(M0042));
  });

  it('adds roles.interest_check, default false (off for every existing agent)', () => {
    expect(MIGRATION_0167).toContain(
      'alter table screening_v2.roles add column if not exists interest_check boolean not null default false;');
  });
});

describe('A7: not interested is final for this engagement only', () => {
  const live = functionBody('apply_phone_event');
  it('no retry sweep, day roll or prereq event can move a cancelled engagement', () => {
    for (const event of ['day.rolled', 'retry.same_day_due', 'prereq.satisfied']) {
      const branch = live.match(new RegExp(`when v_eng\.state = '([a-z_]+)' and p_event_type = '${event.replace('.', '\.')}'`));
      expect(branch, event).not.toBeNull();
      expect(branch![1], event).not.toBe('cancelled');
    }
  });

  it('cancelled is terminal in the transition trigger (no redial, no callback)', () => {
    // apply_phone_event stamps terminal_at for a cancelled engagement ...
    expect(live).toMatch(/terminal_at\s+= case\s+when v_new_state in \('completed','abandoned_no_answer',\s+'opted_out','wrong_number','failed','cancelled'\)/);
    // ... and the trigger refuses any change to a row with terminal_at set.
    const trigger = functionBody('enforce_phone_engagement_transition');
    expect(trigger).toContain('if old.terminal_at is not null and new is distinct from old then');
  });

  it('writes no line suppression: only opted_out / wrong_number do', () => {
    expect(live).toContain("if v_new_state in ('opted_out','wrong_number') then");
  });
});

// 0167 (owner decision 2): the Christy tag lane's fourth title.
const M0134 = readFileSync(
  fileURLToPath(new URL('../../../supabase/migrations/0134_ashby_recommendation_tags.sql', import.meta.url)), 'utf8');

function fn(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  const end = sql.indexOf('$$;', start);
  if (start === -1 || end === -1) throw new Error(`${name} missing`);
  return sql.slice(start, end + 3);
}

describe('0167 Christy: Not interested tag', () => {
  it('ashby_candidate_tag_verdict is the 0134 body plus exactly three marked blocks', () => {
    const lifted = fn(MIGRATION_0167, 'ashby_candidate_tag_verdict');
    expect(lifted.match(/-- ▼ 0167 not interested tag/g)).toHaveLength(3);
    const back = lifted.replace(/[ ]*-- ▼ 0167 not interested tag[\s\S]*?-- ▲ 0167 not interested tag\n\n?/g, '');
    expect(back).toBe(fn(M0134, 'ashby_candidate_tag_verdict'));
  });

  it("returns not_interested with no result, or when the no is newer than the newest result", () => {
    const blocks = fn(MIGRATION_0167, 'ashby_candidate_tag_verdict')
      .match(/-- ▼ 0167 not interested tag[\s\S]*?-- ▲ 0167 not interested tag/g)!;
    expect(blocks[1]).toContain("'status', 'not_interested'");
    expect(blocks[2]).toContain('v_declined > v_assessment.created_at');
    expect(blocks[2]).toContain("'status', 'not_interested'");
  });

  it('the newest engagement on the links decides, and only cancelled / candidate_not_interested counts', () => {
    const helper = fn(MIGRATION_0167, 'ashby_links_not_interested_at');
    expect(helper).toContain("e.state = 'cancelled' and e.state_reason = 'candidate_not_interested'");
    expect(helper).toContain('order by e.created_at desc, e.id desc');
    expect(helper).toContain('limit 1');
  });

  it('the enqueue is idempotent per engagement and refuses terminal links and inactive mappings', () => {
    const enqueue = fn(MIGRATION_0167, 'enqueue_ashby_not_interested_tag');
    expect(enqueue).toContain("':not_interested:' || v_eng.id::text");
    expect(enqueue).toContain("'recommendation_tag'");
    expect(enqueue).toContain("'blocked_terminal'");
    expect(enqueue).toContain("'mapping_inactive'");
    expect(enqueue).toContain("'not_not_interested'");
    for (const name of ['ashby_links_not_interested_at(uuid[])', 'enqueue_ashby_not_interested_tag(uuid, uuid, timestamptz)',
      'ashby_candidate_tag_verdict(uuid, text)']) {
      expect(MIGRATION_0167).toContain(`revoke all on function screening_v2.${name}\n  from public, anon, authenticated;`);
      expect(MIGRATION_0167).toContain(`grant execute on function screening_v2.${name}\n  to service_role;`);
    }
  });
});

describe('0167 the callback leg (decision 5)', () => {
  it('true only for a scheduled newest attempt whose newest fulfilled appointment the candidate asked for', () => {
    const f = fn(MIGRATION_0167, 'phone_session_callback_leg');
    expect(f).toContain('order by a.admitted_at desc, a.attempt_seq desc');
    expect(f).toContain(") = 'scheduled'");
    expect(f).toContain("p.status = 'fulfilled'");
    expect(f).toContain(") = 'candidate_voice'");
    expect(f).toContain('stable');
    expect(f).toMatch(/coalesce\(\([\s\S]*\), false\)/);
    expect(MIGRATION_0167).toContain('grant execute on function screening_v2.phone_session_callback_leg(uuid)\n  to service_role;');
  });
});
