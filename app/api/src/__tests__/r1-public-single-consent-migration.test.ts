/**
 * 0163: the one consent checkbox of the public booking pages (owner 2026-12-07). Read from the
 * migration text; the behaviour is proven on real Postgres by
 * app/supabase/tests/r1_public_single_consent_assert.sql (CI only). These pin the contract:
 *
 *   1. one number, after 0162, a short lock timeout first; nothing outside a function body writes,
 *      creates or drops a table, column, index, trigger or row, and no notice release is added;
 *   2. the two 0143 functions are re-declared with the SAME signatures and their bodies are 0143's
 *      verbatim except the lines marked `-- 0163` and the one proof line split for the marked line
 *      after it;
 *   3. the marked lines do exactly the documented things, in both functions;
 *   4. the two internal helpers: invoker rights, pinned search_path, no API role (as 0143's helpers); the grants
 *      and comments re-stated; the comment on interview_round_consents.proof explains both forms.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0163_r1_public_single_consent.sql';
const read = (file: string) => readFileSync(path.join(migrations, file), 'utf8').replace(/\r\n/g, '\n');
const SQL = read(FILE);
const OLD = read('0143_r1_meet_public_bookings.sql');
const CREATE = 'r1_meet_create_round_from_public';
const RECONSENT = 'r1_meet_public_reconsent';

function functionText(code: string, name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const end = code.indexOf('\n$$;', start);
  expect(end, name).toBeGreaterThan(start);
  return code.slice(start, end + 4);
}

/** The text outside every $$ ... $$ body, comments removed. */
function outsideBodies(code: string): string {
  return code.split('$$').filter((_, i) => i % 2 === 0).join('\n').replace(/^\s*--.*$/gm, '');
}

const SPLIT_OLD = "            'india_location_confirmed', true),\n";
const SPLIT_NEW = "            'india_location_confirmed', true)\n";

/** 0163's body with the marked lines removed and the one split line joined again. */
function unmarked(text: string): string {
  const kept = text.split('\n').filter((line) => !line.includes('-- 0163')).join('\n');
  expect(kept.split(SPLIT_NEW).length - 1).toBe(1);
  return kept.replace(SPLIT_NEW, SPLIT_OLD);
}

describe('0163 shape', () => {
  it('is the only 0163 migration, right after 0162, with a short lock timeout first', () => {
    const files = readdirSync(migrations).filter((f) => /^\d{4}_/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0163_'))).toEqual([FILE]);
    expect(files[files.indexOf(FILE) - 1]).toBe('0162_funnel_job_rollup.sql');
    const code = outsideBodies(SQL);
    expect(code.indexOf("set local lock_timeout = '10s';")).toBeGreaterThan(-1);
    expect(code.indexOf("set local lock_timeout = '10s';")).toBeLessThan(code.indexOf('create or replace function'));
  });

  it('changes no table, column, index, trigger, row or notice release outside the function bodies', () => {
    const code = outsideBodies(SQL);
    expect(code).not.toMatch(/\b(alter|create|drop)\s+(table|index|trigger|view|schema|type|policy)\b/i);
    expect(code).not.toMatch(/\binsert\s+into\b|\bupdate\s+screening_v2\.|\bdelete\s+from\b|\btruncate\b/i);
    expect(code).not.toMatch(/interview_round_consent_templates/);
    expect(code).not.toMatch(/\bdrop\b/i);
    const created = [...code.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]);
    expect(created).toEqual(['r1_meet_public_agreement_ok', 'r1_meet_public_agreement_covers', CREATE, RECONSENT]);
  });
});

describe('the two 0143 functions', () => {
  it.each([CREATE, RECONSENT])('%s keeps its exact 0143 signature and header', (name) => {
    const head = (text: string) => text.slice(0, text.indexOf('as $$'));
    expect(head(functionText(SQL, name))).toBe(head(functionText(OLD, name)));
  });

  it.each([CREATE, RECONSENT])('%s is the 0143 body verbatim except the marked lines and the one split', (name) => {
    expect(unmarked(functionText(SQL, name))).toBe(functionText(OLD, name));
  });

  it('marks exactly the documented lines: 17 in the create (two notice checks), 13 in the re-consent', () => {
    const marked = (name: string) => functionText(SQL, name).split('\n').filter((line) => line.includes('-- 0163'));
    expect(marked(CREATE)).toHaveLength(17);
    expect(marked(RECONSENT)).toHaveLength(13);
  });

  it.each([CREATE, RECONSENT])('%s: the marked lines read the agreement apart, check it, and add it to the proof only when sent', (name) => {
    const body = functionText(SQL, name);
    const marked = body.split('\n').filter((line) => line.includes('-- 0163')).join('\n');
    expect(marked).toContain('v_agreement jsonb;');
    expect(marked).toContain("v_agreement := p_consent -> 'agreement';");
    expect(marked).toContain("if jsonb_typeof(p_consent) = 'object' then p_consent := p_consent - 'agreement'; end if;");
    expect(marked).toContain('v_consent_ok := screening_v2.r1_meet_public_agreement_ok(v_agreement);');
    expect(marked).toContain('and not screening_v2.r1_meet_public_agreement_covers(v_agreement, v_template.required_consents) then');
    expect(marked).toContain("return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');");
    expect(marked).toContain("|| case when v_agreement is null then '{}'::jsonb else jsonb_build_object('agreement', v_agreement) end,");
    // The agreement is removed BEFORE the unchanged closed-shape check, and checked before its verdict.
    expect(body.indexOf("p_consent := p_consent - 'agreement'")).toBeLessThan(body.indexOf("where k.key not in ('template_version', 'consents', 'in_india',"));
    expect(body.indexOf('r1_meet_public_agreement_ok(v_agreement)')).toBeLessThan(body.indexOf('  if not v_consent_ok then'));
    // Every check of the items against the notice comes right after a consent_incomplete check.
    const covers = [...body.matchAll(/r1_meet_public_agreement_covers/g)].length;
    expect(covers).toBe(name === CREATE ? 2 : 1);
  });
});

describe('the helpers, grants and comments', () => {
  it.each(['r1_meet_public_agreement_ok', 'r1_meet_public_agreement_covers'])('%s: invoker, immutable, pinned search_path, executable by no API role (as 0143 helpers)', (name) => {
    const text = functionText(SQL, name);
    const head = text.slice(0, text.indexOf('as $$'));
    expect(head).toMatch(/\bimmutable\b/);
    expect(head).toMatch(/\bsecurity invoker\b/);
    expect(head).toMatch(/set search_path = pg_catalog\n/);
    const sig = name === 'r1_meet_public_agreement_ok' ? '(jsonb)' : '(jsonb, jsonb)';
    expect(SQL).toContain(`revoke all on function screening_v2.${name}${sig}\n  from public, anon, authenticated, service_role;`);
    expect(SQL).not.toContain(`grant execute on function screening_v2.${name}`);
  });

  it('the agreement shape is closed: exactly the five keys and the two item keys, with the API bounds', () => {
    const ok = functionText(SQL, 'r1_meet_public_agreement_ok');
    expect(ok).toContain("k.key not in ('form', 'version', 'id', 'text', 'items')");
    expect(ok).toContain("p_agreement ->> 'form' <> 'single_checkbox'");
    expect(ok).toContain("char_length(p_agreement ->> 'version') not between 1 and 64");
    expect(ok).toContain("p_agreement ->> 'id' !~ '^[a-f0-9]{64}$'");
    expect(ok).toContain("char_length(p_agreement ->> 'text') not between 1 and 500");
    expect(ok).toContain("jsonb_array_length(p_agreement -> 'items') not between 1 and 8");
    expect(ok).toContain("k.key not in ('type', 'label')");
    expect(ok).toContain("char_length(e.item ->> 'label') not between 1 and 400");
  });

  it.each([
    [CREATE, '(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz)'],
    [RECONSENT, '(text, jsonb, timestamptz)'],
  ])('%s: the 0143 grants re-stated, and the comment names proof.agreement', (name, sig) => {
    expect(SQL).toContain(`revoke all on function screening_v2.${name}${sig}\n  from public, anon, authenticated;`);
    expect(SQL).toContain(`grant execute on function screening_v2.${name}${sig}\n  to service_role;`);
    const comment = SQL.slice(SQL.indexOf(`comment on function screening_v2.${name}${sig} is`));
    expect(comment.slice(0, comment.indexOf("';"))).toContain('proof.agreement');
  });

  it('comments interview_round_consents.proof with both forms', () => {
    const at = SQL.indexOf('comment on column screening_v2.interview_round_consents.proof is');
    expect(at).toBeGreaterThan(-1);
    const comment = SQL.slice(at, SQL.indexOf("';", at));
    expect(comment).toContain('single-checkbox form (0163)');
    expect(comment).toContain('without agreement was given on the five-box form');
  });
});
