/**
 * The chat store against the Hiku tables migration, with no database: every table, column and RPC
 * argument it uses exists; it never deletes; the decline is the migration's decide function with
 * ('decline', 'new_message'); the memory store mirrors it.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseHikuChatStore, HIKU_CHAT_RPC_ARGS, MemoryHikuChatStore } from '../chat-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { HikuStoreError } from '../store.js';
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

function functionParams(name: string): string[] {
  const m = new RegExp(`create or replace function screening_v2\\.${name}\\(([\\s\\S]*?)\\)\\s*\\nreturns`).exec(MIGRATION);
  return m ? m[1].split(',').map((p) => p.trim().split(/\s+/)[0]).filter(Boolean) : [];
}

interface Op { table: string; kind: string; columns: string[]; filters: string[] }

function fakeClient(rpcAnswer: unknown = 'declined', rpcError: unknown = null) {
  const ops: Op[] = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const conversation = { id: 'c', owner_id: 'u', title: 'New chat', kind: 'other', status: 'active', role_id: null, mapping_id: null, last_seq: '2', created_at: NOW, last_message_at: NOW };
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
      select(c = '*') { if (!op) { op = { table, kind: 'select', columns: cols(c), filters: [] }; ops.push(op); } else op.columns.push(...cols(c)); return api; },
      insert(v: Record<string, unknown>) { op = { table, kind: 'insert', columns: Object.keys(v), filters: [] }; ops.push(op); return api; },
      update(v: Record<string, unknown>) { op = { table, kind: 'update', columns: Object.keys(v), filters: [] }; ops.push(op); return api; },
      delete() { op = { table, kind: 'delete', columns: [], filters: [] }; ops.push(op); return api; },
      order(c: string) { op!.filters.push(c); return api; },
      limit() { return api; },
      maybeSingle() { single = true; return api; },
      single() { single = true; return api; },
      then(resolve: (v: unknown) => unknown) { const row = rows[table] ?? {}; return Promise.resolve({ data: single ? row : [row], error: null, count: 3 }).then(resolve); },
    };
    for (const name of ['eq', 'in', 'is', 'gt', 'lt', 'lte', 'gte']) api[name] = (c: string) => { op!.filters.push(c); return api; };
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
    expect(await store.listMessagesAfter('c', 0, 100)).toHaveLength(1);
    expect(await store.messageByClientId('c', 'x')).toEqual({ id: 'm', seq: 1 });
    expect(await store.activeTurn('c')).toMatchObject({ id: 't' });
    expect(await store.pendingCard('c')).toEqual({ id: 'pa', tool: 'x.y', expiresAt: NOW });
    expect(await store.declineForNewMessage('pa', 'u')).toBe('declined');
    const t = tables();
    for (const op of ops) {
      expect(op.kind).not.toBe('delete');
      for (const c of [...op.columns, ...op.filters]) expect(t.get(op.table)?.has(c), `${op.table}.${c}`).toBe(true);
    }
    expect(rpcs).toEqual([{ name: 'hiku_decide_pending_action', args: { p_action_id: 'pa', p_user_id: 'u', p_decision: 'decline', p_decided_by: 'new_message', p_preview_hash: null } }]);
    expect(Object.keys(rpcs[0].args)).toEqual([...HIKU_CHAT_RPC_ARGS.hiku_decide_pending_action]);
    expect(functionParams('hiku_decide_pending_action')).toEqual([...HIKU_CHAT_RPC_ARGS.hiku_decide_pending_action]);
  });

  it('sanitises errors and refuses an unknown decide answer', async () => {
    await expect(createSupabaseHikuChatStore(fakeClient('weird').client).declineForNewMessage('pa', 'u')).rejects.toThrow(new HikuStoreError('hiku_store_pending_decide'));
    await expect(createSupabaseHikuChatStore(fakeClient(null, { code: 'XX', message: 'private words' }).client).declineForNewMessage('pa', 'u'))
      .rejects.toThrow(new HikuStoreError('hiku_store_pending_decide'));
  });
});

describe('MemoryHikuChatStore', () => {
  it('creates, lists by recency, reads after a seq, and declines a pending card once', async () => {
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
    mem.pendingActions.push({ id: 'p1', conversationId: a.id, toolCallId: 'tc', userId: USER_ID, tool: 'x.y', args: {}, argsHash: 'h', preview: {}, previewHash: 'ph', expiresAt: new Date(now + 60_000).toISOString(), state: 'pending', decidedBy: null, decidedAt: null, createdAt: NOW });
    expect(await chats.pendingCard(a.id)).toMatchObject({ id: 'p1' });
    expect(await chats.declineForNewMessage('p1', 'other')).toBe('not_found');
    expect(await chats.declineForNewMessage('p1', USER_ID)).toBe('declined');
    expect(await chats.declineForNewMessage('p1', USER_ID)).toBe('already_decided');
    expect(await chats.pendingCard(a.id)).toBeNull();
    expect(await chats.countActiveConversations(USER_ID)).toBe(2);
    expect(await chats.archiveConversation(b.id, 'someone-else')).toBeNull();
    expect(await chats.archiveConversation(b.id, USER_ID)).toMatchObject({ id: b.id, status: 'archived' });
    expect(await chats.archiveConversation(b.id, USER_ID)).toBeNull();
    expect(await chats.countActiveConversations(USER_ID)).toBe(1);
    expect((await chats.listConversations(USER_ID, 10)).map((c) => c.title)).toEqual(['A']);
  });
});
