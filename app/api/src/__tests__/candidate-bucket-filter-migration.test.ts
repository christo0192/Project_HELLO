/**
 * 0227 (a bucket as a Candidates filter): every function it lifts is 0218's newest declaration byte for byte, apart
 * from hunks marked `-- ▼ 0227` / `-- ▲ 0227`; a `-- was: <line>` inside a hunk is the one line it replaces.
 * Stripping the hunks (restoring each `was:` line) must give 0218's declaration back exactly. A 0227 hunk may sit
 * inside a 0218 hunk (the markers of other migrations are left alone). Also pinned: no table is altered or locked,
 * every statement that runs a filter predicate binds $36, the clause is the index-friendly one, the access rule
 * runs as the acting user, nothing but search_path is set on the new function, and the grants.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const read = (file: string): string => readFileSync(path.join(MIGRATIONS, file), 'utf8').replace(/\r\n/g, '\n');
const M0218 = read('0218_candidate_lead_lane.sql');
const M0227 = read('0227_candidate_bucket_filter.sql');

const LIFTED = [
  'candidate_list_where_sql', 'candidate_list_rubric_resolve', 'candidate_list_page',
  'candidate_list_facets', 'candidate_list_review_next', 'candidate_dashboard_summary',
];

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`no declaration of ${name}`);
  const end = sql.indexOf('\n$$;\n', start);
  return sql.slice(start, end + 5);
}

/** Drop every 0227 hunk, putting its `was:` line (if any) back in its place. */
function strip(body: string): string {
  const out: string[] = [];
  let inHunk = false;
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t.startsWith('-- ▼ 0227')) {
      if (inHunk) throw new Error('nested 0227 hunk');
      inHunk = true;
    } else if (t.startsWith('-- ▲ 0227')) {
      if (!inHunk) throw new Error('unopened 0227 hunk');
      inHunk = false;
    } else if (!inHunk) {
      out.push(line);
    } else {
      const at = line.indexOf('-- was: ');
      if (at >= 0) out.push(line.slice(at + '-- was: '.length));
    }
  }
  if (inHunk) throw new Error('unclosed 0227 hunk');
  return out.join('\n');
}

describe('0227 bucket filter: the lifted functions', () => {
  it.each(LIFTED)('%s is 0218 byte for byte once the 0227 hunks are stripped', (name) => {
    const lifted = declaration(M0227, name);
    expect(lifted).toContain('-- ▼ 0227');
    expect(strip(lifted)).toBe(declaration(M0218, name));
  });

  it('declares each lifted function once, and no other list function', () => {
    for (const name of LIFTED) expect(M0227.split(`create or replace function screening_v2.${name}(`).length).toBe(2);
    const declared = [...M0227.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]);
    expect(declared.sort()).toEqual([...LIFTED, 'candidate_list_bucket'].sort());
  });

  it('page, facets and the walk bind $36 (v_bucket) after every v_lead', () => {
    for (const name of ['candidate_list_page', 'candidate_list_facets', 'candidate_list_review_next']) {
      const was = declaration(M0218, name);
      const now = declaration(M0227, name);
      const bound = (was.match(/g\.scored_hi, v_lead;/g) ?? []).length;
      expect(bound, name).toBeGreaterThan(0);
      expect((now.match(/g\.scored_hi, v_lead, v_bucket;/g) ?? []).length, name).toBe(bound);
      expect(now).toContain('v_bucket uuid := screening_v2.candidate_list_bucket(p_query);');
      expect(now).toContain("'bucket_ready', true");
    }
  });

  it('a bucket forces the read over the facts (the cube holds no bucket), and the facets count scope from the facts', () => {
    for (const name of ['candidate_list_page', 'candidate_list_facets', 'candidate_list_review_next']) {
      expect(declaration(M0227, name)).toMatch(/or v_bucket is not null/);
    }
  });

  it('the filter clause is one index-friendly array lookup, with no sublink under OR, and the cube never sees a bucket', () => {
    const where = declaration(M0227, 'candidate_list_where_sql');
    expect(where).toContain("'bucket' = any(s)");
    expect(where).toContain('f.candidate_id = any (array(select screening_v2.candidate_bucket_member_ids($36::uuid)))');
    expect(where).toContain("'($36::uuid is null)'");
    expect(where).not.toMatch(/\bin \(select screening_v2\.candidate_bucket_member_ids/);
  });

  it('every filter that skips the lane or the date also skips the bucket where it must (rubric resolver, dashboard)', () => {
    expect(declaration(M0227, 'candidate_list_rubric_resolve')).toContain("'bucket'");
    expect(declaration(M0227, 'candidate_dashboard_summary')).toMatch(/'lead', 'bucket'\]/);
    expect(declaration(M0227, 'candidate_dashboard_summary')).toContain('null::uuid');
  });
});

describe('0227 bucket filter: the access rule and shape', () => {
  it('candidate_list_bucket asks the access rule as the acting user and fails closed', () => {
    const rule = declaration(M0227, 'candidate_list_bucket');
    expect(rule).toContain('screening_v2.candidate_bucket_access(');
    expect(rule).toContain("p_query->>'bucket_user'");
    expect(rule).toContain('00000000-0000-0000-0000-000000000000');
    expect(rule).toContain("errcode = '22023'");
    expect(rule).toMatch(/set search_path = pg_catalog\n/);
    expect(rule).not.toMatch(/set (timezone|statement_timeout|work_mem|role)\b/i);
  });

  it('alters, locks and writes no table, adds no index or column, and bumps no facts version', () => {
    expect(M0227).not.toMatch(/\balter table\b|\block table\b|\binsert into\b|\bupdate screening_v2\.|\bcreate (unique )?index\b/i);
    expect(M0227).not.toMatch(/candidate_list_apply_v\d/);
    expect(M0227).toContain("set local lock_timeout = '10s';");
  });

  it('every function it declares sets search_path, and nothing is set but search_path and timezone', () => {
    const sets = [...M0227.matchAll(/^\s*set ([a-z_.]+)\s*(?:=|to)/gim)].map((m) => m[1]!.toLowerCase());
    for (const s of sets) expect(['local', 'search_path', 'timezone'], s).toContain(s);
  });

  it('grants: the four reads to service_role only; the filter helper and the builders to no API role', () => {
    for (const fn of ['candidate_list_page(jsonb, integer, integer, uuid, uuid)', 'candidate_list_facets(jsonb)',
      'candidate_list_review_next(jsonb, uuid)', 'candidate_dashboard_summary(jsonb)']) {
      expect(M0227).toContain(`grant execute on function screening_v2.${fn} to service_role;`);
    }
    expect(M0227).toContain('revoke all on function screening_v2.candidate_list_bucket(jsonb) from public, anon, authenticated, service_role;');
    expect(M0227).not.toMatch(/grant execute on function screening_v2\.candidate_list_bucket/);
    expect(M0227).toContain('notify pgrst');
  });
});
