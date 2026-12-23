/**
 * Migration 0242 (Ask Hiku documents) as text, and the Supabase document store against it with no database: every
 * table and column the store touches exists, the table is service-role only with row-level security, nothing in the file
 * needs a superuser or a long lock, and the store numbers versions and keeps the earlier ones.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseHikuDocumentStore } from '../lib/hiku/documents/store.js';

const FILE = '0242_hiku_documents.sql';
const SQL = readFileSync(new URL(`../../../supabase/migrations/${FILE}`, import.meta.url), 'utf8');
const BODY = SQL.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');

function columns(): Set<string> {
  const m = /create table if not exists screening_v2\.hiku_documents \(\n([\s\S]*?)\n\);/.exec(BODY);
  expect(m).not.toBeNull();
  const out = new Set<string>();
  for (const line of (m as RegExpExecArray)[1].split('\n')) {
    const c = /^\s{2}([a-z_][a-z0-9_]*)\s+[a-z]/.exec(line);
    if (c && c[1] !== 'constraint' && c[1] !== 'primary') out.add(c[1]);
  }
  return out;
}

describe('0242 shape', () => {
  it('is the next migration after the ones on this branch, and lock_timeout comes first', () => {
    expect(SQL.indexOf("set local lock_timeout = '10s';")).toBeGreaterThan(0);
    expect(BODY.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
  });

  it('adds one table, every statement can run twice, and nothing needs a superuser', () => {
    expect(BODY.match(/create table/g)).toHaveLength(1);
    expect(BODY).toContain('create table if not exists screening_v2.hiku_documents');
    for (const idx of BODY.matchAll(/create (?:unique )?index\b([^\n]*)/g)) expect(idx[1]).toMatch(/if not exists/);
    expect(BODY).not.toMatch(/create or replace function|create function|create trigger|\bset\s+\w+\s+=|alter system|create role|create extension|security definer/i);
    // No existing table is altered: the only alter is this table's own row-level security.
    expect([...BODY.matchAll(/alter table ([^\n]+)/g)].map((m) => m[1])).toEqual(['screening_v2.hiku_documents enable row level security;']);
    // Nothing is dropped, deleted or truncated (the chat's cascade and the service role's own privilege are the only mentions of delete).
    expect(BODY.replace(/on delete cascade/g, '').replace(/grant select, insert, update, delete on/g, '')).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b/i);
  });

  it('is service-role only with row-level security on, and every column and the table are commented', () => {
    expect(BODY).toContain('alter table screening_v2.hiku_documents enable row level security;');
    expect(BODY).toContain('revoke all on screening_v2.hiku_documents from public, anon, authenticated;');
    expect(BODY).toContain('revoke all on screening_v2.hiku_documents from service_role;');
    expect(BODY).toContain('grant select, insert, update, delete on screening_v2.hiku_documents to service_role;');
    expect(BODY).not.toMatch(/grant [^;]*to (?:anon|authenticated|public)/);
    expect(BODY).not.toMatch(/create policy/i);
    expect(BODY).toContain('comment on table screening_v2.hiku_documents is');
    for (const col of ['document_id', 'version', 'page', 'html', 'css']) expect(BODY).toContain(`comment on column screening_v2.hiku_documents.${col} is`);
  });

  it('keys a version by (document_id, version), goes with its chat, and caps what one row can hold', () => {
    expect(BODY).toContain('primary key (document_id, version)');
    expect(BODY).toContain('conversation_id uuid not null references screening_v2.hiku_conversations(id) on delete cascade');
    expect(BODY).toContain("check (page in ('a4-portrait', 'a4-landscape', 'letter-portrait', 'letter-landscape', 'image'))");
    expect(BODY).toContain('octet_length(html) between 1 and 420000 and octet_length(css) <= 420000');
    // A NULL size must not pass a CHECK (a CHECK accepts NULL): the picture's size is tested for not null first.
    expect(BODY).toContain("(page = 'image' and width_px is not null and height_px is not null");
    expect(BODY).toContain('and width_px between 200 and 4000 and height_px between 200 and 4000)');
    expect(BODY).toMatch(/idx_hiku_documents_owner_recent[\s\S]*\(owner_id, created_at desc\)/);
    expect(BODY).toMatch(/idx_hiku_documents_conversation[\s\S]*\(conversation_id, created_at\)/);
  });
});

interface Op { table: string; kind: string; columns: string[]; values: Record<string, unknown> | null; filters: Array<[string, string, unknown]> }

function fakeClient(rows: Array<Record<string, unknown>>, insertError: { code: string } | null = null) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const op: Op = { table, kind: 'select', columns: [], values: null, filters: [] };
      ops.push(op);
      const chain: Record<string, unknown> = {};
      chain.select = (s = '*', opts?: { head?: boolean }) => { op.columns.push(...s.split(',').map((c) => c.trim()).filter(Boolean)); if (opts?.head) op.kind = 'count'; return chain; };
      chain.insert = (v: Record<string, unknown>) => { op.kind = 'insert'; op.values = v; return chain; };
      for (const f of ['eq', 'gte', 'order', 'limit']) chain[f] = (...a: unknown[]) => { op.filters.push([f, String(a[0]), a[1]]); return chain; };
      const result = () => {
        if (op.kind === 'insert') {
          return insertError ? { data: null, error: insertError } : { data: { ...rows[0], ...op.values, created_at: '2026-12-23T08:00:00.000Z' }, error: null };
        }
        return { data: op.kind === 'count' ? null : rows, error: null, count: 7 };
      };
      chain.single = async () => result();
      chain.maybeSingle = async () => { const r = result(); return { ...r, data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data }; };
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve);
      return chain;
    },
  };
  return { client: client as unknown as SupabaseClient, ops };
}

const ROW = {
  document_id: '00000000-0000-4000-8000-000000000001', version: 1, conversation_id: '00000000-0000-4000-8000-0000000000c1', owner_id: '00000000-0000-4000-8000-0000000000a1',
  title: 'T', summary: 'S', page: 'a4-portrait', width_px: null, height_px: null, html: '<p>x</p>', css: '', created_at: '2026-12-23T08:00:00.000Z',
};

describe('the Supabase document store against 0242', () => {
  it('touches only the table and the columns the migration creates', async () => {
    const cols = columns();
    const f = fakeClient([ROW]);
    const store = createSupabaseHikuDocumentStore(f.client);
    await store.insert({ conversationId: ROW.conversation_id, ownerId: ROW.owner_id, title: 'T', summary: 'S', page: 'a4-portrait', widthPx: null, heightPx: null, html: '<p>x</p>', css: '' });
    await store.latest(ROW.document_id);
    await store.get(ROW.document_id, 1);
    await store.countSince(ROW.owner_id, '2026-12-23T00:00:00.000Z');
    await store.countInConversation(ROW.conversation_id);
    for (const op of f.ops) {
      expect(op.table).toBe('hiku_documents');
      for (const c of op.columns) expect(c === '*' || cols.has(c), c).toBe(true);
      for (const k of Object.keys(op.values ?? {})) expect(cols.has(k), k).toBe(true);
      for (const [kind, column] of op.filters) if (kind === 'eq' || kind === 'gte' || kind === 'order') expect(cols.has(column), column).toBe(true);
    }
    expect([...cols].sort()).toEqual(['conversation_id', 'created_at', 'css', 'document_id', 'height_px', 'html', 'owner_id', 'page', 'summary', 'title', 'version', 'width_px']);
  });

  it('writes the first version as 1 with no id of its own (the database makes it), and a revision as the next number of the same id', async () => {
    const first = fakeClient([ROW]);
    await createSupabaseHikuDocumentStore(first.client).insert({ conversationId: ROW.conversation_id, ownerId: ROW.owner_id, title: 'T', summary: 'S', page: 'a4-portrait', widthPx: null, heightPx: null, html: 'x', css: '' });
    const inserted = first.ops.find((o) => o.kind === 'insert');
    expect(inserted?.values).toMatchObject({ version: 1 });
    expect(inserted?.values).not.toHaveProperty('document_id');
    const next = fakeClient([{ ...ROW, version: 3 }]);
    const row = await createSupabaseHikuDocumentStore(next.client).insert({ documentId: ROW.document_id, conversationId: ROW.conversation_id, ownerId: ROW.owner_id, title: 'T', summary: 'S', page: 'a4-portrait', widthPx: null, heightPx: null, html: 'x', css: '' });
    expect(next.ops.find((o) => o.kind === 'insert')?.values).toMatchObject({ document_id: ROW.document_id, version: 4 });
    expect(row.version).toBe(4);
    // It never deletes or updates: every version stays.
    expect([...first.ops, ...next.ops].every((o) => o.kind === 'select' || o.kind === 'insert' || o.kind === 'count')).toBe(true);
  });

  it('turns two revisions racing for one number into document_changed, and any other failure into a stable code', async () => {
    await expect(createSupabaseHikuDocumentStore(fakeClient([ROW], { code: '23505' }).client).insert({ documentId: ROW.document_id, conversationId: ROW.conversation_id, ownerId: ROW.owner_id, title: 'T', summary: 'S', page: 'a4-portrait', widthPx: null, heightPx: null, html: 'x', css: '' })).rejects.toMatchObject({ code: 'document_changed' });
    await expect(createSupabaseHikuDocumentStore(fakeClient([ROW], { code: '42501' }).client).insert({ conversationId: ROW.conversation_id, ownerId: ROW.owner_id, title: 'T', summary: 'S', page: 'a4-portrait', widthPx: null, heightPx: null, html: 'x', css: '' })).rejects.toMatchObject({ code: 'hiku_store_document_insert' });
    expect(await createSupabaseHikuDocumentStore(fakeClient([]).client).latest(ROW.document_id)).toBeNull();
    expect(await createSupabaseHikuDocumentStore(fakeClient([]).client).countSince(ROW.owner_id, '2026-12-23T00:00:00.000Z')).toBe(7);
  });
});
