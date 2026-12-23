/**
 * 0237 (M047): the thumbs up / down on a Hiku reply, read from the migration's text. (The guard and the
 * constraints are written so that the in-memory store and the route tests mirror them; nothing here runs on
 * Postgres.) These pin what makes the file safe to apply at any time:
 *
 *   1. one new table only: nothing existing is altered, keyed (but the one key below), triggered, dropped or written;
 *   2. RLS on, no policy, revoked from public / anon / authenticated / service_role, then service_role granted
 *      select, insert, update, delete only;
 *   3. the guard function: invoker, search_path pinned, executable by no browser role, refusing what is not a
 *      Hiku text reply of the user's own chat, freezing who / which chat / which message;
 *   4. the one key (message_id to hiku_messages, cascading) and the key's lock, held short by a lock timeout;
 *   5. re-runnable: every CREATE is IF NOT EXISTS or OR REPLACE;
 *   6. the number is free of company: this is the only 0237 file and LF only.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.join(root, 'app/supabase/migrations');
const FILE = '0237_hiku_reply_ratings.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const FLAT = CODE.replace(/\s+/g, ' ').trim();
const OUTSIDE = CODE.replace(/as \$\$[\s\S]*?\$\$;/g, () => 'as $$ $$;');
const OUTSIDE_STATEMENTS = OUTSIDE.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
const GUARD = 'hiku_reply_ratings_guard';
const GUARD_BODY = new RegExp(`function screening_v2\\.${GUARD}\\(\\)[\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`).exec(CODE)?.[1] ?? '';

describe('0237 shape', () => {
  it('is the only 0237 migration and LF only', () => {
    expect(readdirSync(migrations).filter((file) => file.startsWith('0237_'))).toEqual([FILE]);
    expect(readFileSync(path.join(migrations, FILE), 'utf8')).not.toContain('\r');
  });

  it('sets a lock timeout before any DDL and ends by reloading the PostgREST schema', () => {
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.search(/\bcreate\b/));
    expect(CODE.trim().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('creates exactly one table, IF NOT EXISTS, and names no table of its own but hiku_messages (keyed, read) and hiku_conversations (read)', () => {
    expect([...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['hiku_reply_ratings']);
    const named = new Set([...CODE.matchAll(/screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]));
    for (const name of named) expect(['hiku_reply_ratings', GUARD, 'hiku_messages', 'hiku_conversations'], name).toContain(name);
    expect(FLAT).not.toMatch(/\bpublic\.[a-z_]+\b|\bauth\.[a-z_]+\b|\bstorage\./);
    // The two existing tables are only read by the guard, and the one key points at hiku_messages.
    const guardFlat = GUARD_BODY.replace(/\s+/g, ' ');
    expect(guardFlat).toContain('from screening_v2.hiku_messages m join screening_v2.hiku_conversations c on c.id = m.conversation_id');
  });

  it('has no destructive or broad statement; the only trigger is the guard on the new table', () => {
    expect(FLAT).not.toMatch(/\bdrop\b|\btruncate\b|\bdelete from\b|\bcreate trigger\b|\bcreate policy\b|\bsecurity definer\b|\balter (function|schema|default)\b|\bset (role|session)\b/);
    expect(FLAT.match(/\bcreate or replace trigger\b/g)).toHaveLength(1);
    expect(FLAT).toContain(`create or replace trigger trg_${GUARD} before insert or update on screening_v2.hiku_reply_ratings for each row execute function screening_v2.${GUARD}();`);
    const alters = OUTSIDE_STATEMENTS.filter((s) => s.startsWith('alter '));
    expect(alters).toEqual(['alter table screening_v2.hiku_reply_ratings enable row level security']);
    expect(OUTSIDE_STATEMENTS.filter((s) => /^(insert|update|delete)\b/.test(s))).toEqual([]);
    // Nothing that needs a superuser: no custom SET clause on a function except the pinned search path, no extension, no role.
    expect(FLAT).not.toMatch(/\bcreate (extension|role|user)\b|\bcreate or replace function [^;]*\bset (?!search_path)/);
  });

  it('is re-runnable', () => {
    for (const s of OUTSIDE_STATEMENTS.filter((x) => x.startsWith('create '))) {
      expect(s, s.slice(0, 80)).toMatch(/^create (table if not exists|(unique )?index if not exists|or replace function|or replace trigger) /);
    }
  });

  it('locks the table and the guard down', () => {
    expect(FLAT).not.toContain('grant all');
    expect(FLAT).not.toMatch(/grant execute/);
    const t = 'hiku_reply_ratings';
    expect(FLAT).toContain(`alter table screening_v2.${t} enable row level security;`);
    expect(FLAT).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated;`);
    expect(FLAT).toContain(`revoke all on screening_v2.${t} from service_role;`);
    expect(FLAT).toContain(`grant select, insert, update, delete on screening_v2.${t} to service_role;`);
    expect(FLAT).toContain(`comment on table screening_v2.${t} is`);
    const header = new RegExp(`create or replace function screening_v2\\.${GUARD}\\(\\)[\\s\\S]*?as \\$\\$`).exec(CODE)?.[0] ?? '';
    expect(header).toContain('set search_path = pg_catalog, screening_v2');
    expect(FLAT).toContain(`revoke all on function screening_v2.${GUARD}() from public, anon, authenticated;`);
  });

  it('keys the rating to its reply and to nothing else, one rating per user and reply', () => {
    expect(CODE.match(/\breferences\b/g)).toHaveLength(1);
    expect(FLAT).toContain('message_id uuid not null references screening_v2.hiku_messages (id) on delete cascade');
    expect(FLAT).toContain('constraint uq_hiku_reply_ratings_user_message unique (user_id, message_id)');
  });

  it('guards the insert (a Hiku text reply of the user\'s own chat) and freezes the identity on update', () => {
    expect(GUARD_BODY).toContain("r.author <> 'hiku' or r.kind <> 'text' or r.owner_id <> new.user_id");
    expect(GUARD_BODY).toContain('m.id = new.message_id and m.conversation_id = new.conversation_id');
    expect(GUARD_BODY).toContain("errcode = 'P0001'");
    expect(GUARD_BODY).toContain('hiku_rating_not_reply');
    expect(GUARD_BODY).toContain('hiku_rating_frozen');
    for (const col of ['user_id', 'conversation_id', 'message_id', 'created_at']) expect(GUARD_BODY).toContain(`new.${col} is distinct from old.${col}`);
    // The real seq of the reply overrides whatever the API sent.
    expect(GUARD_BODY).toContain('new.message_seq := r.seq');
    // The insert's times are the database's, not the caller's.
    expect(GUARD_BODY).toContain('new.created_at := now();');
    expect(GUARD_BODY).toContain('new.updated_at := now();');
  });

  it('caps every stored value', () => {
    expect(FLAT).toContain("rating in ('up', 'down')");
    expect(FLAT).toContain("rating = 'down' and length(note) between 1 and 500");
    expect(FLAT).toContain("note ~ '[^[:space:]]' and note !~ '[[:cntrl:]]'");
    expect(FLAT).toContain('length(model_reported) between 1 and 100');
    expect(FLAT).toContain("engine in ('step', 'continuous')");
    expect(FLAT).toContain('length(agent_name) between 1 and 40');
  });

  it('indexes the admin read, the chat read and the key\'s cascade', () => {
    expect(FLAT).toContain('idx_hiku_reply_ratings_recent on screening_v2.hiku_reply_ratings (updated_at desc, id desc)');
    expect(FLAT).toContain('idx_hiku_reply_ratings_rating_recent on screening_v2.hiku_reply_ratings (rating, updated_at desc, id desc)');
    expect(FLAT).toContain('idx_hiku_reply_ratings_chat on screening_v2.hiku_reply_ratings (user_id, conversation_id)');
    expect(FLAT).toContain('idx_hiku_reply_ratings_message on screening_v2.hiku_reply_ratings (message_id)');
  });

  it('keeps the note column in step with what the API stores (the same 500-character cap)', () => {
    const api = readFileSync(path.join(root, 'app/api/src/lib/hiku/feedback-store.ts'), 'utf8');
    expect(api).toContain('export const HIKU_RATING_NOTE_MAX = 500;');
  });
});
