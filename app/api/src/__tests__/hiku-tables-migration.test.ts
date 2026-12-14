/**
 * 0196 (M047 S2): the Ask Hiku tables, read from the migration's text. Rows, constraints, the functions and
 * their limits run on real Postgres in app/supabase/tests/hiku_tables_assert.sql (scripts/test-hiku-tables.sh,
 * inside supabase-check, which also races the slot claim and the one-open-window index from parallel
 * sessions). These pin what makes the file safe to apply at any time and what the API will rely on:
 *
 *   1. new hiku_* tables only: nothing existing is altered, keyed, triggered, dropped or written, and no
 *      phone object is named; the one trigger is the guard on the new hiku_pending_actions;
 *   2. every table: RLS on, no policy, revoked from public / anon / authenticated / service_role, then
 *      service_role granted select, insert, update, delete only (no truncate);
 *   3. every function: SECURITY INVOKER, search_path pinned, executable by service_role only (the
 *      trigger function by nobody directly);
 *   4. keys only between the new tables, and none from the 400-day action record to a chat or a turn;
 *   5. re-runnable: every CREATE is IF NOT EXISTS or OR REPLACE, the one INSERT is ON CONFLICT DO NOTHING;
 *   6. the rulings it carries: digest unchecked by default (R2), the R1 baseline, IST budgets (R17), the
 *      allowance and overage reading (R18, R24), credential expiry (R21).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.join(root, 'app/supabase/migrations');
const FILE = '0196_hiku_chat_tables.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const FLAT = CODE.replace(/\s+/g, ' ').trim();
/** Everything outside the function bodies (between dollar quotes). */
const OUTSIDE = CODE.replace(/as \$\$[\s\S]*?\$\$;/g, () => 'as $$ $$;');
const OUTSIDE_STATEMENTS = OUTSIDE.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
/** The code without its string literals (the table comments mention candidates in prose). */
const IDENTIFIERS = CODE.replace(/'(?:[^']|'')*'/g, "''");

const TABLES = [
  'hiku_conversations',
  'hiku_messages',
  'hiku_turns',
  'hiku_turn_steps',
  'hiku_tool_calls',
  'hiku_pending_actions',
  'hiku_test_windows',
  'hiku_attachments',
  'hiku_reports',
  'hiku_runtime_state',
];
const GUARD = 'hiku_pending_actions_guard';
const FUNCTIONS: Record<string, string> = {
  hiku_append_message: 'uuid, text, text, text, jsonb, uuid, uuid',
  hiku_enqueue_turn: 'uuid, uuid, uuid, text, text, text, text, text, integer, integer, integer',
  hiku_claim_turn_slot: 'uuid, text, integer, integer, integer',
  hiku_renew_turn_lease: 'uuid, text, integer',
  hiku_decide_pending_action: 'uuid, uuid, text, text, text',
  hiku_budget_usage: 'uuid, timestamptz',
};

const tableBody = (name: string): string => {
  const match = new RegExp(`create table if not exists screening_v2\\.${name} \\(([\\s\\S]*?)\\n\\);`).exec(CODE);
  expect(match, name).not.toBeNull();
  return (match as RegExpExecArray)[1];
};

describe('0196 shape', () => {
  it('is the only 0196 migration', () => {
    expect(readdirSync(migrations).filter((file) => file.startsWith('0196_'))).toEqual([FILE]);
  });

  it('sets a lock timeout before any DDL', () => {
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.search(/\bcreate\b/));
  });

  it('creates exactly the ten hiku tables, each IF NOT EXISTS', () => {
    expect([...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(TABLES);
    expect(CODE.match(/\bcreate table\b/g)).toHaveLength(TABLES.length);
  });

  it('names no schema object that is not its own (nothing existing is touched)', () => {
    const named = new Set([...CODE.matchAll(/screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]));
    for (const name of named) expect(name, name).toMatch(/^hiku_/);
    expect(FLAT).not.toMatch(/\bpublic\.[a-z_]+\b|\bauth\.[a-z_]+\b|\bstorage\./);
    expect(IDENTIFIERS).not.toMatch(/phone|call_sessions|candidates\b|ashby_|roles\(/);
  });

  it('has no destructive or broad statement and no trigger or policy', () => {
    expect(FLAT).not.toMatch(/\bdrop\b|\btruncate\b|\bdelete from\b|\bcreate trigger\b|\bcreate policy\b|\bsecurity definer\b|\balter (function|schema|default)\b/);
    // Exactly one trigger, CREATE OR REPLACE, on the new hiku_pending_actions.
    expect(FLAT.match(/\bcreate or replace trigger\b/g)).toHaveLength(1);
    expect(FLAT).toContain(
      `create or replace trigger trg_hiku_pending_actions_guard before insert or update or delete on screening_v2.hiku_pending_actions for each row execute function screening_v2.${GUARD}();`,
    );
    // The only ALTERs switch row level security on for a new table.
    const alters = OUTSIDE_STATEMENTS.filter((s) => s.startsWith('alter '));
    expect(alters).toHaveLength(TABLES.length);
    for (const s of alters) expect(s).toMatch(/^alter table screening_v2\.hiku_[a-z_]+ enable row level security$/);
    // Top-level writes: only the runtime singleton, re-runnable.
    const writes = OUTSIDE_STATEMENTS.filter((s) => /^(insert|update|delete)\b/.test(s));
    expect(writes).toEqual([
      'insert into screening_v2.hiku_runtime_state (singleton) values (true) on conflict (singleton) do nothing',
    ]);
  });

  it('is re-runnable: every index IF NOT EXISTS, every function OR REPLACE', () => {
    const creates = OUTSIDE_STATEMENTS.filter((s) => s.startsWith('create '));
    for (const s of creates) {
      expect(s, s.slice(0, 80)).toMatch(/^create (table if not exists|(unique )?index if not exists|or replace function|or replace trigger) /);
    }
    expect(creates.filter((s) => s.includes(' index '))).toHaveLength(26);
  });

  it('locks down every table: RLS on, no policy, browser roles revoked, service_role select/insert/update/delete', () => {
    expect(FLAT).not.toContain('grant all');
    for (const t of TABLES) {
      expect(FLAT).toContain(`alter table screening_v2.${t} enable row level security;`);
      expect(FLAT).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated;`);
      expect(FLAT).toContain(`revoke all on screening_v2.${t} from service_role;`);
      expect(FLAT).toContain(`grant select, insert, update, delete on screening_v2.${t} to service_role;`);
      expect(FLAT).toContain(`comment on table screening_v2.${t} is`);
    }
    expect(FLAT).not.toMatch(/grant [a-z ,]+ to [a-z_, ]*\b(anon|authenticated|public)\b/);
  });

  it('pins every function: invoker, search_path, service_role only, documented', () => {
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]).sort())
      .toEqual([...Object.keys(FUNCTIONS), GUARD].sort());
    const guardHeader = new RegExp(`create or replace function screening_v2\\.${GUARD}\\(\\)[\\s\\S]*?as \\$\\$`).exec(CODE)?.[0] ?? '';
    expect(guardHeader).toContain('set search_path = pg_catalog, screening_v2');
    expect(guardHeader).not.toContain('security definer');
    expect(FLAT).toContain(`revoke all on function screening_v2.${GUARD}() from public, anon, authenticated;`);
    expect(FLAT).not.toMatch(new RegExp(`grant execute on function screening_v2\\.${GUARD}`));
    for (const [fn, args] of Object.entries(FUNCTIONS)) {
      const header = new RegExp(`create or replace function screening_v2\\.${fn}\\([\\s\\S]*?as \\$\\$`).exec(CODE)?.[0] ?? '';
      expect(header, fn).toContain('set search_path = pg_catalog, screening_v2');
      expect(header, fn).not.toContain('security definer');
      expect(FLAT).toContain(`revoke all on function screening_v2.${fn}(${args}) from public, anon, authenticated;`);
      expect(FLAT).toContain(`grant execute on function screening_v2.${fn}(${args}) to service_role;`);
      expect(FLAT).toContain(`comment on function screening_v2.${fn}(${args}) is`);
    }
  });

  it('serialises the queue and the slot claim on one advisory transaction lock', () => {
    const key = "pg_advisory_xact_lock(hashtextextended('screening_v2.hiku_turn_slots', 0))";
    expect(CODE.split(key)).toHaveLength(3);
    for (const fn of ['hiku_enqueue_turn', 'hiku_claim_turn_slot']) {
      const body = new RegExp(`function screening_v2\\.${fn}\\([\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`).exec(CODE)?.[1] ?? '';
      expect(body, fn).toContain(key);
    }
  });

  it('keys only between the new tables, never from the action record to a chat or a turn', () => {
    const keys = [...CODE.matchAll(/^\s*([a-z_]+)\s+uuid[^,\n]*references screening_v2\.([a-z_]+)\(id\)( on delete (cascade|set null))?/gm)]
      .map((m) => `${m[1]}->${m[2]}:${m[4] ?? 'none'}`);
    expect(keys).toEqual([
      'conversation_id->hiku_conversations:cascade', // hiku_messages
      'conversation_id->hiku_conversations:cascade', // hiku_turns
      'turn_id->hiku_turns:cascade', // hiku_turn_steps
      'tool_call_id->hiku_tool_calls:cascade', // hiku_pending_actions
      'pending_action_id->hiku_pending_actions:set null', // hiku_test_windows
      'conversation_id->hiku_conversations:cascade', // hiku_attachments
    ]);
    expect(CODE.match(/\breferences\b/g)).toHaveLength(6);
    for (const t of ['hiku_tool_calls', 'hiku_pending_actions', 'hiku_test_windows', 'hiku_reports']) {
      const body = tableBody(t);
      expect(body, t).not.toMatch(/references screening_v2\.hiku_(conversations|turns)\b/);
    }
  });

  it('guards hiku_pending_actions in the database: pending inserts only, frozen shown columns, forward-only decisions, frozen decision, no early delete', () => {
    const body = new RegExp(`function screening_v2\\.${GUARD}\\(\\)[\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`).exec(CODE)?.[1] ?? '';
    expect(body).toContain("if tg_op = 'INSERT' then");
    expect(body).toContain(
      "new.state is distinct from 'pending' or new.decided_by is not null or new.decided_at is not null\n       or new.result is not null or not (new.expires_at > new.created_at)",
    );
    expect(body).toContain('hiku_pending_action_insert_not_pending');
    for (const col of ['tool_call_id', 'conversation_id', 'user_id', 'tool', 'args', 'args_hash', 'preview', 'preview_hash', 'expires_at', 'created_at']) {
      expect(body, col).toContain(`new.${col} is distinct from old.${col}`);
    }
    expect(body).toContain("(old.state = 'pending' and new.state in ('confirmed', 'declined', 'expired'))");
    expect(body).toContain("(old.state = 'confirmed' and new.state in ('executed', 'failed', 'superseded'))");
    expect(body).toContain('new.decided_by is distinct from old.decided_by or new.decided_at is distinct from old.decided_at');
    expect(body).toContain("old.created_at > now() - interval '400 days'");
    expect(tableBody('hiku_pending_actions')).toContain(
      "state not in ('confirmed', 'executed', 'failed', 'superseded') or decided_at < expires_at",
    );
    const decide = /function screening_v2\.hiku_decide_pending_action\([\s\S]*?as \$\$([\s\S]*?)\$\$;/.exec(CODE)?.[1] ?? '';
    expect(decide).toContain('v_now := clock_timestamp();');
    expect(decide).toContain('if v_action.expires_at <= v_now then');
    expect(decide.replace(/--.*$/gm, '')).not.toMatch(/\bnow\(\)/);
  });

  it('enforces the one-at-a-time invariants with partial unique indexes', () => {
    expect(FLAT).toContain(
      "create unique index if not exists uq_hiku_turns_one_active_per_conversation on screening_v2.hiku_turns (conversation_id) where state in ('queued', 'running');",
    );
    expect(FLAT).toContain(
      "create unique index if not exists uq_hiku_pending_actions_one_per_conversation on screening_v2.hiku_pending_actions (conversation_id) where state = 'pending';",
    );
    expect(FLAT).toContain(
      "create unique index if not exists uq_hiku_test_windows_one_open_per_mapping on screening_v2.hiku_test_windows (mapping_id) where state = 'open';",
    );
    expect(FLAT).toContain(
      'create unique index if not exists uq_hiku_messages_client_message on screening_v2.hiku_messages (conversation_id, client_message_id) where client_message_id is not null;',
    );
    expect(tableBody('hiku_tool_calls')).toContain('constraint uq_hiku_tool_calls_position unique (turn_id, step, idx)');
    expect(tableBody('hiku_messages')).toContain('constraint uq_hiku_messages_seq unique (conversation_id, seq)');
  });

  it('carries the rulings', () => {
    expect(tableBody('hiku_conversations')).toMatch(/digest_opt_in\s+boolean not null default false/); // R2 / Q7
    expect(tableBody('hiku_test_windows')).toContain('check (baseline_others = 0)'); // R1
    expect(CODE).toContain("at time zone 'Asia/Kolkata'"); // R17 budgets per IST day
    for (const col of ['safety_stops', 'allowance_utilization', 'allowance_type', 'allowance_resets_at', 'using_overage', 'overage_status']) {
      expect(tableBody('hiku_turn_steps'), col).toContain(col); // R18, R24
    }
    for (const col of ['allowance_utilization', 'allowance_using_overage', 'credential_expires_at', 'login_state']) {
      expect(tableBody('hiku_runtime_state'), col).toContain(col); // R18, R21, R24
    }
    expect(tableBody('hiku_turns')).toMatch(/effort_requested\s+text not null/); // R16
    expect(tableBody('hiku_attachments')).toContain("check (scan_status in ('clean'))");
  });

  it('ends by reloading the PostgREST schema', () => {
    expect(CODE.trim().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is executed on real Postgres in supabase-check', () => {
    const runner = path.join(root, 'scripts/test-hiku-tables.sh');
    expect(existsSync(runner)).toBe(true);
    expect(readFileSync(runner, 'utf8')).toContain('app/supabase/tests/hiku_tables_assert.sql');
    expect(readFileSync(path.join(root, 'scripts/supabase-test.sh'), 'utf8')).toContain('bash scripts/test-hiku-tables.sh');
    const ci = readFileSync(path.join(root, '.github/workflows/supabase-ci.yml'), 'utf8');
    expect(ci.split("- 'scripts/test-hiku-tables.sh'")).toHaveLength(3);
  });
});
