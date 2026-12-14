/**
 * 0195 (the cap on pre-consent hang-ups in a row): structural pins.
 *
 * apply_phone_event is the 0168 body BYTE FOR BYTE plus exactly the two blocks
 * marked `0195` (one declare line and the cap inside the pre-disclosure
 * branch). The file declares only that function and the constant
 * phone_max_pre_consent_hangups(), and changes no table, row, index or
 * trigger. The behaviour runs on real Postgres:
 * app/supabase/tests/phone_hangup_cap_assert.sql (supabase-ci job
 * phone-hangup-cap-test, scripts/test-phone-hangup-cap.sh).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { MIGRATION_0168, MIGRATION_0195, functionBody } from './support/phone-migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const FILE = '0195_phone_pre_consent_hangup_cap.sql';
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readRepo = (rel: string): string => lf(readFileSync(path.resolve(here, rel), 'utf8'));
/** SQL with `--` comments removed (no string literal in this file contains `--`). */
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim().toLowerCase();

const M0168 = lf(MIGRATION_0168);
const M0195 = lf(MIGRATION_0195);

function applyBody(sql: string): string {
  const start = sql.indexOf('create or replace function screening_v2.apply_phone_event(');
  const end = sql.indexOf('\n$$;', start);
  if (start === -1 || end === -1) throw new Error('apply_phone_event missing');
  return sql.slice(start, end + 4);
}

const BLOCK = /[ ]*-- ▼ 0195 hangup cap\n[\s\S]*?-- ▲ 0195 hangup cap\n/g;
const blocks = (): string[] => applyBody(M0195).match(BLOCK) ?? [];

/** The file with every `$$ ... $$` function body cut out: what runs outside the functions. */
function outsideBodies(sql: string): string {
  return stripComments(sql).replace(/\$\$[\s\S]*?\$\$/g, '$$ $$');
}

describe('0195: frame', () => {
  it('is the only migration with its number', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => f.startsWith('0195_'));
    expect(files).toEqual([FILE]);
  });

  it('opens with a LOCAL lock_timeout', () => {
    expect(flat(M0195).startsWith("set local lock_timeout = '10s';")).toBe(true);
  });

  it('declares exactly the constant and apply_phone_event, in that order', () => {
    const declared = [...flat(M0195).matchAll(/create (?:or replace )?function screening_v2\.([a-z0-9_]+)\s*\(/g)]
      .map((m) => m[1]);
    expect(declared).toEqual(['phone_max_pre_consent_hangups', 'apply_phone_event']);
  });

  it('changes no table, row, index or trigger outside the two function bodies', () => {
    const code = outsideBodies(M0195).toLowerCase();
    expect(code).not.toMatch(/\b(update|insert|delete|truncate|drop)\b/);
    expect(code).not.toMatch(/\balter table\b|create (unique )?index|create (or replace )?trigger|create table|create view|\bdo \$/);
    // Control: the cut kept the statements that do run outside the bodies.
    expect(code).toContain('revoke all on function screening_v2.apply_phone_event(');
    expect(code).toContain('grant execute on function screening_v2.phone_max_pre_consent_hangups() to service_role;');
  });
});

describe('0195: the constant', () => {
  it('returns 3, IMMUTABLE, pinned search_path, not security definer', () => {
    expect(flat(M0195)).toContain(
      "create or replace function screening_v2.phone_max_pre_consent_hangups() returns integer language sql immutable set search_path to 'pg_catalog' as $$ select 3 $$;",
    );
    const decl = M0195.slice(
      M0195.indexOf('create or replace function screening_v2.phone_max_pre_consent_hangups()'),
      M0195.indexOf('create or replace function screening_v2.apply_phone_event('),
    );
    expect(decl.toLowerCase()).not.toContain('security definer');
  });

  it('is revoked from browser roles and executable by service_role only', () => {
    const code = flat(M0195);
    expect(code).toContain(
      'revoke all on function screening_v2.phone_max_pre_consent_hangups() from public, anon, authenticated;',
    );
    expect(code).not.toMatch(/grant [^;]*phone_max_pre_consent_hangups[^;]* to (public|anon|authenticated)/);
  });

  it('no earlier migration declares it', () => {
    for (const f of readdirSync(MIGRATIONS).filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < FILE)) {
      const sql = lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
      expect(sql, f).not.toContain('phone_max_pre_consent_hangups');
      expect(sql, f).not.toContain('pre_consent_hangup_limit');
    }
  });
});

describe('0195 apply_phone_event', () => {
  it('is the 0168 body plus exactly the two marked blocks', () => {
    const lifted = applyBody(M0195);
    expect(lifted.match(/-- ▼ 0195 hangup cap/g)).toHaveLength(2);
    expect(lifted.match(/-- ▲ 0195 hangup cap/g)).toHaveLength(2);
    expect(lifted.replace(BLOCK, '')).toBe(applyBody(M0168));
  });

  it('is the body the extractors resolve', () => {
    expect(functionBody('apply_phone_event')).toContain("v_reason    := 'pre_consent_hangup_limit'");
  });

  it('declares one integer local and nothing else in the first block', () => {
    const code = stripComments(blocks()[0]!).trim();
    expect(code).toBe('v_hangup_limit           integer;');
  });

  it('sits at the end of the pre-disclosure branch, after the eligible / next-day assignments', () => {
    const lifted = applyBody(M0195);
    const branch = lifted.indexOf("v_att_state := 'ended'; v_outcome := 'abandoned_pre_disclosure';");
    const cap = lifted.indexOf('        -- ▼ 0195 hangup cap');
    const next = lifted.indexOf('-- ── from `in_call`');
    expect(branch).toBeGreaterThan(-1);
    expect(cap).toBeGreaterThan(branch);
    expect(next).toBeGreaterThan(cap);
    const before = lifted.slice(branch, cap);
    expect(before).toContain("v_new_state := 'eligible'; v_reason := 'abandoned_pre_disclosure';");
    expect(before).toContain('v_defer_at  := screening_v2.phone_next_window_open(');
  });

  describe('the cap block', () => {
    const cap = (): string => stripComments(blocks()[1]!);

    it('fires on a hang-up only, never on the "call me later" deferral', () => {
      expect(cap()).toContain("if p_event_type in ('sip.participant_left','sip.connection_aborted')");
      expect(cap()).not.toContain("p_event_type = 'candidate.deferred_pre_disclosure'");
    });

    it('reads the limit from the constant; null or non-positive is no cap', () => {
      expect(cap()).toContain('v_hangup_limit := screening_v2.phone_max_pre_consent_hangups();');
      expect(cap()).toContain('and v_hangup_limit > 0');
      expect(cap()).toContain(') + 1 >= v_hangup_limit then');
    });

    it('closes as abandoned_no_answer / pre_consent_hangup_limit with no next-day deferral', () => {
      const code = cap();
      expect(code).toContain("v_new_state := 'abandoned_no_answer';");
      expect(code).toContain("v_reason    := 'pre_consent_hangup_limit';");
      expect(code).toContain('v_defer_at  := null;');
    });

    it('charges nothing, suppresses nothing, writes nothing', () => {
      expect(cap()).not.toMatch(/v_charge|suppress|opted_out|\binsert\b|\bupdate\b|\bdelete\b/);
    });

    it('reads only this engagement row, without the current attempt', () => {
      expect(cap()).toContain('where a.engagement_id = v_eng.id');
      expect(cap()).toContain('and a.id <> v_att.id');
    });

    it('classifies prior attempts in the reviewed order (M1: an answered abandoned leg ends the run)', () => {
      const code = cap().replace(/\s+/g, ' ');
      const order = [
        "when a.state = 'abandoned' and a.answered_at is null and a.classified_at is null then 'skip'",
        "when a.state = 'abandoned' then 'end'",
        "when a.outcome_class in ('no_answer','busy','voicemail','provider_error') then 'skip'",
        "when a.outcome_class in ('cancelled','consent_failed') and a.answered_at is null and a.classified_at is null then 'skip'",
        "when a.outcome_class = 'abandoned_pre_disclosure'",
        "else 'end'",
      ];
      let at = -1;
      for (const arm of order) {
        const i = code.indexOf(arm, at + 1);
        expect(i, arm).toBeGreaterThan(at);
        at = i;
      }
    });

    it('counts a pre-disclosure attempt only when its applied event is a hang-up and no deferral applied', () => {
      const code = cap().replace(/\s+/g, ' ');
      expect(code).toContain(
        "and exists ( select 1 from screening_v2.phone_call_events ev where ev.attempt_id = a.id and ev.applied and ev.event_type in ('sip.participant_left', 'sip.connection_aborted'))",
      );
      expect(code).toContain(
        "and not exists ( select 1 from screening_v2.phone_call_events ev where ev.attempt_id = a.id and ev.applied and ev.event_type = 'candidate.deferred_pre_disclosure')",
      );
    });

    it('counts only the hang-ups after the newest run-ending attempt', () => {
      const code = cap().replace(/\s+/g, ' ');
      expect(code).toContain(
        "where cls = 'count' and attempt_seq > coalesce((select max(p.attempt_seq) from prior p where p.cls = 'end'), 0)",
      );
    });
  });

  it('re-issues the 0168 ACL on apply_phone_event', () => {
    const tail = flat(M0195.slice(M0195.indexOf('\n$$;', M0195.indexOf('function screening_v2.apply_phone_event('))));
    expect(tail).toContain(
      'revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) from public, anon, authenticated;',
    );
    expect(tail).toContain(
      'grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) to service_role;',
    );
  });
});

describe('0195: production is checked against it', () => {
  const drift = readRepo('../../../../scripts/verify-prod-function-drift.sh');

  it('the deploy drift check names the constant value and the new reason in apply_phone_event', () => {
    expect(drift).toContain('"screening_v2.phone_max_pre_consent_hangups()|select 3"');
    expect(drift).toContain(
      '"screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)|pre_consent_hangup_limit"',
    );
  });

  it('the apply_phone_event token is in the 0195 body and in no earlier body', () => {
    expect(applyBody(M0195)).toContain('pre_consent_hangup_limit');
    expect(applyBody(M0168)).not.toContain('pre_consent_hangup_limit');
  });

  it('the real-Postgres assert file probes both drift lines and runs in CI', () => {
    const assert = readRepo('../../../supabase/tests/phone_hangup_cap_assert.sql');
    expect(assert).toContain('screening_v2.phone_max_pre_consent_hangups()');
    expect(assert).toContain("'screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure");
    const script = readRepo('../../../../scripts/test-phone-hangup-cap.sh');
    expect(script).toContain('app/supabase/tests/phone_hangup_cap_assert.sql');
    const workflow = readRepo('../../../../.github/workflows/supabase-ci.yml');
    expect(workflow).toContain('bash scripts/test-phone-hangup-cap.sh');
  });
});
