/**
 * 0202 (M047 slice M): Ask Hiku's hiring memory and "My Hiku agents", read from the migration's text. Rows,
 * constraints, the guards and the limits run on real Postgres in app/supabase/tests/hiku_mine_assert.sql
 * (scripts/test-hiku-mine.sh, inside supabase-check, which also races the limits from parallel sessions).
 * These pin what makes the file safe to apply at any time:
 *
 *   1. three new hiku_* tables only: nothing existing is altered, keyed, triggered, dropped or written;
 *   2. every table: RLS on, no policy, revoked from public / anon / authenticated / service_role, then
 *      service_role granted select, insert, update, delete only;
 *   3. the guard functions: invoker, search_path pinned, executable by no browser role; each limit under a
 *      per-owner advisory transaction lock;
 *   4. the one key (chat agent -> agent, by id AND owner) and no key to an existing table;
 *   5. re-runnable: every CREATE is IF NOT EXISTS or OR REPLACE.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.join(root, 'app/supabase/migrations');
const FILE = '0202_hiku_memory_and_agents.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const FLAT = CODE.replace(/\s+/g, ' ').trim();
const OUTSIDE = CODE.replace(/as \$\$[\s\S]*?\$\$;/g, () => 'as $$ $$;');
const OUTSIDE_STATEMENTS = OUTSIDE.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);

const TABLES = ['hiku_memories', 'hiku_user_agents', 'hiku_chat_agents'];
const GUARDS = ['hiku_memories_guard', 'hiku_user_agents_guard', 'hiku_chat_agents_guard'];

const fnBody = (name: string): string => new RegExp(`function screening_v2\\.${name}\\(\\)[\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`).exec(CODE)?.[1] ?? '';

describe('0202 shape', () => {
  it('is the only 0202 migration and LF only', () => {
    expect(readdirSync(migrations).filter((file) => file.startsWith('0202_'))).toEqual([FILE]);
    expect(readFileSync(path.join(migrations, FILE), 'utf8')).not.toContain('\r');
  });

  it('sets a lock timeout before any DDL and ends by reloading the PostgREST schema', () => {
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.search(/\bcreate\b/));
    expect(CODE.trim().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('creates exactly the three tables, each IF NOT EXISTS, and names nothing that is not its own but hiku_conversations (read only)', () => {
    expect([...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(TABLES);
    const named = new Set([...CODE.matchAll(/screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]));
    for (const name of named) expect([...TABLES, ...GUARDS, 'hiku_conversations'], name).toContain(name);
    // hiku_conversations is only read, in the chat-agent guard.
    expect(FLAT.split('screening_v2.hiku_conversations')).toHaveLength(2);
    expect(fnBody('hiku_chat_agents_guard')).toContain('select 1 from screening_v2.hiku_conversations c');
    expect(FLAT).not.toMatch(/\bpublic\.[a-z_]+\b|\bauth\.[a-z_]+\b|\bstorage\./);
  });

  it('has no destructive or broad statement; the only triggers are the three guards on the new tables', () => {
    expect(FLAT).not.toMatch(/\bdrop\b|\btruncate\b|\bdelete from\b|\bcreate trigger\b|\bcreate policy\b|\bsecurity definer\b|\balter (function|schema|default)\b/);
    expect(FLAT.match(/\bcreate or replace trigger\b/g)).toHaveLength(3);
    for (const [i, t] of TABLES.entries()) {
      expect(FLAT).toContain(`create or replace trigger trg_${GUARDS[i]} before insert or update on screening_v2.${t} for each row execute function screening_v2.${GUARDS[i]}();`);
    }
    const alters = OUTSIDE_STATEMENTS.filter((s) => s.startsWith('alter '));
    expect(alters).toHaveLength(TABLES.length);
    for (const s of alters) expect(s).toMatch(/^alter table screening_v2\.hiku_[a-z_]+ enable row level security$/);
    expect(OUTSIDE_STATEMENTS.filter((s) => /^(insert|update|delete)\b/.test(s))).toEqual([]);
  });

  it('is re-runnable', () => {
    for (const s of OUTSIDE_STATEMENTS.filter((x) => x.startsWith('create '))) {
      expect(s, s.slice(0, 80)).toMatch(/^create (table if not exists|(unique )?index if not exists|or replace function|or replace trigger) /);
    }
  });

  it('locks down every table and every guard', () => {
    expect(FLAT).not.toContain('grant all');
    expect(FLAT).not.toMatch(/grant execute/);
    for (const t of TABLES) {
      expect(FLAT).toContain(`alter table screening_v2.${t} enable row level security;`);
      expect(FLAT).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated;`);
      expect(FLAT).toContain(`revoke all on screening_v2.${t} from service_role;`);
      expect(FLAT).toContain(`grant select, insert, update, delete on screening_v2.${t} to service_role;`);
      expect(FLAT).toContain(`comment on table screening_v2.${t} is`);
    }
    for (const g of GUARDS) {
      const header = new RegExp(`create or replace function screening_v2\\.${g}\\(\\)[\\s\\S]*?as \\$\\$`).exec(CODE)?.[0] ?? '';
      expect(header, g).toContain('set search_path = pg_catalog, screening_v2');
      expect(FLAT).toContain(`revoke all on function screening_v2.${g}() from public, anon, authenticated;`);
    }
  });

  it('holds the limits under a per-owner advisory transaction lock', () => {
    const mem = fnBody('hiku_memories_guard');
    expect(mem).toContain("pg_advisory_xact_lock(hashtextextended('hiku_memories:' || new.owner_id::text, 0))");
    expect(mem).toContain('>= 200');
    const agents = fnBody('hiku_user_agents_guard');
    expect(agents).toContain("pg_advisory_xact_lock(hashtextextended('hiku_user_agents:' || new.owner_id::text, 0))");
    expect(agents).toContain('>= 100');
    expect(agents).toContain('>= 50');
    for (const body of [mem, agents]) expect(body).toContain('hiku_owner_frozen');
  });

  it('keys a chat agent to an agent by id and owner, and nothing to an existing table', () => {
    expect(CODE.match(/\breferences\b/g)).toHaveLength(1);
    expect(FLAT).toContain('foreign key (agent_id, owner_id) references screening_v2.hiku_user_agents (id, owner_id) on delete cascade');
    expect(FLAT).toContain('constraint uq_hiku_user_agents_id_owner unique (id, owner_id)');
  });

  it('caps every stored size', () => {
    expect(FLAT).toContain('length(text) between 1 and 400');
    expect(FLAT).toContain('length(name) between 1 and 40');
    expect(FLAT).toContain('length(description) <= 120');
    expect(FLAT).toContain('length(instructions) between 1 and 4000');
    expect(FLAT).toContain('jsonb_array_length(inputs) <= 4');
    expect(FLAT).toContain("areas ?& array['candidates', 'agents', 'calling', 'ashby', 'reports', 'actions']");
    expect(FLAT).toContain('create unique index if not exists uq_hiku_memories_owner_text on screening_v2.hiku_memories (owner_id, lower(text));');
  });

  it('is executed on real Postgres in supabase-check', () => {
    const runner = path.join(root, 'scripts/test-hiku-mine.sh');
    expect(existsSync(runner)).toBe(true);
    expect(readFileSync(runner, 'utf8')).toContain('app/supabase/tests/hiku_mine_assert.sql');
    expect(readFileSync(path.join(root, 'scripts/supabase-test.sh'), 'utf8')).toContain('bash scripts/test-hiku-mine.sh');
    const ci = readFileSync(path.join(root, '.github/workflows/supabase-ci.yml'), 'utf8');
    expect(ci.split("- 'scripts/test-hiku-mine.sh'")).toHaveLength(3);
  });
});
