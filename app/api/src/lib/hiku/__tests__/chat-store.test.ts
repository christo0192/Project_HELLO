/**
 * The chat store against the Hiku tables migration, with no database: every table, column and RPC
 * it uses exists; it never deletes; it calls no database function (the decline of a pending card is
 * lib/hiku/confirm.ts through the engine store, S4); the memory store mirrors it.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseHikuChatStore, MemoryHikuChatStore } from '../chat-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { HIKU_MIGRATION_URL, USER_ID } from './helpers.js';

const MIGRATION = readFileSync(HIKU_MIGRATION_URL, 'utf8');
const NOW = '2026-12-14T08:00:00.000Z';

function tables(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const m of MIGRATION.matchAll(/create table if not exists screening_v2\.(\w+) \(\n([\s\S]*?)\n\);/g)) {
    const cols = new Set<string>();
    for (const line of m[2].split('\n')) {
      const c = /^\s{2}([a-z_]+)\s+[a-z]/.exec(line);
      if (c && c[1] !== 'constraint') cols.add(c[1]);
    }
    out.set(m[1], cols);
  }
  return out;
}

interface Op { table: string; kind: string; columns: string[]; filters: string[]; eqs: Record<string, unknown> }

function fakeClient(rpcAnswer: unknown = 'declined', rpcError: unknown = null, conversationOver: Record<string, unknown> = {}) {
  const ops: Op[] = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const conversation = { id: 'c', owner_id: 'u', title: 'New chat', kind: 'other', status: 'active', role_id: null, mapping_id: null, last_seq: '2', created_at: NOW, last_message_at: NOW, ...conversationOver };
  const rows: Record<string, Record<string, unknown>> = {
    hiku_conversations: conversation,
    hiku_messages: { id: 'm', conversation_id: 'c', seq: 1, author: 'user', kind: 'text', body: 'x', card: null, turn_id: null, created_at: NOW },
    hiku_turns: { id: 't', conversation_id: 'c', user_id: 'u', trigger: 'message', state: 'queued', steps: 0, machine_id: 'm1', lease_until: NOW, cancel_requested_at: null, error_code: null, created_at: NOW, started_at: null, finished_at: null },
    hiku_pending_actions: { id: 'pa', tool: 'x.y', expires_at: NOW },
  };
  function builder(table: string) {
    let op: Op | null = null;
    let single = false;
    const cols = (s: string) => s.split(',').map((c) => c.trim()).filter(Boolean);
    const api: Record<string, unknown> = {
      select(c = '*') { if (!op) { op = { table, kind: 'select', columns: cols(c), filters: [], eqs: {} }; ops.push(op); } else op.columns.push(...cols(c)); return api; },
      insert(v: Record<string, unknown>) { op = { table, kind: 'insert', columns: Object.keys(v), filters: [], eqs: {} }; ops.push(op); return api; },
      update(v: Record<string, unknown>) { op = { table, kind: 'update', columns: Object.keys(v), filters: [], eqs: {} }; ops.push(op); return api; },
      delete() { op = { table, kind: 'delete', columns: [], filters: [], eqs: {} }; ops.push(op); return api; },
      order(c: string) { op!.filters.push(c); return api; },
      limit() { return api; },
      maybeSingle() { single = true; return api; },
      single() { single = true; return api; },
      then(resolve: (v: unknown) => unknown) {
        const row = rows[table] ?? {};
        // The fake answers the row only when every equality the store asked for holds for the columns the row has.
        const matched = Object.entries(op?.eqs ?? {}).every(([c, v]) => !(c in row) || row[c] === v);
        const data = matched ? (single ? row : [row]) : single ? null : [];
        return Promise.resolve({ data, error: null, count: matched ? 3 : 0 }).then(resolve);
      },
    };
    api.eq = (c: string, v: unknown) => { op!.filters.push(c); op!.eqs[c] = v; return api; };
    for (const name of ['in', 'is', 'gt', 'lt', 'lte', 'gte']) api[name] = (c: string) => { op!.filters.push(c); return api; };
    return api;
  }
  const client = {
    from: (t: string) => builder(t),
    rpc: async (name: string, args: Record<string, unknown>) => { rpcs.push({ name, args }); return { data: rpcAnswer, error: rpcError }; },
  };
  return { client: client as unknown as SupabaseClient, ops, rpcs };
}

describe('createSupabaseHikuChatStore against the migration', () => {
  it('touches only existing tables and columns, never deletes, and sends the decide arguments', async () => {
    const { client, ops, rpcs } = fakeClient();
    const store = createSupabaseHikuChatStore(client);
    expect(await store.createConversation({ ownerId: 'u', kind: 'setup_christy', title: 'T' })).toMatchObject({ id: 'c', lastSeq: 2 });
    expect(await store.listConversations('u', 50)).toHaveLength(1);
    expect(await store.getConversation('c')).toMatchObject({ ownerId: 'u' });
    expect(await store.countActiveConversations('u')).toBe(3);
    expect(await store.archiveConversation('c', 'u')).toMatchObject({ id: 'c' });
    const archive = ops.find((o) => o.kind === 'update' && o.table === 'hiku_conversations');
    expect(archive?.columns).toEqual(expect.arrayContaining(['status', 'archived_at']));
    expect(archive?.filters).toEqual(expect.arrayContaining(['id', 'owner_id', 'status']));
    expect(await store.renameConversation('c', 'u', 'A new name')).toMatchObject({ id: 'c' });
    expect(await store.setAutoTitle('c', 'u', 'From the first message')).toBe(true);
    expect(await store.firstUserTexts(['c'])).toEqual(new Map([['c', 'x']]));
    expect(await store.firstUserTexts([])).toEqual(new Map());
    const titleWrites = ops.filter((o) => o.kind === 'update' && o.table === 'hiku_conversations' && o.columns[0] === 'title');
    expect(titleWrites).toHaveLength(2);
    // Both only on the owner's active chat; the automatic name also only while the title is still the default.
    expect(titleWrites[0].filters).toEqual(expect.arrayContaining(['id', 'owner_id', 'status']));
    expect(titleWrites[1].filters).toEqual(expect.arrayContaining(['id', 'owner_id', 'status', 'title']));
    expect(await store.listMessagesAfter('c', 0, 100)).toHaveLength(1);
    expect(await store.messageByClientId('c', 'x')).toEqual({ id: 'm', seq: 1 });
    expect(await store.activeTurn('c')).toMatchObject({ id: 't' });
    const t = tables();
    for (const op of ops) {
      expect(op.kind).not.toBe('delete');
      for (const c of [...op.columns, ...op.filters]) expect(t.get(op.table)?.has(c), `${op.table}.${c}`).toBe(true);
    }
    // S4: the chat store neither reads nor decides pending cards (that is lib/hiku/confirm.ts through
    // the engine store, the one decline path), so it calls no function at all.
    expect(rpcs).toEqual([]);
  });
});

describe('the conditional name updates really are conditional', () => {
  it('rename and hide only match the owner and an active chat; the automatic name only a default title', async () => {
    const mine = createSupabaseHikuChatStore(fakeClient().client);
    expect(await mine.renameConversation('c', 'u', 'Mine')).toMatchObject({ id: 'c' });
    expect(await mine.renameConversation('c', 'someone-else', 'Taken')).toBeNull();
    expect(await mine.setAutoTitle('c', 'someone-else', 'Taken')).toBe(false);
    expect(await mine.archiveConversation('c', 'someone-else')).toBeNull();
    // A typed title is not the default: the automatic name matches nothing.
    const typed = createSupabaseHikuChatStore(fakeClient('declined', null, { title: 'Typed by a person' }).client);
    expect(await typed.setAutoTitle('c', 'u', 'Auto')).toBe(false);
    expect(await typed.renameConversation('c', 'u', 'Renamed')).toMatchObject({ id: 'c' });
    // A hidden chat is renamed by nobody and named by nobody.
    const hidden = createSupabaseHikuChatStore(fakeClient('declined', null, { status: 'archived' }).client);
    expect(await hidden.renameConversation('c', 'u', 'x')).toBeNull();
    expect(await hidden.setAutoTitle('c', 'u', 'x')).toBe(false);
  });
});

describe('MemoryHikuChatStore', () => {
  it('creates, lists by recency, reads after a seq, archives', async () => {
    let now = Date.parse(NOW);
    const mem = new MemoryHikuStore(() => now);
    const chats = new MemoryHikuChatStore(mem);
    const a = await chats.createConversation({ ownerId: USER_ID, kind: 'question', title: 'A' });
    now += 1000;
    const b = await chats.createConversation({ ownerId: USER_ID, kind: 'other', title: 'B' });
    await chats.createConversation({ ownerId: 'someone-else', kind: 'other', title: 'C' });
    expect((await chats.listConversations(USER_ID, 10)).map((c) => c.title)).toEqual(['B', 'A']);
    now += 1000;
    await mem.appendMessage({ conversationId: a.id, author: 'user', kind: 'text', body: 'one', clientMessageId: '33333333-3333-4333-8333-333333333333' });
    await mem.appendMessage({ conversationId: a.id, author: 'hiku', kind: 'text', body: 'two' });
    expect((await chats.listConversations(USER_ID, 10)).map((c) => c.title)).toEqual(['A', 'B']);
    expect((await chats.listMessagesAfter(a.id, 1, 10)).map((m) => m.body)).toEqual(['two']);
    expect(await chats.messageByClientId(a.id, '33333333-3333-4333-8333-333333333333')).toMatchObject({ seq: 1 });
    expect(await chats.messageByClientId(b.id, '33333333-3333-4333-8333-333333333333')).toBeNull();
    expect(await chats.countActiveConversations(USER_ID)).toBe(2);
    expect(await chats.archiveConversation(b.id, 'someone-else')).toBeNull();
    expect(await chats.archiveConversation(b.id, USER_ID)).toMatchObject({ id: b.id, status: 'archived' });
    expect(await chats.archiveConversation(b.id, USER_ID)).toBeNull();
    expect(await chats.countActiveConversations(USER_ID)).toBe(1);
    expect((await chats.listConversations(USER_ID, 10)).map((c) => c.title)).toEqual(['A']);
  });
});

describe('MemoryHikuChatStore names', () => {
  it('renames only the owner\'s active chat; the automatic name only over the default title; first user texts', async () => {
    const mem = new MemoryHikuStore(() => Date.parse(NOW));
    const chats = new MemoryHikuChatStore(mem);
    const a = await chats.createConversation({ ownerId: USER_ID, kind: 'other', title: 'New chat' });
    const typed = await chats.createConversation({ ownerId: USER_ID, kind: 'other', title: 'My own name' });
    expect(await chats.setAutoTitle(a.id, 'someone-else', 'Nope')).toBe(false);
    expect(await chats.setAutoTitle(typed.id, USER_ID, 'Auto')).toBe(false);
    expect((await chats.getConversation(typed.id))?.title).toBe('My own name');
    expect(await chats.setAutoTitle(a.id, USER_ID, 'Auto')).toBe(true);
    // Written once: the next automatic name finds a title that is no longer the default.
    expect(await chats.setAutoTitle(a.id, USER_ID, 'Second')).toBe(false);
    expect(await chats.renameConversation(a.id, 'someone-else', 'Taken')).toBeNull();
    expect(await chats.renameConversation(a.id, USER_ID, 'Renamed')).toMatchObject({ title: 'Renamed' });
    await chats.archiveConversation(a.id, USER_ID);
    expect(await chats.renameConversation(a.id, USER_ID, 'Late')).toBeNull();
    expect((await chats.getConversation(a.id))?.title).toBe('Renamed');

    await mem.appendMessage({ conversationId: typed.id, author: 'hiku', kind: 'text', body: 'a notice first' });
    await mem.appendMessage({ conversationId: typed.id, author: 'user', kind: 'text', body: 'the real first question' });
    await mem.appendMessage({ conversationId: typed.id, author: 'user', kind: 'text', body: 'second' });
    const b = await chats.createConversation({ ownerId: USER_ID, kind: 'other', title: 'New chat' });
    expect(await chats.firstUserTexts([typed.id, b.id])).toEqual(new Map([[typed.id, 'the real first question']]));
  });
});
