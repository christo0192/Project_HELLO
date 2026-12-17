/**
 * 0218 (cold and warm leads): every function it lifts is 0207's newest declaration byte for byte, apart
 * from hunks marked `-- ▼ 0218` / `-- ▲ 0218`; a `-- was: <line>` inside a hunk is the one line it replaces.
 * Stripping the hunks (restoring each `was:` line) must give 0207's declaration back exactly. Also pinned:
 * no table is altered or locked, no facts column and no facts version bump, every statement that runs a
 * filter predicate binds $35, and the grants.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const read = (file: string): string => readFileSync(path.join(MIGRATIONS, file), 'utf8').replace(/\r\n/g, '\n');
const M0207 = read('0207_candidate_list_groups.sql');
const M0218 = read('0218_candidate_lead_lane.sql');

const LIFTED = [
  'candidate_list_where_sql', 'candidate_list_row_sql', 'candidate_list_rubric_resolve', 'candidate_list_page',
  'candidate_list_facets', 'candidate_list_review_next', 'candidate_dashboard_summary',
];

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`no declaration of ${name}`);
  const end = sql.indexOf('\n$$;\n', start);
  return sql.slice(start, end + 5);
}

/** Drop every 0218 hunk, putting its `was:` line (if any) back in its place. */
function strip(body: string): string {
  const out: string[] = [];
  let inHunk = false;
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t.startsWith('-- ▼ 0218')) {
      if (inHunk) throw new Error('nested 0218 hunk');
      inHunk = true;
    } else if (t.startsWith('-- ▲ 0218')) {
      if (!inHunk) throw new Error('unopened 0218 hunk');
      inHunk = false;
    } else if (!inHunk) {
      out.push(line);
    } else {
      const at = line.indexOf('-- was: ');
      if (at >= 0) out.push(line.slice(at + '-- was: '.length));
    }
  }
  if (inHunk) throw new Error('unclosed 0218 hunk');
  return out.join('\n');
}

describe('0218 lead lanes: the lifted functions', () => {
  it.each(LIFTED)('%s is 0207 byte for byte once the 0218 hunks are stripped', (name) => {
    const lifted = declaration(M0218, name);
    expect(lifted).toContain('-- ▼ 0218');
    expect(strip(lifted)).toBe(declaration(M0207, name));
  });

  it('declares each lifted function once', () => {
    for (const name of LIFTED) expect(M0218.split(`create or replace function screening_v2.${name}(`).length).toBe(2);
  });

  it('page, facets and the walk bind $35 wherever 0207 bound $30..$34', () => {
    for (const name of ['candidate_list_page', 'candidate_list_facets', 'candidate_list_review_next']) {
      const body = declaration(M0218, name);
      const bound = (strip(body).match(/g\.scored_hi;/g) ?? []).length;
      expect(bound).toBeGreaterThan(0);
      // Every execute of 0207 now ends with v_lead, plus the facets' own lane pass.
      expect((body.match(/g\.scored_hi, v_lead;/g) ?? []).length).toBe(bound + (name === 'candidate_list_facets' ? 1 : 0));
      expect(body).toContain("'lead_ready', true");
    }
    expect(declaration(M0218, 'candidate_dashboard_summary')).toContain("'group', 'added', 'scored', 'lead']");
  });
});

describe('0218 lead lanes: shape', () => {
  it('alters, locks and writes no table, adds no facts column and bumps no version', () => {
    expect(M0218).not.toMatch(/\balter table\b|\block table\b|\binsert into\b|\bupdate screening_v2\.|\bcreate (unique )?index\b/i);
    expect(M0218).not.toMatch(/candidate_list_apply_v\d/);
  });

  it('the lane comes from the newest Ashby link, never from an agent', () => {
    const rule = declaration(M0218, 'candidate_lead_lane');
    expect(rule).toContain("l.call_lane = 'cold'");
    expect(rule).toContain('order by l.updated_at desc, l.id asc');
    expect(rule).toContain("'r1_public_booking'");
    expect(rule).toContain("'r1_interview'");
    expect(rule).not.toMatch(/bot_type|role_id/);
  });

  it('grants: the batch read to service_role only; the rule and the filter helper to no API role', () => {
    expect(M0218).toContain('grant execute on function screening_v2.candidate_lead_lanes(uuid[]) to service_role;');
    expect(M0218).toContain('revoke all on function screening_v2.candidate_lead_lane(uuid) from public, anon, authenticated, service_role;');
    expect(M0218).toContain('revoke all on function screening_v2.candidate_list_lead(jsonb) from public, anon, authenticated, service_role;');
    expect(M0218).not.toMatch(/grant execute on function screening_v2\.candidate_lead_lane\(uuid\)/);
  });
});
