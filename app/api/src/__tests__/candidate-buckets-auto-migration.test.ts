/**
 * 0228 (buckets that fill themselves): every 0225 function it lifts is 0225's declaration byte for byte, apart from
 * hunks marked `-- ▼ 0228` / `-- ▲ 0228`; a `-- was: <line>` inside a hunk is a line the hunk replaces. Stripping the
 * hunks must give 0225's declaration back exactly. Also pinned: the rule's keys are the list query's own filter keys
 * (lib/candidate-list-query.ts) minus the scope, the search and the resolved dates, plus `added` / `scored`; the id
 * reader binds the page's 35 values in the page's order plus two; no function carries a SET clause other than
 * search_path; no overload of the member readers; nothing deleted or rewritten; the grants.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RULE_DATE_KEYS } from '../lib/bucket-rule.js';
import { buildCandidateListQuery, NO_CANDIDATE_FILTERS } from '../lib/candidate-list-query.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const read = (file: string): string => readFileSync(path.join(MIGRATIONS, file), 'utf8').replace(/\r\n/g, '\n');
const M0225 = read('0225_candidate_buckets.sql');
const M0228 = read('0228_candidate_buckets_auto.sql');
const M0218 = read('0218_candidate_lead_lane.sql');

const LIFTED = [
  'candidate_bucket_card', 'candidate_bucket_list', 'candidate_bucket_open', 'candidate_bucket_create',
  'candidate_bucket_edit_members', 'candidate_bucket_move', 'candidate_bucket_thread', 'candidate_bucket_post',
  'candidate_bucket_for_candidate', 'candidate_bucket_unread_count', 'candidate_bucket_notifications',
];
const NEW = [
  'candidate_bucket_rule_days', 'candidate_bucket_rule_clean', 'candidate_bucket_form_encode', 'candidate_bucket_rule_params',
  'candidate_bucket_owner_role', 'candidate_bucket_rule_eval', 'candidate_bucket_rule_query', 'candidate_list_ids',
  'candidate_bucket_matches',
];
/** The two trigger functions: invoker (they are never called, and read at most the bucket's kind). */
const TRIGGERS = ['enforce_candidate_bucket_kind_fixed', 'enforce_candidate_bucket_member_picked'];

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`no declaration of ${name}`);
  const end = sql.indexOf('\n$$;\n', start);
  return sql.slice(start, end + 5);
}

/** Drop every 0228 hunk, putting its `was:` lines back in their place. */
function strip(body: string): string {
  const out: string[] = [];
  let inHunk = false;
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t.startsWith('-- ▼ 0228')) {
      if (inHunk) throw new Error('nested 0228 hunk');
      inHunk = true;
    } else if (t.startsWith('-- ▲ 0228')) {
      if (!inHunk) throw new Error('unopened 0228 hunk');
      inHunk = false;
    } else if (!inHunk) {
      out.push(line);
    } else {
      const at = line.indexOf('-- was: ');
      if (at >= 0) out.push(line.slice(at + '-- was: '.length));
    }
  }
  if (inHunk) throw new Error('unclosed 0228 hunk');
  return out.join('\n');
}

describe('0228: the lifted 0225 functions', () => {
  it.each(LIFTED)('%s is 0225 byte for byte once the 0228 hunks are stripped', (name) => {
    const lifted = declaration(M0228, name);
    expect(lifted).toContain('-- ▼ 0228');
    expect(strip(lifted)).toBe(declaration(M0225, name));
  });

  it('declares each function once, and drops only the old five-argument create, right before the new one', () => {
    for (const name of [...LIFTED, ...NEW]) expect(M0228.split(`create or replace function screening_v2.${name}(`).length, name).toBe(2);
    expect(M0228.match(/\bdrop function\b[^;]*;/gi)).toEqual(['drop function if exists screening_v2.candidate_bucket_create(uuid, text, text, uuid[], uuid);']);
    expect(M0228.indexOf('drop function if exists')).toBeLessThan(M0228.indexOf('create or replace function screening_v2.candidate_bucket_create('));
    expect(declaration(M0228, 'candidate_bucket_create')).toContain('p_rule jsonb default null, p_rule_params text default null)');
  });

  it('adds no overload of the member readers (0227 calls the one-argument member_ids)', () => {
    expect(M0228).not.toMatch(/function screening_v2\.candidate_bucket_(member_ids|is_member)\(/);
  });

  it('every refusal of an automatic bucket comes after the not_found checks', () => {
    for (const name of ['candidate_bucket_edit_members', 'candidate_bucket_move']) {
      const body = declaration(M0228, name);
      expect(body.indexOf("'auto_bucket'"), name).toBeGreaterThan(body.lastIndexOf("'not_found'"));
    }
  });
});

describe('0228: the rule', () => {
  it('takes exactly the list query\'s filter keys, minus the scope and search, with added / scored for the four dates', () => {
    const query = buildCandidateListQuery({ id: 'x', appRole: 'admin' }, NO_CANDIDATE_FILTERS, { sort: null, dir: 'desc' });
    // bucket / bucket_user (0227): a bucket is never part of a rule, and the acting user is the API's.
    const notRule = new Set(['owner_id', 'staff', 'with_phone', 'terms', 'phone_terms', 'whole_phone', 'order',
      'added_from', 'added_to', 'scored_from', 'scored_to', 'bucket', 'bucket_user']);
    const expected = [...Object.keys(query).filter((k) => !notRule.has(k)), ...RULE_DATE_KEYS].sort();
    const m = /v_keys constant text\[\] := array\[([^\]]+)\]/.exec(declaration(M0228, 'candidate_bucket_rule_clean'));
    expect(m).not.toBeNull();
    const sqlKeys = [...m![1]!.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
    expect(sqlKeys).toEqual(expected);
    expect(sqlKeys).not.toContain('bucket');
  });

  it('builds the list query with every key the list reads, the page order with no sort, and no phone or search', () => {
    const body = declaration(M0228, 'candidate_bucket_rule_eval');
    const query = buildCandidateListQuery({ id: 'x', appRole: 'admin' }, NO_CANDIDATE_FILTERS, { sort: null, dir: 'desc' });
    // Every key but 0227's bucket filter, which an automatic bucket never sets (candidate_list_ids refuses it).
    for (const k of Object.keys(query).filter((x) => x !== 'bucket' && x !== 'bucket_user')) expect(body, k).toContain(`'${k}',`);
    expect(body).not.toMatch(/'bucket(_user)?',/);
    expect(body).toContain("'with_phone', false");
    expect(body).toContain("'terms', '[]'::jsonb");
    expect(body).toContain("then 'arrivals_in_place' else 'default' end");
    expect(body).toContain("(now() at time zone 'Asia/Kolkata')::date");
  });
});

describe('0228: candidate_list_ids', () => {
  const body = declaration(M0228, 'candidate_list_ids');
  it('binds the page\'s values in the page\'s order ($17 and $25 = the cap, no anchor), then $36 null and $37 the id list', () => {
    const using = (s: string) => {
      const plain = s.slice(s.indexOf('using ') + 6).split('\n').map((l) => l.replace(/--.*$/, '')).join(' ');
      return plain.slice(0, plain.indexOf(';')).split(',').map((x) => x.trim().replace(/\s+/g, ' '));
    };
    const mine = using(body.slice(body.indexOf('return query execute')));
    expect(mine).toHaveLength(37);
    const pageBody = declaration(M0218, 'candidate_list_page');
    const page = using(pageBody.slice(pageBody.indexOf('execute screening_v2.candidate_list_rows_sql(')));
    expect(page).toHaveLength(35);
    expect(mine.slice(0, 16)).toEqual(page.slice(0, 16));
    expect(mine.slice(16, 25)).toEqual(['p_cap', '0', 'null::boolean', 'null::numeric', 'null::timestamptz', 'null::timestamptz', 'null::uuid', 'null::uuid', 'p_cap']);
    expect(page.slice(16, 25)).toEqual(['p_limit + 1', 'p_offset', 'a.in_flight_shell', 'a.latest_score', 'a.waiting_since', 'a.created_at', 'a.candidate_id', 'null::uuid', 'p_limit']);
    expect(mine.slice(25, 35)).toEqual(page.slice(25, 35));
    expect(mine.slice(35)).toEqual(['null::uuid', 'p_only']);
  });
  it('skips and refuses a bucket filter, caps at 50,000, and uses the list\'s own builders', () => {
    expect(body).toContain("candidate_list_where_sql('facts', array['bucket'], v_terms, p.with_phone)");
    expect(body).toContain("candidate_list_ids_bucket");
    expect(body).toContain('p_cap < 1 or p_cap > 50000');
    for (const fn of ['candidate_list_order_sql(p.sort_order, false)', "candidate_list_from_sql('facts', v_terms > 0)", 'candidate_list_rubric_resolve', 'candidate_list_groups', 'candidate_list_ta', 'candidate_list_lead']) {
      expect(body, fn).toContain(fn);
    }
    expect(body).not.toMatch(/security definer/);
  });
});

describe('0228: shape and posture', () => {
  it('is forward-only and additive, with the lock timeout first', () => {
    expect(M0228.split('\n').find((l) => l.trim() !== '' && !l.startsWith('--'))).toBe("set local lock_timeout = '10s';");
    expect(M0228).not.toMatch(/\bdrop (table|column|index|trigger|constraint)\b|\btruncate\b|\balter table [^;]* drop\b/i);
    expect(M0228).toContain('add column if not exists rule_params text null');
    // No delete or update other than 0225's own (kept byte for byte in the lifted functions above).
    const outside = LIFTED.reduce((s, name) => s.replace(declaration(M0228, name), ''), M0228);
    expect(outside).not.toMatch(/\bdelete from\b|\bupdate screening_v2\.\w+ \w+ set\b|\binsert into\b/i);
  });

  it('no function carries a SET clause other than search_path (a custom SET fails at release)', () => {
    const sets = M0228.split('\n').filter((l) => /^\s*set\s/i.test(l));
    expect(sets.filter((l) => l !== 'set search_path = pg_catalog, screening_v2')).toEqual(["set local lock_timeout = '10s';"]);
    for (const name of [...LIFTED, ...NEW, ...TRIGGERS]) expect(declaration(M0228, name), name).toContain('set search_path = pg_catalog, screening_v2\n');
  });

  it('every bucket function is security definer; the id reader is the owner\'s only', () => {
    for (const name of [...LIFTED, ...NEW.filter((n) => n !== 'candidate_list_ids')]) expect(declaration(M0228, name), name).toContain('\nsecurity definer\n');
    expect(M0228).toContain("execute format('revoke all on function %s from public, anon, authenticated', f.sig);");
    expect(M0228).toContain("execute format('grant execute on function %s to service_role', f.sig);");
    expect(M0228).toContain('revoke all on function screening_v2.candidate_list_ids(jsonb, integer, uuid[]) from public, anon, authenticated, service_role;');
  });

  it('keeps kind, rule and rule_params as created, and ties them with one check', () => {
    expect(M0228).toContain("raise exception 'candidate_bucket_kind_fixed'");
    expect(M0228).toContain('before update on screening_v2.candidate_buckets');
    expect(M0228).toMatch(/kind = 'picked' and rule is null and rule_params is null/);
  });

  it('the trigger functions are invoker, outside the bucket-function prefix, and no API role\'s', () => {
    for (const name of TRIGGERS) {
      const body = declaration(M0228, name);
      expect(body, name).toContain('\nsecurity invoker\n');
      expect(body, name).not.toContain('security definer');
      expect(M0228).toContain(`revoke all on function screening_v2.${name}() from public, anon, authenticated;`);
    }
    expect(M0228).not.toContain('function screening_v2.candidate_bucket_kind_guard');
  });

  it('refuses member rows on an automatic bucket at the table, and a nil bucket id', () => {
    expect(M0228).toContain('before insert or update of bucket_id on screening_v2.candidate_bucket_members');
    expect(declaration(M0228, 'enforce_candidate_bucket_member_picked')).toContain("b.kind = 'auto'");
    expect(M0228).toContain("check (id <> '00000000-0000-0000-0000-000000000000'::uuid) not valid;");
    expect(M0228).toContain('alter table screening_v2.candidate_buckets validate constraint chk_candidate_buckets_id_not_nil;');
  });

  it('stores the address it writes from the cleaned rule, never p_rule_params as sent', () => {
    const create = declaration(M0228, 'candidate_bucket_create');
    expect(create).toContain('screening_v2.candidate_bucket_rule_params(v_rule)');
    expect(create).not.toMatch(/else p_rule_params end/);
  });

  it('opens an automatic bucket with ONE id read (total and rows from it), never the list page', () => {
    const open = declaration(M0228, 'candidate_bucket_open');
    expect(open).not.toContain('candidate_list_page');
    expect(open.match(/candidate_list_ids\(/g)).toHaveLength(1);
    expect(open).toContain("candidate_list_ids(v_eval->'query', 50000, null)");
    expect(open).toContain("'total_capped', case when v_kind = 'auto' then v_total >= 50000 end");
  });
});
