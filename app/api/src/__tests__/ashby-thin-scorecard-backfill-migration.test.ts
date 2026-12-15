/**
 * Static pins for migration 0204 (request 2A): the read-only list behind the
 * thin-call scorecard backfill. Real Postgres proves the rows it lists and
 * leaves out (app/supabase/tests/ashby_thin_scorecard_backfill_assert.sql via
 * scripts/test-ashby-thin-scorecard-backfill.sh); this file pins its shape so
 * a later edit cannot quietly widen it.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIGRATIONS = resolve(ROOT, 'app/supabase/migrations');
const FILE = '0204_ashby_thin_scorecard_backfill.sql';
const SQL = readFileSync(resolve(MIGRATIONS, FILE), 'utf8');
/** The SQL without comments, one space between tokens, lower case. */
const CODE = SQL.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ').toLowerCase();
const SIGNATURE = 'screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)';

describe('0204: one read-only function and nothing else', () => {
  it('is the only migration numbered 0204', () => {
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0204_'))).toEqual([FILE]);
  });

  it('creates exactly one function, and no table, view, index, trigger, type or policy', () => {
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]))
      .toEqual(['ashby_thin_scorecard_backfill_rows']);
    expect(CODE).not.toMatch(/create (unique )?(table|view|materialized view|index|trigger|type|sequence|policy)\b/);
  });

  it('writes nothing: no insert, update, delete, truncate, alter or drop', () => {
    expect(CODE).not.toMatch(/\binsert into\b|\bupdate screening_v2\.|\bdelete from\b|\btruncate\b|\balter (table|function|view)\b|\bdrop\b/);
    expect(CODE).not.toMatch(/for update|lock table/);
  });

  it('is stable, security definer, search_path pinned, plain SQL', () => {
    expect(CODE).toMatch(/language sql stable security definer set search_path = pg_catalog, screening_v2 as \$\$/);
  });

  it('M9: executable by service_role only (revoked from PUBLIC, anon and authenticated)', () => {
    expect(CODE).toContain(`revoke all on function ${SIGNATURE} from public, anon, authenticated;`);
    expect(CODE).toContain(`grant execute on function ${SIGNATURE} to service_role;`);
    expect([...CODE.matchAll(/grant execute on function/g)]).toHaveLength(1);
  });

  it('lists the thin calls with a verdict and no card, newest assessment per link', () => {
    expect(CODE).toContain("n.grade = 'insufficient'");
    expect(CODE).toContain("n.verdict in ('advance', 'hold', 'reject')");
    expect(CODE).toContain('order by s.link_id, a.created_at desc, a.id desc');
    expect(CODE).toMatch(/not exists \( select 1 from screening_v2\.ashby_operations o where o\.application_link_id = l\.id and o\.operation_type = 'scorecard_write'\)/);
  });

  it('M4/M5: every exclusion is in the list', () => {
    for (const rule of [
      "l.provider = 'ashby'",
      'l.terminal_state is null',
      "l.terminal_reason is distinct from 'subject_erasure'",
      "l.intake_type <> 'r1_public_booking'",
      "m.mapping_kind = 'screening'",
      'm.archived_at is null',
      "m.feedback_form_id = '1c9a92c0-c18f-4bf1-898f-c29e71d7d303'",
      "(m.status = 'enabled' or (coalesce(p_include_paused, false) and m.status = 'paused'))",
      'c.decision_use_blocked_at is null',
      'screening_v2.ashby_erased_application_links e where e.application_link_id = l.id',
      "d.request_type in ('restrict', 'delete')",
      "d.request_status in ('pending', 'in_progress', 'fulfilled')",
    ]) {
      expect(CODE, rule).toContain(rule);
    }
  });

  it('M6: a deterministic order, paused first then oldest, and a bounded limit', () => {
    expect(CODE).toContain("order by (lk.m_status = 'paused') desc, n.scored_at asc, n.link_id asc");
    expect(CODE).toContain('limit least(greatest(coalesce(p_limit, 0), 0), 1000)');
  });

  it('refreshes the evidence_grade column comment, the only other statement, and no longer says "never written to Ashby"', () => {
    expect([...CODE.matchAll(/comment on (\w+) /g)].map((m) => m[1])).toEqual(['function', 'column']);
    expect(CODE).toContain('comment on column screening_v2.assessments.evidence_grade is');
    expect(SQL).toContain('its Summary opening with a "Thin call" line');
    expect(SQL.slice(SQL.indexOf('comment on column'))).not.toMatch(/never written to Ashby/);
  });

  it('returns the two ids the seam needs and four count fields, nothing else', () => {
    expect(CODE).toContain(
      'returns table ( application_link_id uuid, session_id uuid, mapping_status text, recommendation text, in_ai_stage boolean, answered_none boolean )',
    );
  });
});
