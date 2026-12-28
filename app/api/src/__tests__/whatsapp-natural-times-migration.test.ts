/**
 * 0261 "Everyday times" on WhatsApp (M066 release B): the migration text.
 *
 * Every function it re-declares is its newest earlier body byte for byte plus hunks marked `-- ▼ 0261 times <tag>` /
 * `-- ▲ 0261 times <tag>`; stripping them must give those bodies back. One tag, `ai line`, changes a line; its old form
 * is pinned here. The behaviour on rows is proven by app/supabase/tests/whatsapp_natural_times_assert.sql and, with
 * two connections, whatsapp_natural_times_race.sql (scripts/test-whatsapp-natural.sh).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LANGUAGE_NEUTRAL, LANGUAGE_WEAK } from '../integrations/whatsapp/natural-manners.js';
import * as drafts from '../integrations/whatsapp/texts-natural-draft.js';
import { HINGLISH_WORD_LIST } from '../integrations/whatsapp/texts.js';
import { N112_NO_DETAIL_OFFERS } from './fixtures/whatsapp-times-n112.js';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0261_whatsapp_natural_times.sql';
const texts = new Map<string, string>();
/** Each migration is read once: a slow disk must not time a single test out. */
const read = (f: string): string => {
  if (!texts.has(f)) texts.set(f, readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/\r\n/g, '\n'));
  return texts.get(f)!;
};
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const repoFile = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
files().forEach(read);
const SQL = read(FILE);
const code = (sql: string): string => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

/** The last declaration of a function in one file (0222 and others declare some twice). */
function bodyIn(sql: string, name: string): string {
  const start = sql.lastIndexOf(`create or replace function screening_v2.${name}(`);
  if (start === -1) throw new Error(`${name} not declared`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

function newestBefore(name: string): { file: string; body: string } {
  const file = files().filter((f) => f < FILE && declared(read(f)).includes(name)).at(-1);
  if (file === undefined) throw new Error(`${name} has no earlier declaration`);
  return { file, body: bodyIn(read(file), name) };
}

/** The one tag that changes a line: a reply with the AI line in front of it counts as its fixed text too (N70). */
const AI_LINE = /^( *)-- ▼ 0261 times ai line\n(.*) \(wm\.chat_message_id is null or wm\.led\)\n *-- ▲ 0261 times ai line\n/gm;

function stripHunks(body: string): { residue: string; tags: string[] } {
  const tags: string[] = [];
  const first = body.replace(AI_LINE, (_m, _indent: string, before: string) => {
    tags.push('ai line');
    return `${before} wm.chat_message_id is null\n`;
  });
  const residue = first.replace(/^[ \t]*-- ▼ 0261 times ([a-z ]+)\n([\s\S]*?)^[ \t]*-- ▲ 0261 times ([a-z ]+)\n/gm, (_m, open: string, _inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    return '';
  });
  if (/[▼▲] 0261/.test(residue)) throw new Error('unbalanced hunk marker');
  return { residue, tags };
}

const NEW_FUNCTIONS = [
  'whatsapp_natural_times_on', 'set_whatsapp_natural_part', 'whatsapp_natural_time_of', 'whatsapp_natural_asked_time',
  'whatsapp_natural_hold_until', 'whatsapp_natural_slot_code', 'whatsapp_natural_offer', 'whatsapp_natural_when_time',
  'whatsapp_natural_when_hold', 'whatsapp_natural_time_route', 'whatsapp_natural_soft', 'whatsapp_natural_hinglish_on',
  'set_whatsapp_natural_hinglish_switch', 'whatsapp_natural_text_voice', 'whatsapp_natural_voice_for', 'whatsapp_natural_settle_led',
  'whatsapp_natural_callable', 'whatsapp_natural_now_said',
  'whatsapp_said_no', 'whatsapp_natural_team_call', 'whatsapp_natural_freed', 'whatsapp_natural_no_kept',
];

const REDECLARED: [name: string, from: string, tags: string[]][] = [
  ['whatsapp_natural_voice_set', '0260', ['hinglish voice']],
  ['whatsapp_natural_switch_state', '0260', ['state']],
  ['whatsapp_natural_kind', '0260', ['kind', 'no detail']],
  ['whatsapp_natural_else_form', '0260', ['no detail']],
  ['whatsapp_natural_open_ask', '0260', ['hinglish ask']],
  ['whatsapp_natural_wish', '0260', ['wish']],
  ['whatsapp_natural_open_threads', '0260', ['callable']],
  ['whatsapp_natural_once', '0260', ['once']],
  ['whatsapp_natural_tap', '0260', ['no kept', 'now declare', 'now once', 'now again']],
  ['whatsapp_book_gate', '0260', ['said no']],
  ['whatsapp_natural_pick', '0260', ['pick declare', 'pick', 'pick acts', 'pick notice', 'pick quiet']],
  ['whatsapp_natural_route', '0260', ['route declare', 'route', 'route quiet', 'hinglish yes', 'no again', 'no kept', 'no freed', 'booked again']],
  ['whatsapp_natural_claim', '0260', ['claim planned', 'claim', 'hinglish claim', 'team call']],
  ['whatsapp_natural_lexy_claim', '0260', ['hinglish claim']],
  ['whatsapp_natural_settle', '0260', ['settle', 'settle end']],
  ['whatsapp_natural_ack_code', '0260', ['ack']],
  ['whatsapp_book_ask', '0246', ['ask']],
  ['phone_whatsapp_gate', '0246', ['gate']],
  ['whatsapp_natural_history', '0260', ['ai line']],
  ['whatsapp_chat_claim', '0235', ['ai line']],
  ['whatsapp_lexy_chat_claim', '0231', ['ai line']],
];

describe('placement', () => {
  it('owns its number and comes after 0260', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0261_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0260_whatsapp_natural_chat.sql'));
  });

  it('lock_timeout is its first statement', () => {
    expect(code(SQL).split('\n').find((l) => l.trim() !== '')).toBe("set local lock_timeout = '10s';");
  });

  it('N102: every table it changes is locked before the first change, all or none, never waiting', () => {
    const from = SQL.indexOf('-- @locks begin\n');
    const to = SQL.indexOf('-- @locks end\n');
    const block = code(SQL.slice(from, to));
    const changed = new Set([...code(SQL).matchAll(/^\s*(?:alter table|create (?:unique )?index [^;]*? on|create trigger [^;]*? on)\s+screening_v2\.(\w+)/gm)].map((m) => m[1]!));
    const locked = /lock table ([\s\S]*?) in access exclusive mode nowait;/.exec(block)![1]!.split(',').map((t) => t.trim().replace('screening_v2.', ''));
    expect(changed.size).toBe(4);
    expect([...changed].sort()).toEqual([...locked].sort());
    expect(code(SQL.slice(0, from)).trim()).toBe("set local lock_timeout = '10s';");
    // the wait stands outside the block that holds the locks
    expect(block.replace(/\s+/g, ' ')).toMatch(/exit; exception when lock_not_available then .* end if; end; perform pg_sleep\(0\.1\); end loop;/);
    expect(code(SQL).match(/\block table\b/g)).toHaveLength(1);
  });

  it('no update or delete without a where: production refuses it for calls from the API', () => {
    for (const n of declared(SQL)) {
      for (const [stmt] of code(bodyIn(SQL, n)).matchAll(/\b(?:update\s+screening_v2\.\w+(?:\s+\w+)?\s+set|delete\s+from)\b[^;]*;/gi)) expect(stmt, n).toMatch(/\bwhere\b/i);
    }
  });
});

describe('the re-declared functions are their newest earlier body plus marked hunks', () => {
  it.each(REDECLARED)('%s from %s', (name, from, tags) => {
    const old = newestBefore(name);
    expect(old.file.slice(0, 4)).toBe(from);
    const s = stripHunks(bodyIn(SQL, name));
    expect(s.tags.sort()).toEqual([...tags].sort());
    expect(s.residue).toBe(old.body);
  });

  it('declares exactly those and the new ones, each once; no new name existed before', () => {
    expect(declared(SQL).sort()).toEqual([...NEW_FUNCTIONS, ...REDECLARED.map((r) => r[0])].sort());
    const before = files().filter((f) => f < FILE).map(read).join('\n');
    for (const n of NEW_FUNCTIONS) expect(before, n).not.toContain(`function screening_v2.${n}(`);
  });

  it('N49, N112: leaves the planner, the booking entry and every rule of a call alone (N103 adds one exception to the gate)', () => {
    for (const n of ['whatsapp_plan', 'whatsapp_tap_press', 'schedule_phone_appointment', 'whatsapp_record_inbound', 'whatsapp_book_apply',
      'phone_due_row_dialable', 'phone_due_sibling_blocked', 'phone_engagement_reached_dials', 'phone_route_admit', 'admit_phone_attempt']) {
      expect(declared(SQL), n).not.toContain(n);
    }
  });
});

describe('the rules in the text', () => {
  it('N47: ships off, and counts only while natural chat is on', () => {
    expect(SQL).toContain('add column if not exists natural_times_on boolean not null default false,');
    expect(SQL).toContain('add column if not exists natural_hinglish_on boolean not null default false;');
    for (const [fn, col] of [['whatsapp_natural_times_on', 'natural_times_on'], ['whatsapp_natural_hinglish_on', 'natural_hinglish_on']] as const) {
      expect(code(bodyIn(SQL, fn)).replace(/\s+/g, ' '), fn).toMatch(new RegExp(`natural_on and (\\w+\\.)?${col}`));
    }
  });

  it('N112: a "no" to the offer in "I don\'t have that detail" is a goodbye: the database knows exactly those sentences', () => {
    const list = /unnest\(array\[([\s\S]*?)\]\) as x/.exec(code(bodyIn(SQL, 'whatsapp_natural_else_form')))![1]!;
    const known = [...list.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
    expect(known).toEqual(N112_NO_DETAIL_OFFERS);
  });

  it('N112: and they are the sentences the API sends', () => {
    const offers = Object.entries(drafts).filter(([name]) => /^NATURAL_(?:NO_DETAIL_ROLE|ASK_(?:ELSE|WORK|PLACE))/.test(name)).map(([, text]) => text as string);
    expect(offers.sort()).toEqual([...N112_NO_DETAIL_OFFERS].sort());
  });

  it('N8, N80: the database reads the language of a message with the word lists of the API', () => {
    const body = code(bodyIn(SQL, 'whatsapp_natural_text_voice'));
    const quoted = (re: RegExp): string[] => [...re.exec(body)![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort();
    expect(/string_to_array\(\s*'([a-z|]+)', '\|'\)/.exec(body)![1]!.split('|').sort()).toEqual([...HINGLISH_WORD_LIST].sort());
    expect(quoted(/not in \(([^)]+)\)/)).toEqual([...LANGUAGE_NEUTRAL].sort());
    expect(quoted(/v_weak from unnest\(v_words\) w where w in \(([^)]+)\)/)).toEqual([...LANGUAGE_WEAK].sort());
  });

  it('nothing new books, calls, opts out or closes: a hold only makes a call later', () => {
    const fresh = NEW_FUNCTIONS.map((n) => code(bodyIn(SQL, n))).join('\n');
    expect(fresh).not.toMatch(/schedule_phone_appointment|insert\s+into\s+screening_v2\.phone_|update\s+screening_v2\.phone_/);
    expect(fresh).not.toMatch(/set\s+opted_out_at|\banswer\s*=\s*'(yes|no)'\s*,|closed_at\s*=\s*p_|next_eligible_at\s*=/);
  });
});

describe('posture', () => {
  it('security definer with the pinned search_path on every function; no clock is read', () => {
    for (const name of declared(SQL)) {
      const b = bodyIn(SQL, name);
      const head = b.slice(0, b.indexOf('$$'));
      expect(head, name).toContain('security definer');
      expect(head, name).toContain('set search_path = pg_catalog, screening_v2');
      expect(head.match(/\bset\b/g), name).toHaveLength(1);
      expect(code(b), name).not.toMatch(/\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b/i);
    }
    expect(code(SQL)).not.toMatch(/\b(alter\s+(function|role|database|user)|set\s+(role|session)|reset\s+role)\b/i);
  });

  it('writes no row at apply time; every new function is commented and the grant loop covers it', () => {
    let outside = SQL;
    for (const n of declared(SQL)) outside = outside.replace(bodyIn(SQL, n), '');
    expect(code(outside)).not.toMatch(/\b(insert\s+into|update\s+screening_v2\.|delete\s+from)\b/i);
    expect(SQL).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(SQL).toContain("execute format('grant execute on function %s to service_role', f);");
    const loop = SQL.slice(SQL.lastIndexOf('declare f regprocedure;'));
    for (const n of declared(SQL)) {
      expect(n.startsWith('whatsapp_natural_') || n.startsWith('set_whatsapp_natural_') || loop.includes(`'${n}'`), n).toBe(true);
    }
    for (const n of NEW_FUNCTIONS) expect(SQL, n).toMatch(new RegExp(`comment on function screening_v2\\.${n}\\(`));
    expect(SQL).toContain('validate constraint chk_whatsapp_control_events_switch;');
    expect(SQL).toContain("notify pgrst, 'reload schema';");
  });
});

describe('the prod drift checks, the docker harness and CI', () => {
  const list = /CHECKS=\(\n([\s\S]*?)\n\)/.exec(repoFile('scripts/verify-prod-function-drift.sh'))?.[1] ?? '';
  const checks = list.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('"'));
  const DRIFT = ['whatsapp_natural_pick', 'whatsapp_natural_route', 'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim',
    'whatsapp_natural_settle', 'whatsapp_natural_hold_until', 'set_whatsapp_natural_part', 'set_whatsapp_natural_hinglish_switch',
    'whatsapp_natural_settle_led', 'whatsapp_chat_claim', 'whatsapp_lexy_chat_claim', 'whatsapp_said_no', 'whatsapp_book_gate',
    'whatsapp_natural_ack_code', 'whatsapp_book_ask', 'phone_whatsapp_gate'];
  const first = checks.findIndex((c) => c.startsWith(`"screening_v2.${DRIFT[0]}(`));
  it('appends its checks in one block, each token in the new body and in no earlier body', () => {
    const ours = checks.slice(first, first + DRIFT.length).map((c) => /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c)!);
    expect(ours.map((m) => m[1])).toEqual(DRIFT);
    for (const m of ours) {
      expect(code(bodyIn(SQL, m[1]!)), m[0]).toContain(m[2]!);
      expect(m[2], m[0]).not.toContain("'");
      if (!NEW_FUNCTIONS.includes(m[1]!)) expect(newestBefore(m[1]!).body, m[0]).not.toContain(m[2]!);
    }
  });

  it('the checks of before still hold for the bodies declared again here', () => {
    for (const c of checks.slice(0, first)) {
      const m = /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c);
      if (m && declared(SQL).includes(m[1]!)) expect(bodyIn(SQL, m[1]!), c).toContain(m[2]!);
    }
  });

  it('applied twice as the non-superuser role; its scenarios and four two-connection cases run', () => {
    const HARNESS = repoFile('scripts/test-whatsapp-natural.sh');
    expect(HARNESS).toContain("hand_to_migrator 'before 0261'\n    apply_as_migrator \"$f\"\n    apply_as_migrator \"$f\"");
    expect(HARNESS).toContain('0261 must ship with everyday times off');
    expect(HARNESS).toContain('-f /tmp/whatsapp-natural-times.sql');
    expect(HARNESS).toContain('run_sql whatsapp_natural_times_race.sql');
    expect(HARNESS).toContain('[ "$n" -eq 4 ]');
    // N102: beside a worker in either order; given back between the tries; kept until the commit; gives up
    for (const c of ['messages_threads threads_messages', 'given_back', 'kept', 'gives_up']) expect(HARNESS, c).toContain(c);
    expect(HARNESS).toContain('[ "$n" -eq 5 ]');
    const CI = repoFile('.github/workflows/supabase-ci.yml');
    for (const f of ['whatsapp_natural_times_assert.sql', 'whatsapp_natural_times_race.sql']) {
      expect(CI.split(`      - 'app/supabase/tests/${f}'\n`).length - 1, f).toBe(2);
    }
  });

  it('the assert file: one transaction, rolled back, the shared helpers, a scenario per ruling', () => {
    const A = repoFile('app/supabase/tests/whatsapp_natural_times_assert.sql');
    expect(A).toMatch(/\nbegin;\n/);
    expect(A.trimEnd().endsWith('rollback;')).toBe(true);
    expect(A).toContain('\n-- @helpers here\n');
    for (const s of ['T00_N47_switch', 'T01_N47_times_off', 'T02_N16_window', 'T08_soft_no', 'T09_N63_hold', 'T10_N47_hinglish', 'T11_N70_ai_line', 'T15_N103', 'T16_N112', 'T17_N112_no_detail', 'T18_N112_typed_no', 'T19_N128_second_no']) {
      expect(A, s).toContain(`'${s}'`);
    }
  });
});
