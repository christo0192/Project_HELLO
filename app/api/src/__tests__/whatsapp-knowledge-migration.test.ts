/**
 * 0238 Bot knowledge (M057, release 1): the migration text.
 *
 * 0238 adds four tables and the whatsapp_knowledge_* functions and re-declares NO earlier function: the chat
 * claims, the settle path, the apply actions and whatsapp_open_question_add stay exactly as they are, so with
 * no live item every bot input is what it is today. The behaviour on rows is proven by
 * app/supabase/tests/whatsapp_knowledge_assert.sql (scripts/test-whatsapp-knowledge.sh), with the five
 * earlier WhatsApp assert files run on the same chain.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const FILE = '0238_whatsapp_bot_knowledge.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const repoFile = (f: string): string => readFileSync(path.join(REPO, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const SQL = read(FILE);
/** The SQL without its comment lines, for statement-shape checks. */
const CODE = SQL.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');

const FUNCTIONS = [
  'whatsapp_knowledge_max_items', 'whatsapp_knowledge_max_chars', 'whatsapp_knowledge_max_pay_items',
  'whatsapp_knowledge_max_open_items', 'whatsapp_knowledge_heading_ok', 'whatsapp_knowledge_heading_rank',
  'whatsapp_knowledge_topic_heading', 'whatsapp_knowledge_item_json', 'whatsapp_knowledge_overview',
  'whatsapp_knowledge_list', 'whatsapp_knowledge_save', 'whatsapp_knowledge_make_live', 'whatsapp_knowledge_archive',
  'whatsapp_knowledge_restore', 'whatsapp_knowledge_history', 'whatsapp_knowledge_settings_write',
  'whatsapp_knowledge_settings_read', 'whatsapp_knowledge_for_thread', 'whatsapp_knowledge_for_invite',
  'whatsapp_knowledge_try_items', 'whatsapp_knowledge_questions', 'whatsapp_knowledge_question_words',
  'whatsapp_knowledge_question_window_days', 'whatsapp_knowledge_fold', 'whatsapp_knowledge_text_has_contact',
  'whatsapp_knowledge_text_has_hidden',
];
const READS = [
  'whatsapp_knowledge_item_json', 'whatsapp_knowledge_overview', 'whatsapp_knowledge_list', 'whatsapp_knowledge_history',
  'whatsapp_knowledge_settings_read', 'whatsapp_knowledge_for_thread', 'whatsapp_knowledge_for_invite',
  'whatsapp_knowledge_try_items', 'whatsapp_knowledge_questions',
];
const TABLES = ['whatsapp_knowledge_items', 'whatsapp_knowledge_revisions', 'whatsapp_knowledge_settings', 'whatsapp_knowledge_events'];

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('$$;\n', sql.indexOf('as $$', start) + 5);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 4);
}
const headOf = (name: string): string => bodyIn(SQL, name).split('as $$')[0]!;
const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

describe('0238 placement', () => {
  it('owns its number and comes after 0235 (the WhatsApp simulation fixes)', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0238_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0235_whatsapp_sim_fixes.sql'));
  });
  it('sets its lock timeout first and reloads the API schema last', () => {
    expect(CODE.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('new functions only: nothing earlier is re-declared', () => {
  it('declares exactly the 26 whatsapp_knowledge_ functions (22 of the contract, 4 text and window helpers), each once', () => {
    expect(declared(SQL).sort()).toEqual([...FUNCTIONS].sort());
    for (const f of FUNCTIONS) expect(() => bodyIn(SQL, f), f).not.toThrow();
  });
  it('re-declares no function that any earlier migration declares (the chat claims, settle, apply actions, the recorder)', () => {
    const before = files().filter((f) => f < FILE).map(read).join('\n');
    for (const name of declared(SQL)) {
      expect(before.includes(`function screening_v2.${name}(`), name).toBe(false);
    }
    for (const kept of ['whatsapp_open_question_add', 'whatsapp_open_question_resolve', 'whatsapp_chat_claim',
      'whatsapp_lexy_chat_claim', 'whatsapp_chat_settle', 'whatsapp_apply_action', 'whatsapp_lexy_apply_action',
      'whatsapp_text_has_contact', 'whatsapp_staff_first_name']) {
      expect(CODE, kept).not.toContain(`function screening_v2.${kept}(`);
    }
    // The recorder is not even called: Christy already records her open questions (spec 0.1).
    expect(CODE).not.toContain('whatsapp_open_question_add');
  }, 60_000);
  it('calls the reused helpers as they are; the contact backstop is 0238\'s own', () => {
    // 0222's whatsapp_text_has_contact is neither re-declared nor called: a later change to it cannot lock
    // existing knowledge items (every update re-checks the row) nor widen what they may hold.
    expect(CODE).not.toContain('screening_v2.whatsapp_text_has_contact(');
    for (const c of ['body', 'question', 'live_body', 'live_question']) {
      expect(CODE, c).toContain(`not screening_v2.whatsapp_knowledge_text_has_contact(${c})`);
      expect(CODE, c).toContain(`not screening_v2.whatsapp_knowledge_text_has_hidden(${c})`);
    }
    expect(bodyIn(SQL, 'whatsapp_knowledge_save')).toContain('screening_v2.whatsapp_knowledge_text_has_contact(v_b)');
    expect(bodyIn(SQL, 'whatsapp_knowledge_save')).toContain('screening_v2.whatsapp_knowledge_text_has_hidden(v_b)');
    // The helpers are declared before the table whose checks call them.
    expect(SQL.indexOf('function screening_v2.whatsapp_knowledge_text_has_contact(')).toBeLessThan(
      SQL.indexOf('create table if not exists screening_v2.whatsapp_knowledge_items ('));
    expect(SQL.indexOf('function screening_v2.whatsapp_knowledge_fold(')).toBeLessThan(
      SQL.indexOf('function screening_v2.whatsapp_knowledge_text_has_contact('));
    expect(CODE).toContain('screening_v2.whatsapp_staff_first_name(');
    expect(bodyIn(SQL, 'whatsapp_knowledge_make_live')).toContain(
      "perform screening_v2.whatsapp_open_question_resolve(v_row.source_question_id, 'answered', p_id, p_actor, p_now);");
  });
  it('drops, truncates and alters nothing that exists; writes no row at apply time but the settings row', () => {
    expect(CODE).not.toMatch(/\bdrop\s+(table|function|index|view|trigger|type|policy|column|constraint)\b/i);
    expect(CODE).not.toMatch(/\btruncate\b/i);
    const altered = [...CODE.matchAll(/alter table\s+([a-z0-9_.%I]+)/gi)].map((m) => m[1]);
    expect(altered.every((t) => t === 'screening_v2.%I')).toBe(true);
    // Top-level writes (outside function bodies): exactly the one seeded settings row.
    const outside = CODE.replace(/as \$\$[\s\S]*?\$\$;/g, '').replace(/do \$\$[\s\S]*?\$\$;/g, '');
    expect([...outside.matchAll(/\b(insert into|update|delete from)\s+screening_v2\.(\w+)/gi)].map((m) => `${m[1]} ${m[2]}`))
      .toEqual(['insert into whatsapp_knowledge_settings']);
  });
});

describe('posture: security definer, search_path only, service_role only', () => {
  it('every function is security definer with the WhatsApp search_path and no other SET clause', () => {
    for (const f of FUNCTIONS) {
      const head = headOf(f);
      expect(head, f).toContain('security definer');
      expect(head, f).toContain('set search_path = pg_catalog, screening_v2');
      expect(head.match(/\bset\b/g), f).toHaveLength(1);
    }
    // No custom setting anywhere (the migration role is not a superuser).
    expect(CODE).not.toMatch(/\bset\s+(local\s+)?[a-z_]+\.[a-z_]+\s*(=|to)/i);
    expect(CODE).not.toContain('set_config(');
  });
  it('the reads are stable (they cannot write); the constants immutable', () => {
    for (const f of READS) expect(headOf(f), f).toMatch(/\bstable\b/);
    for (const f of ['whatsapp_knowledge_max_items', 'whatsapp_knowledge_max_chars', 'whatsapp_knowledge_max_pay_items',
      'whatsapp_knowledge_max_open_items', 'whatsapp_knowledge_heading_ok', 'whatsapp_knowledge_heading_rank',
      'whatsapp_knowledge_topic_heading', 'whatsapp_knowledge_question_window_days', 'whatsapp_knowledge_fold',
      'whatsapp_knowledge_text_has_contact', 'whatsapp_knowledge_text_has_hidden']) {
      expect(headOf(f), f).toMatch(/\bimmutable\b/);
    }
    for (const f of ['whatsapp_knowledge_save', 'whatsapp_knowledge_make_live', 'whatsapp_knowledge_archive',
      'whatsapp_knowledge_restore', 'whatsapp_knowledge_settings_write', 'whatsapp_knowledge_question_words']) {
      expect(headOf(f), f).not.toMatch(/\b(stable|immutable)\b/);
    }
  });
  it('the constants carry the contract values', () => {
    expect(bodyIn(SQL, 'whatsapp_knowledge_max_items')).toContain('select 40');
    expect(bodyIn(SQL, 'whatsapp_knowledge_max_chars')).toContain('select 8000');
    expect(bodyIn(SQL, 'whatsapp_knowledge_max_pay_items')).toContain('select 3');
    expect(bodyIn(SQL, 'whatsapp_knowledge_max_open_items')).toContain('select 500');
    const ok = bodyIn(SQL, 'whatsapp_knowledge_heading_ok');
    expect(ok).toContain("(p_heading <> 'the_call' or p_bot = 'christy')");
    expect(ok).toContain("(p_heading <> 'the_interview' or p_bot = 'lexy')");
  });
  it('grants every whatsapp_knowledge_ function to service_role only, by a loop at the end', () => {
    const loop = CODE.slice(CODE.lastIndexOf('do $$'));
    expect(loop).toContain("p.proname like 'whatsapp\\_knowledge\\_%'");
    expect(loop).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(loop).toContain("execute format('grant execute on function %s to service_role', f);");
  });
  it('the four tables: RLS on, nothing for anon or authenticated, History append only', () => {
    for (const t of TABLES) expect(CODE, t).toContain(`create table if not exists screening_v2.${t} (`);
    expect(CODE).toContain("execute format('alter table screening_v2.%I enable row level security', t);");
    expect(CODE).toContain("execute format('revoke all on screening_v2.%I from public, anon, authenticated', t);");
    expect(CODE).toContain("execute format('grant select, insert on screening_v2.%I to service_role', t);");
    expect(CODE).toContain("execute format('revoke all on screening_v2.%I from service_role', t);");
    expect(CODE).not.toMatch(/grant [^;]*\b(update|delete)\b[^;]*whatsapp_knowledge_revisions/i);
  });
  it('items are never deleted and the audit is append only, even for the service role (no delete, no cascade)', () => {
    expect(CODE).toContain(
      "if t in ('whatsapp_knowledge_revisions', 'whatsapp_knowledge_events') then\n" +
      "      execute format('grant select, insert on screening_v2.%I to service_role', t);\n" +
      "    elsif t = 'whatsapp_knowledge_items' then\n" +
      "      execute format('grant select, insert, update on screening_v2.%I to service_role', t);");
    // No function deletes a knowledge row.
    for (const f of FUNCTIONS) expect(bodyIn(SQL, f), f).not.toMatch(/\bdelete\s+from\b/i);
  });
});

describe('the contract: tables, seed, rules', () => {
  it('seeds the one settings row: on, no pay, no website, admin only; re-runnable', () => {
    expect(CODE).toContain(
      'insert into screening_v2.whatsapp_knowledge_settings (id, enabled, pay_allowed, website, ta_access, version, updated_by, updated_at)\n' +
      'values (1, true, false, null, false, 1, null, now())\non conflict (id) do nothing;');
  });
  it('names every item check of the contract', () => {
    for (const c of ['bot', 'heading', 'heading_bot', 'question', 'body', 'status', 'live', 'no_contact', 'no_hidden', 'version']) {
      expect(CODE, c).toContain(`constraint chk_whatsapp_knowledge_items_${c} check (`);
    }
    expect(CODE).toContain("char_length(btrim(body)) between 1 and (case when heading = 'pay' then 400 else 1200 end)");
    expect(CODE).toContain('references screening_v2.ashby_job_mappings(id) on delete cascade');
  });
  it('the bots read the LIVE copy, only while the area is on, pay only while allowed', () => {
    for (const f of ['whatsapp_knowledge_for_thread', 'whatsapp_knowledge_for_invite']) {
      const b = bodyIn(SQL, f);
      expect(b, f).toContain("if v_set.id is null or not v_set.enabled then");
      expect(b.indexOf('whatsapp_knowledge_settings'), f).toBeLessThan(b.indexOf('whatsapp_knowledge_items'));
      expect(b, f).toContain("i.status = 'live'");
      expect(b, f).toContain("(i.live_heading <> 'pay' or v_set.pay_allowed)");
      expect(b, f).toContain('whatsapp_knowledge_max_pay_items()');
      expect(b, f).toContain('c.run_chars <= screening_v2.whatsapp_knowledge_max_chars()');
      // Never the working copy.
      expect(b, f).not.toMatch(/\bi\.(body|heading|question|bot|job_mapping_id)\b/);
    }
    expect(bodyIn(SQL, 'whatsapp_knowledge_for_thread')).toContain("i.live_bot in ('christy', 'both')");
    expect(bodyIn(SQL, 'whatsapp_knowledge_for_thread')).toContain("v_lane not in ('warm', 'cold')");
    expect(bodyIn(SQL, 'whatsapp_knowledge_for_invite')).toContain("i.live_bot in ('lexy', 'both')");
  });
  it('make live and archive: an interviewer needs ta_access and never touches a Pay or all-jobs copy', () => {
    for (const f of ['whatsapp_knowledge_make_live', 'whatsapp_knowledge_archive']) {
      const b = bodyIn(SQL, f);
      expect(b, f).toContain("p_actor_role not in ('admin', 'interviewer')");
      // Read under a share lock: an admin switching ta_access off and this write are serialised.
      expect(b, f).toContain('select s.ta_access into v_ta from screening_v2.whatsapp_knowledge_settings s where s.id = 1 for share;');
      expect(b, f).toContain('if v_ta is not true then');
      expect(b, f).toContain("'forbidden_scope', 'needs', 'admin'");
      expect(b, f).toContain('for update');
    }
    // Two make-lives at once run one after the other (not testable in the one-session assert file).
    const live = bodyIn(SQL, 'whatsapp_knowledge_make_live');
    const lock = live.indexOf("perform pg_advisory_xact_lock(hashtext('screening_v2.whatsapp_knowledge_make_live'));");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(live.indexOf('select * into v_row from screening_v2.whatsapp_knowledge_items where id = p_id for update;'));
    expect(lock).toBeLessThan(live.indexOf('foreach v_job in array v_jobs loop'));
    expect(bodyIn(SQL, 'whatsapp_knowledge_make_live')).toContain(
      "(v_row.heading = 'pay' or v_row.job_mapping_id is null\n          or (v_row.status = 'live' and (v_row.live_heading = 'pay' or v_row.live_job_mapping_id is null)))");
  });
  it('restore never reads or writes the settings; the settings write never touches items', () => {
    expect(bodyIn(SQL, 'whatsapp_knowledge_restore')).not.toContain('whatsapp_knowledge_settings');
    expect(bodyIn(SQL, 'whatsapp_knowledge_restore')).not.toMatch(/\blive_(bot|body|heading|question|job_mapping_id|at|by)\s*=/);
    const w = bodyIn(SQL, 'whatsapp_knowledge_settings_write');
    expect(w).not.toMatch(/whatsapp_knowledge_(items|revisions)/);
    expect(w).toContain("if p_actor_role is distinct from 'admin' then");
    for (const e of ['enabled_on', 'enabled_off', 'pay_on', 'pay_off', 'website_set', 'website_cleared', 'ta_access_on', 'ta_access_off']) {
      expect(w, e).toContain(`'${e}'`);
    }
  });
  it('Teach returns no thread id, candidate id or words; the words read masks and audits', () => {
    const q = bodyIn(SQL, 'whatsapp_knowledge_questions');
    expect(q).not.toMatch(/'(thread_id|candidate_id|text|chat_message_id)'/);
    expect(q).not.toContain('whatsapp_chat_messages');
    const w = bodyIn(SQL, 'whatsapp_knowledge_question_words');
    for (const m of ["'[email]'", "'[link]'", "'[number]'", "'[name]'"]) expect(w, m).toContain(m);
    expect(w).toContain("'question_read'");
    expect(w).toContain('left(v_text, 1000)');
    // Only a question Teach lists: unresolved, inside the window; the text is folded before masking.
    expect(w).toContain('where id = p_question_id and resolved_at is null');
    expect(w).toContain('created_at >= p_now - make_interval(days => screening_v2.whatsapp_knowledge_question_window_days())');
    expect(w).toContain('v_text := screening_v2.whatsapp_knowledge_fold(v_text);');
  });
  it("Teach's window is one number: the SQL constant, the overview count and the API's `since` agree", () => {
    expect(bodyIn(SQL, 'whatsapp_knowledge_question_window_days')).toContain('select 30');
    expect(bodyIn(SQL, 'whatsapp_knowledge_overview')).toContain('screening_v2.whatsapp_knowledge_question_window_days()');
    expect(CODE).not.toMatch(/interval '30 days'/);
    const route = repoFile('app/api/src/routes/whatsapp-knowledge.ts');
    expect(route).toContain('export const KNOWLEDGE_QUESTIONS_WINDOW_DAYS = 30;');
  });
  it('save: a new source question must be open; the asking candidate is never named (person_name)', () => {
    const b = bodyIn(SQL, 'whatsapp_knowledge_save');
    expect(b).toContain("where oq.id = p_source_question_id and oq.resolved_at is null) then\n    return jsonb_build_object('status', 'not_found', 'what', 'question');");
    expect(b).toContain("jsonb_build_array('person_name')");
  });
  it('the website refuses punycode labels, all-number hosts and empty path segments, in the write and the table check', () => {
    const w = bodyIn(SQL, 'whatsapp_knowledge_settings_write');
    for (const re of ["'^https://([^/]*\\.)?xn--'", "'^https://[^/]*\\.[0-9]+(/|$)'", "'^https://.+//'"]) {
      expect(w, re).toContain(`or v_web ~ ${re}`);
      expect(CODE, re).toContain(`and website !~ ${re}`);
    }
  });
});

describe('the prod drift checks (scripts/verify-prod-function-drift.sh)', () => {
  const DRIFT = repoFile('scripts/verify-prod-function-drift.sh');
  const checks = (/CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT)?.[1] ?? '').split('\n').map((l) => l.trim());
  it('appends three 0238 checks at the end, each token in the 0238 body', () => {
    // The three 0238 lines; later migrations append after them (0244, the review priority: four more).
    const start = checks.indexOf('"screening_v2.whatsapp_knowledge_for_thread(uuid)|whatsapp_knowledge_settings"');
    expect(start).toBeGreaterThan(0);
    const ours = checks.slice(start, start + 3);
    expect(ours).toEqual([
      '"screening_v2.whatsapp_knowledge_for_thread(uuid)|whatsapp_knowledge_settings"',
      '"screening_v2.whatsapp_knowledge_make_live(uuid,integer,uuid,text,timestamptz)|forbidden_scope"',
      '"screening_v2.whatsapp_knowledge_settings_write(boolean,boolean,text,boolean,integer,uuid,text,timestamptz)|ta_access_off"',
    ]);
    for (const c of ours) {
      const [, name, args, token] = /^"screening_v2\.([a-z0-9_]+)\(([^)]*)\)\|(.+)"$/.exec(c) ?? [];
      expect(bodyIn(SQL, name!), c).toContain(token!);
      expect(token, c).not.toContain("'");
      // The signature matches the declaration (a wrong one fails the regprocedure cast in production).
      const params = (/\(([^)]*)\)/.exec(headOf(name!))?.[1] ?? '').split(',').map((p) => p.trim().split(/\s+/)[1]).filter(Boolean);
      expect(params.join(','), c).toBe(args);
    }
  });
});

describe('the docker harness (scripts/test-whatsapp-knowledge.sh) and its CI job', () => {
  const HARNESS = repoFile('scripts/test-whatsapp-knowledge.sh');
  it('applies 0238 twice as the non-superuser role, checks the recorder, hands the schema back, runs all six assert files', () => {
    expect(HARNESS).toContain('readonly MIGRATION="0238"');
    expect(HARNESS).toContain("hand_to_migrator 'before 0238'");
    expect(HARNESS).toContain("hand_to_migrator 'after every later migration'");
    expect(HARNESS.match(/^apply_as_migrator "\$TARGET"$/gm)).toHaveLength(2);
    expect(HARNESS).toContain('create table public.wk_before_0238 as');
    expect(HARNESS).toContain("ERROR: 0238 changed whatsapp_open_question_add.");
    expect(HARNESS.indexOf('create table public.wk_before_0238 as')).toBeLessThan(HARNESS.indexOf('apply_as_migrator "$TARGET"'));
    const order = ['whatsapp_assert.sql', 'whatsapp_lexy_assert.sql', 'whatsapp_tap_assert.sql', 'whatsapp_staff_reply_assert.sql',
      'whatsapp_sim_fixes_assert.sql', 'whatsapp_knowledge_assert.sql'].map((f) => HARNESS.indexOf(`run_sql ${f}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const captured = [...HARNESS.matchAll(/\$\(docker exec "\$CTR" psql ([^"]*?)-(?:t?A?c|tA)\b/g)];
    expect(captured.length).toBeGreaterThanOrEqual(5);
    for (const m of captured) expect(m[0], m[0]).toMatch(/ -q /);
  });
  it('has its own Supabase CI job and both path filters name the script and the assert file', () => {
    const CI = repoFile('.github/workflows/supabase-ci.yml');
    expect(CI).toMatch(/\n {2}whatsapp-knowledge-test:\n {4}runs-on: ubuntu-latest\n {4}timeout-minutes: 20\n/);
    expect(CI).toContain('        run: bash scripts/test-whatsapp-knowledge.sh');
    expect(CI.match(/^ {6}- 'scripts\/test-whatsapp-knowledge\.sh'$/gm)).toHaveLength(2);
    expect(CI.match(/^ {6}- 'app\/supabase\/tests\/whatsapp_knowledge_assert\.sql'$/gm)).toHaveLength(2);
  });
});

describe('the assert file (app/supabase/tests/whatsapp_knowledge_assert.sql)', () => {
  const ASSERT = repoFile('app/supabase/tests/whatsapp_knowledge_assert.sql');
  it('one transaction, rolled back; fails loudly; reports its count', () => {
    expect(ASSERT.trimStart()).toMatch(/^-- =+\n-- 0238 Bot knowledge/);
    expect(ASSERT).toMatch(/^begin;$/m);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
    expect(ASSERT).toContain("raise exception 'wk FAIL %/%: %'");
    expect(ASSERT).toContain("raise notice 'REPORT >> whatsapp_knowledge_assert: % checks passed', n;");
  });
  it('names every case of the contract (spec 1.5)', () => {
    const cases: [string, string][] = [
      ['posture', 'seed_row'], ['posture', 'rls_on'], ['posture', 'no_anon_table'], ['posture', 'no_anon_exec'],
      ['posture', 'service_exec'], ['posture', 'revisions_append_only'], ['posture', 'old_functions_untouched'],
      ['posture', 'open_question_add_three_args'], ['off', 'for_thread_no_row'], ['on', 'seeded_no_items_thread'],
      ['on', 'seeded_no_items_invite'], ['off', 'for_thread_switch_off'], ['off', 'for_invite_switch_off'],
      ['save', 'create_draft'], ['save', 'invalid_codes_bot'], ['save', 'heading_call_christy_only'],
      ['save', 'heading_interview_lexy_only'], ['save', 'contact_blocked'], ['save', 'job_must_exist_unknown'],
      ['save', 'cas_conflict'], ['save', 'edit_live_keeps_live'], ['save', 'edit_archived_refused'], ['save', 'table_cap'],
      ['live', 'interviewer_one_job'], ['live', 'interviewer_all_jobs_refused'], ['live', 'interviewer_pay_refused'],
      ['live', 'interviewer_narrowing_admin_item_refused'], ['live', 'admin_all_jobs_ok'], ['live', 'admin_pay_ok'],
      ['live', 'bad_role_viewer'], ['live', 'interviewer_needs_ta_access'], ['live', 'unchanged_noop'],
      ['live', 'pool_cap_items'], ['live', 'pool_cap_chars'], ['live', 'all_jobs_checks_every_job'],
      ['live', 'pay_not_in_cap'], ['live', 'resolves_source_question'], ['archive', 'clears_live'],
      ['archive', 'interviewer_admin_scope_refused_pay'], ['restore', 'creates_draft_text'], ['restore', 'live_stays_live'],
      ['restore', 'never_settings'], ['restore', 'wrong_item_revision'], ['settings', 'admin_only'], ['settings', 'cas_stale'],
      ['settings', 'website_rules'], ['settings', 'events'], ['read', 'order_and_scope'], ['read', 'lexy_scope'],
      ['read', 'pay_needs_allowed'], ['read', 'cap_40_8000'], ['read', 'drafts_never_live'],
      ['read', 'lexy_thread_not_christy'], ['try', 'drafts_and_live'], ['try', 'no_writes'],
      ['questions', 'groups_counts'], ['questions', 'no_ids_no_words'], ['words', 'masked'], ['history', 'previous_text'],
      ['history', 'cursor_paging'],
      // Database fix round (review of 0238).
      ['posture', 'items_never_deleted'], ['posture', 'events_append_only'], ['scope', 'to_other_job'],
      ['scope', 'to_all_jobs'], ['scope', 'to_other_bot'], ['scope', 'to_pay'], ['scope', 'made_live_moves'],
      ['filters', 'invite_pay_off'], ['filters', 'try_other_job_live'], ['roles', 'make_live_forbidden'],
      ['roles', 'settings_write_forbidden'], ['same_instant', 'previous_by_version'], ['contact', 'has_contact'],
      ['contact', 'honest_saved'], ['contact', 'hidden_table_check'], ['source', 'unknown_question'],
      ['source', 'resolved_question'], ['source', 'name_in_body'], ['words_masking', 'masked'],
      ['words_masking', 'too_old'], ['words_masking', 'resolved'], ['website', 'refused'],
    ];
    for (const [scenario, check] of cases) {
      const named = ASSERT.includes(`'${check}'`) && (ASSERT.includes(`'${scenario}'`));
      expect(named, `${scenario}/${check}`).toBe(true);
    }
  });
});
