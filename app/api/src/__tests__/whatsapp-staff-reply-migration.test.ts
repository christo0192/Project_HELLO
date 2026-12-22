/**
 * 0231 TAs reply to WhatsApp chats from HIKU (M054): the migration text.
 *
 * The three earlier functions 0231 re-declares are each their NEWEST earlier body byte for byte plus
 * hunks marked `-- ▼ 0231 staff <tag>` / `-- ▲ 0231 staff <tag>`, pinned here by stripping the hunks
 * back. The behaviour on rows is proven by app/supabase/tests/whatsapp_staff_reply_assert.sql
 * (scripts/test-whatsapp-staff-reply.sh), with whatsapp_assert.sql and whatsapp_lexy_assert.sql run
 * unchanged on the same chain.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0231_whatsapp_staff_reply.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const SQL = read(FILE);

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

function stripHunks(body: string): { residue: string; tags: string[] } {
  const tags: string[] = [];
  const re = /^[ \t]*-- ▼ 0231 staff ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0231 staff ([^\n]+)\n/gm;
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    if (/-- was: /.test(inner)) throw new Error(`hunk ${open} changes a line; 0231 only inserts`);
    tags.push(open);
    return '';
  });
  if (/▼ 0231|▲ 0231/.test(residue)) throw new Error('unbalanced 0231 hunk marker');
  return { residue, tags };
}

const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

/** The newest declaration of a function in the migrations before 0231. */
function newestBefore(name: string): { file: string; body: string } {
  const before = files().filter((f) => f < FILE).reverse();
  for (const f of before) {
    const text = read(f);
    if (text.includes(`create or replace function screening_v2.${name}(`)) return { file: f, body: bodyIn(text, name) };
  }
  throw new Error(`${name} has no earlier declaration`);
}

describe('0231 placement', () => {
  it('owns its number and comes after 0222 (and after M053 0230 when present)', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0231_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0222_whatsapp_lexy.sql'));
    const tap = all.find((f) => f.startsWith('0230_'));
    if (tap !== undefined) expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf(tap));
  });
});

describe('the five re-declared functions: the newest body byte for byte plus marked hunks', () => {
  const cases: [string, string, string[]][] = [
    ['whatsapp_chat_claim', '0216_whatsapp.sql', ['quiet', 'team filter', 'team rows']],
    ['whatsapp_lexy_chat_claim', '0222_whatsapp_lexy.sql', ['quiet', 'team filter', 'team rows']],
    ['whatsapp_thread_messages', '0222_whatsapp_lexy.sql', ['staff filter', 'staff rows']],
    // Fix round SF-2: no fixed fallback while quiet. 0230's body already holds 0222's and 0230's hunks.
    ['whatsapp_apply_action', '0230_whatsapp_tap_to_call.sql', ['quiet']],
    ['whatsapp_lexy_apply_action', '0222_whatsapp_lexy.sql', ['quiet']],
  ];
  for (const [name, from, tags] of cases) {
    it(`${name} (newest in ${from})`, () => {
      const prior = newestBefore(name);
      expect(prior.file).toBe(from);
      const s = stripHunks(bodyIn(SQL, name));
      expect(s.tags).toEqual(tags);
      expect(s.residue).toBe(prior.body);
    });
  }

  it('re-declares no other earlier function, and no phone function at all', () => {
    const before = files().filter((f) => f < FILE).map(read);
    const redeclared = declared(SQL).filter((n) => before.some((t) => t.includes(`function screening_v2.${n}(`)));
    expect(redeclared.sort()).toEqual([
      'whatsapp_apply_action', 'whatsapp_chat_claim', 'whatsapp_lexy_apply_action', 'whatsapp_lexy_chat_claim',
      'whatsapp_thread_messages',
    ]);
    expect(SQL).not.toMatch(/function screening_v2\.(phone_|admit_|apply_phone_event|ensure_ashby|partner_)/);
  });

  it('every hunk acts only on a quiet thread or a staff row', () => {
    for (const name of ['whatsapp_chat_claim', 'whatsapp_lexy_chat_claim']) {
      const b = bodyIn(SQL, name);
      const quiet = b.slice(b.indexOf('-- ▼ 0231 staff quiet'), b.indexOf('-- ▲ 0231 staff quiet'));
      expect(quiet, name).toMatch(/if (t|v_thr)\.staff_quiet_until is not null and (t|v_thr)\.staff_quiet_until > p_now then/);
      expect(quiet, name).toContain('continue;');
      expect(quiet, name).not.toContain('whatsapp_queue_reply'); // no fallback while quiet
      expect(quiet, name).not.toContain('whatsapp_chat_usage'); // no turn spent
      // The quiet check comes after the opt-out block, before any turn is counted.
      expect(b.indexOf('-- ▼ 0231 staff quiet')).toBeGreaterThan(b.indexOf('opted_out_at is not null'));
      expect(b.indexOf('-- ▼ 0231 staff quiet')).toBeLessThan(b.indexOf('update screening_v2.whatsapp_chat_usage set turns = turns + 1'));
      const rows = b.slice(b.indexOf('-- ▼ 0231 staff team rows'), b.indexOf('-- ▲ 0231 staff team rows'));
      expect(rows, name).toContain("'from', 'team'");
      expect(rows, name).toContain("s.reply_code = 'staff'");
      expect(rows, name).toContain("s.status not in ('failed', 'skipped')");
      const filter = b.slice(b.indexOf('-- ▼ 0231 staff team filter'), b.indexOf('-- ▲ 0231 staff team filter'));
      expect(filter, name).toContain("s.reply_code = 'staff'");
      // Review minor 9: both joins name the thread, so they use the outbox's thread index.
      expect(filter, name).toContain('s.thread_id = cm.thread_id');
      expect(rows, name).toContain('s.thread_id = cm.thread_id');
    }
    // SF-2: the apply actions' quiet hunk: only a typed message on a quiet thread, nothing queued, just
    // before the fixed fallback (so buttons, STOP, Yes / No, tomorrow and the tap act above it, as before).
    for (const [name, fallback] of [
      ['whatsapp_apply_action', "then 'fallback_buttons' else 'fallback' end, p_now);"],
      ['whatsapp_lexy_apply_action', "perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_fallback', p_now);"],
    ] as const) {
      const b = bodyIn(SQL, name);
      const quiet = b.slice(b.indexOf('-- ▼ 0231 staff quiet'), b.indexOf('-- ▲ 0231 staff quiet'));
      expect(quiet, name).toContain("if (v_action = 'other' and v_thr.staff_quiet_until is not null and v_thr.staff_quiet_until > p_now)");
      // Re-review major 1: `ambiguous` (no context, several threads on one number) is kept while ANY
      // thread of the number is quiet, and the quiet ones are flagged for the team.
      expect(quiet, name).toContain("or (v_action = 'ambiguous' and exists (select 1 from screening_v2.whatsapp_threads o");
      expect(quiet, name).toContain('where o.recipient_sha256 = v_thr.recipient_sha256');
      expect(quiet, name).toContain("or (v_action = 'ambiguous' and recipient_sha256 = v_thr.recipient_sha256");
      expect(quiet, name).toContain('set needs_team = true');
      expect(quiet, name).toContain("return 'kept';");
      expect(quiet, name).not.toContain('whatsapp_queue_reply');
      expect(b.indexOf('-- ▲ 0231 staff quiet'), name).toBeLessThan(b.lastIndexOf(fallback));
      for (const acted of ["if v_action = 'stop_maybe' then", "if v_action = 'no' then", "if v_action = 'media' then"]) {
        expect(b.indexOf('-- ▼ 0231 staff quiet'), `${name} ${acted}`).toBeGreaterThan(b.indexOf(acted));
      }
      expect(b.split('-- ▼ 0231 staff').length, name).toBe(2);
    }
    const view = bodyIn(SQL, 'whatsapp_thread_messages');
    const rows = view.slice(view.indexOf('-- ▼ 0231 staff staff rows'), view.indexOf('-- ▲ 0231 staff staff rows'));
    expect(rows).toContain("'from', 'staff'");
    expect(rows).toContain("wm.reply_code = 'staff'");
    expect(rows).toContain("'by', screening_v2.whatsapp_staff_first_name(e.actor_id)");
    expect(rows).not.toMatch(/'actor_id'|e\.actor_id\)?,\s*$/m); // no actor id in the output
  });
});

describe('the send', () => {
  const send = bodyIn(SQL, 'whatsapp_staff_reply');
  const at = (s: string) => {
    const i = send.indexOf(s);
    if (i === -1) throw new Error(`not in whatsapp_staff_reply: ${s}`);
    return i;
  };

  it('locks the thread, then the Lexy invite without waiting (F3), then dedupes, checks, writes', () => {
    expect(at('where id = p_thread_id for update;')).toBeLessThan(at('for update nowait;'));
    expect(send).toContain('exception when lock_not_available then');
    expect(at('for update nowait;')).toBeLessThan(at("e.action = 'staff_reply' and e.actor_id = p_actor and e.client_key = p_client_key"));
    expect(at('e.client_key = p_client_key')).toBeLessThan(at('whatsapp_staff_reply_check(v_thr.id'));
    expect(at('whatsapp_staff_reply_check(v_thr.id')).toBeLessThan(at("'stale_view'"));
    expect(at("'stale_view'")).toBeLessThan(at('whatsapp_staff_text_problem(p_text'));
    expect(at('whatsapp_staff_text_problem(p_text')).toBeLessThan(at("'rate_limited_thread'"));
    expect(at("'rate_limited_you'")).toBeLessThan(at('insert into screening_v2.whatsapp_staff_events'));
    expect(at('insert into screening_v2.whatsapp_staff_events')).toBeLessThan(at('insert into screening_v2.whatsapp_chat_messages'));
    expect(send).toContain("whatsapp_queue_reply(v_thr.id, 'staff', p_now, v_chat)");
  });

  it('the signature comes only from the Google full name (F4)', () => {
    expect(send).toContain('screening_v2.whatsapp_staff_first_name(p_actor)');
    expect(send).not.toContain('candidate_bucket_actor');
    const name = bodyIn(SQL, 'whatsapp_staff_first_name');
    expect(name).toContain("i.identity_data ->> 'full_name'");
    expect(name).toContain("i.provider = 'google'");
    expect(name).not.toMatch(/identity_data ->> 'name'|split_part\([^)]*'@'|email/);
    expect(name).toContain("lower(v_first) = 'someone'");
  });

  it('the check runs every rule in the box order; the person gate only when the switch is on', () => {
    const check = bodyIn(SQL, 'whatsapp_staff_reply_check');
    const order = ["then 'off'", "then 'paused'", "then 'dsar_hold'", "then 'opted_out'", "then 'number_changed'", "then 'window_closed'", "then 'bot_replying'"];
    const idx = order.map((o) => check.indexOf(o));
    expect(idx.every((i) => i > -1)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(check).toMatch(/\bstable\b/);
  });

  it('a switch turned off ends every quiet; the switch is audited by its own name', () => {
    const sw = bodyIn(SQL, 'set_whatsapp_staff_reply_switch');
    expect(sw).toContain('update screening_v2.whatsapp_threads set staff_quiet_until = null');
    expect(sw).toContain("'staff_reply', p_on");
    expect(sw).toContain('p_expected_version is distinct from v_ctl.version');
  });
});

describe('posture', () => {
  it('every function is security definer with the pinned search_path and is covered by the grant loop (F5)', () => {
    for (const name of declared(SQL)) {
      const head = bodyIn(SQL, name).split('$$')[0]!;
      expect(head, name).toContain('security definer');
      expect(head, name).toMatch(/set search_path = pg_catalog, screening_v2\b/);
      expect(name.startsWith('whatsapp_') || name === 'set_whatsapp_staff_reply_switch', name).toBe(true);
    }
    const loop = SQL.slice(SQL.lastIndexOf('declare f regprocedure;'));
    expect(loop).toContain("p.proname like 'whatsapp\\_%'");
    expect(loop).toContain("'set_whatsapp_staff_reply_switch'");
    expect(loop).toContain('revoke all on function %s from public, anon, authenticated');
    expect(loop).toContain('grant execute on function %s to service_role');
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('no custom setting in a SET clause (the migration role is no superuser), no trigger, no new table', () => {
    expect(SQL).not.toMatch(/^\s*set\s+(local\s+)?[a-z_]+\.[a-z_]+\s*(=|to\b)/im);
    expect(SQL).not.toMatch(/set_config\(/);
    expect(SQL).not.toMatch(/create (or replace )?trigger/i);
    expect(SQL).not.toMatch(/create table/i);
  });

  it('F1: the switch-name check keeps 0230\'s tap and adds staff_reply; actions add staff_reply and staff_handback', () => {
    const sw = SQL.slice(SQL.indexOf('add constraint chk_whatsapp_control_events_switch'), SQL.indexOf('validate constraint chk_whatsapp_control_events_switch'));
    for (const n of ['warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap', 'staff_reply']) {
      expect(sw, n).toContain(`'${n}'`);
    }
    const act = SQL.slice(SQL.indexOf('add constraint chk_whatsapp_staff_events_action'), SQL.indexOf('validate constraint chk_whatsapp_staff_events_action'));
    for (const n of ['invite', 'conversation_done', 'staff_reply', 'staff_handback']) expect(act, n).toContain(`'${n}'`);
    for (const c of ['chk_whatsapp_control_events_switch', 'chk_whatsapp_staff_events_action']) {
      expect(SQL).toContain(`drop constraint if exists ${c};`);
      expect(SQL).toMatch(new RegExp(`add constraint ${c}\\s+check[\\s\\S]*?not valid;`));
      expect(SQL).toContain(`validate constraint ${c};`);
    }
  });

  it('the constants live in SQL', () => {
    expect(bodyIn(SQL, 'whatsapp_staff_reply_max_chars')).toContain('select 1000');
    expect(bodyIn(SQL, 'whatsapp_staff_quiet_hours')).toContain('select 24');
    expect(bodyIn(SQL, 'whatsapp_staff_reply_limits')).toContain('"thread_10min": 6, "thread_day": 30, "actor_10min": 40');
  });
});

describe('dark at release and privacy', () => {
  it('the switch defaults off; nothing is written at apply time', () => {
    expect(SQL).toContain('add column if not exists staff_reply_on         boolean not null default false');
    const top = SQL.split(/\ncreate or replace function /)[0]!;
    expect(top).not.toMatch(/\b(insert into|update|delete from)\s+screening_v2\./);
  });

  it('the new columns keep times, ids and codes: no text, number or name', () => {
    const adds = [...SQL.matchAll(/add column if not exists (\w+)\s+(\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(adds.sort()).toEqual(['client_key uuid', 'message_id uuid', 'staff_quiet_until timestamptz',
      'staff_reply_at timestamptz', 'staff_reply_ever_on_at timestamptz', 'staff_reply_on boolean']);
  });

  it('the TA text is stored only in whatsapp_chat_messages', () => {
    const send = bodyIn(SQL, 'whatsapp_staff_reply');
    const inserts = [...send.matchAll(/insert into screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(inserts.sort()).toEqual(['whatsapp_chat_messages', 'whatsapp_staff_events']);
    const audit = send.slice(send.indexOf('insert into screening_v2.whatsapp_staff_events'), send.indexOf('returning id into v_ev;'));
    expect(audit).not.toMatch(/p_text|v_text/);
  });
});

describe('the prod drift checks (scripts/verify-prod-function-drift.sh)', () => {
  const DRIFT = readFileSync(fileURLToPath(new URL('../../../../scripts/verify-prod-function-drift.sh', import.meta.url)), 'utf8');
  const checks = (/CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT)?.[1] ?? '').split('\n').map((l) => l.trim());
  // The nine 0231 lines; later migrations append after them (0235, the WhatsApp simulation fixes: two more).
  const start = checks.indexOf('"screening_v2.whatsapp_chat_claim(timestamptz,integer,integer)|staff_quiet_until"');
  const ours = checks.slice(start, start + 9);
  it('appends nine 0231 checks at the end, each token in the 0231 body and (re-declared) in no earlier body', () => {
    expect(ours.map((c) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1])).toEqual([
      'whatsapp_chat_claim', 'whatsapp_lexy_chat_claim', 'whatsapp_thread_messages', 'whatsapp_staff_reply',
      'whatsapp_staff_reply_check', 'whatsapp_staff_handback', 'set_whatsapp_staff_reply_switch',
      'whatsapp_apply_action', 'whatsapp_lexy_apply_action',
    ]);
    for (const c of ours) {
      const [, name, token] = /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c) ?? [];
      expect(bodyIn(SQL, name!), c).toContain(token!);
      expect(token, c).not.toContain("'"); // the script puts the token inside a quoted SQL literal
      if (['whatsapp_chat_claim', 'whatsapp_lexy_chat_claim', 'whatsapp_thread_messages', 'whatsapp_apply_action',
        'whatsapp_lexy_apply_action'].includes(name!)) {
        expect(newestBefore(name!).body, c).not.toContain(token!);
      }
    }
  });
});

describe('the docker harness (scripts/test-whatsapp-staff-reply.sh)', () => {
  const HARNESS = readFileSync(fileURLToPath(new URL('../../../../scripts/test-whatsapp-staff-reply.sh', import.meta.url)), 'utf8');
  it('every psql whose output is compared runs quiet (-q): psql 15+ prints a SET tag of a multi-statement -c', () => {
    const captured = [...HARNESS.matchAll(/\$\(docker exec "\$CTR" psql ([^"]*?)-(?:t?A?c|tA)\b/g)];
    expect(captured.length).toBeGreaterThanOrEqual(5);
    for (const m of captured) expect(m[0], m[0]).toMatch(/ -q /);
  });
  it('the NOWAIT step waits until the holder really holds the lock, not a fixed sleep', () => {
    expect(HARNESS).toContain("query like '%pg_sleep(15)%'");
    expect(HARNESS).not.toMatch(/^sleep 3$/m);
    // Re-review minor 5: the query text shows pg_sleep(15) before `for update` has run; only the PgSleep
    // wait event proves the lock is held. And a holder that never sleeps fails the job, loudly.
    expect(HARNESS).toContain("where wait_event = 'PgSleep' and query like '%pg_sleep(15)%'");
    expect(HARNESS).not.toContain("where state = 'active' and query like '%pg_sleep(15)%'");
    expect(HARNESS).toMatch(/\[ "\$held" = "1" \] \|\| \{ log "ERROR: [^"]+"; exit 1; \}/);
  });
});
