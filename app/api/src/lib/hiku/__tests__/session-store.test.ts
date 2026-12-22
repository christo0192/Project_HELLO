/**
 * Calibration slice 2 (0220): the stored CLI session of a chat. The owner rule, the epoch and erase-all rule for
 * the erasure, the idle sweep, and the Supabase store's queries (owner in every one).
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { MemoryHikuSessionStore, createSupabaseHikuSessionStore } from '../session-store.js';
import { sweepHiku } from '../sweeper.js';
import { MemoryHikuStore } from '../memory-store.js';

const OWNER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const CHAT = '00000000-0000-4000-8000-0000000000c1';
const session = (over: Partial<Parameters<MemoryHikuSessionStore['put']>[0]> = {}) => ({
  conversationId: CHAT, ownerId: OWNER, sessionId: '00000000-0000-4000-8000-0000000000e1', cliVersion: '2.1.347',
  dataB64: 'H4sI', bytes: 10, sha256: 'a'.repeat(64), cumulativeUsd: 0.25, lastSeq: 4, ...over,
});

describe('MemoryHikuSessionStore', () => {
  it('reads only for the owner; another owner is refused', async () => {
    const store = new MemoryHikuSessionStore();
    expect(await store.put(session(), 0)).toBe('stored');
    expect((await store.get(CHAT, OWNER))?.cumulativeUsd).toBe(0.25);
    expect(await store.get(CHAT, OTHER)).toBeNull();
    expect(await store.put(session({ ownerId: OTHER }), 0)).toBe('not_owner');
  });

  it('peek gives everything but the blob, and only to the owner', async () => {
    const store = new MemoryHikuSessionStore();
    await store.put(session(), 0);
    const meta = await store.peek(CHAT, OWNER);
    expect(meta).toMatchObject({ sessionId: '00000000-0000-4000-8000-0000000000e1', bytes: 10, lastSeq: 4, cumulativeUsd: 0.25, sha256: 'a'.repeat(64), cliVersion: '2.1.347' });
    expect(meta).toHaveProperty('lastUsedAt');
    expect(meta).not.toHaveProperty('dataB64');
    expect(await store.peek(CHAT, OTHER)).toBeNull();
    expect(await store.peek('00000000-0000-4000-8000-0000000000c9', OWNER)).toBeNull();
  });

  it('review 3: any erasure deletes every session and a run that read the old epoch stores nothing', async () => {
    const store = new MemoryHikuSessionStore();
    const epoch = await store.epoch();
    await store.put(session(), epoch);
    await store.put(session({ conversationId: '00000000-0000-4000-8000-0000000000c2' }), epoch);
    expect(store.eraseAll()).toBe(2);
    expect(store.sessions.size).toBe(0);
    expect(await store.put(session(), epoch)).toBe('stale');
    expect(await store.get(CHAT, OWNER)).toBeNull();
    expect(await store.put(session(), await store.epoch())).toBe('stored');
  });

  it('the sweeper drops sessions idle 30 days, and only those', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const sessions = new MemoryHikuSessionStore(() => now);
    await sessions.put(session(), 0);
    now += 29 * 86_400_000;
    await sessions.put(session({ conversationId: '00000000-0000-4000-8000-0000000000c2' }), 0);
    now += 2 * 86_400_000;
    const result = await sweepHiku({ store: new MemoryHikuStore(), clock: () => now, sessions });
    expect(result.sessionsDropped).toBe(1);
    expect(sessions.sessions.has(CHAT)).toBe(false);
  });

  it('a failed idle sweep is counted, not thrown', async () => {
    const result = await sweepHiku({ store: new MemoryHikuStore(), sessions: { dropIdle: async () => { throw new Error('down'); } } });
    expect(result.errors).toBeGreaterThanOrEqual(1);
  });
});

describe('createSupabaseHikuSessionStore', () => {
  function fakeClient(putAnswer: unknown = 'stored') {
    const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
    const chain = (table: string, rows: unknown[] = []) => {
      const q: Record<string, unknown> = {};
      for (const op of ['select', 'eq', 'limit', 'delete']) {
        q[op] = (...args: unknown[]) => { calls.push({ table, op, args }); return q; };
      }
      // A thenable query, as supabase-js builders are.
      Object.defineProperty(q, 'then', { value: (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null }) });
      return q;
    };
    const rpc = vi.fn(async (fn: string) => ({ data: fn === 'hiku_session_put' ? putAnswer : 3, error: null }));
    const client = {
      from: (table: string) => chain(table, table === 'hiku_sessions'
        ? [{ conversation_id: CHAT, owner_id: OWNER, session_id: 's', cli_version: '2.1.347', data_b64: 'x', bytes: 1, sha256: 'a'.repeat(64), cumulative_usd: '0.5', last_seq: 2, last_used_at: 't' }]
        : [{ epoch: 7 }]),
      rpc,
    };
    return { client: client as unknown as SupabaseClient, calls, rpc };
  }

  it('every read and delete carries the chat and the owner', async () => {
    const { client, calls } = fakeClient();
    const store = createSupabaseHikuSessionStore(client);
    expect((await store.get(CHAT, OWNER))?.cumulativeUsd).toBe(0.5);
    await store.drop(CHAT, OWNER);
    const eqs = calls.filter((c) => c.op === 'eq').map((c) => c.args);
    expect(eqs).toEqual([['conversation_id', CHAT], ['owner_id', OWNER], ['conversation_id', CHAT], ['owner_id', OWNER]]);
  });

  it('peek selects an explicit column list without data_b64, for the chat and the owner', async () => {
    const { client, calls } = fakeClient();
    const store = createSupabaseHikuSessionStore(client);
    const meta = await store.peek(CHAT, OWNER);
    expect(meta).toMatchObject({ sessionId: 's', bytes: 1, cumulativeUsd: 0.5, lastSeq: 2 });
    expect(meta).not.toHaveProperty('dataB64');
    const select = calls.find((c) => c.op === 'select');
    expect(String(select?.args[0])).not.toContain('data_b64');
    expect(String(select?.args[0])).not.toBe('*');
    expect(String(select?.args[0]).split(',').map((c) => c.trim()).sort()).toEqual(['bytes', 'cli_version', 'conversation_id', 'cumulative_usd', 'last_seq', 'last_used_at', 'owner_id', 'session_id', 'sha256']);
    expect(calls.filter((c) => c.op === 'eq').map((c) => c.args)).toEqual([['conversation_id', CHAT], ['owner_id', OWNER]]);
  });

  it('writes only through hiku_session_put with the epoch; reads the epoch row; the idle sweep is the 0220 function', async () => {
    const { client, rpc } = fakeClient('stale');
    const store = createSupabaseHikuSessionStore(client);
    expect(await store.epoch()).toBe(7);
    expect(await store.put(session(), 7)).toBe('stale');
    expect(rpc).toHaveBeenCalledWith('hiku_session_put', expect.objectContaining({ p_conversation_id: CHAT, p_owner_id: OWNER, p_epoch: 7 }));
    expect(await store.dropIdle('2026-11-01T00:00:00.000Z')).toBe(3);
    expect(rpc).toHaveBeenCalledWith('hiku_sessions_drop_idle', { p_before: '2026-11-01T00:00:00.000Z' });
    await expect(createSupabaseHikuSessionStore(fakeClient('odd').client).put(session(), 7)).rejects.toThrow();
  });
});
