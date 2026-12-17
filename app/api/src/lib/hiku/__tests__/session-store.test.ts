/**
 * Calibration slice 2 (0219): the stored CLI session of a chat. The owner rule, the candidates it names for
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
const CAND = '00000000-0000-4000-8000-0000000000a1';
const session = (over: Partial<Parameters<MemoryHikuSessionStore['put']>[0]> = {}) => ({
  conversationId: CHAT, ownerId: OWNER, sessionId: '00000000-0000-4000-8000-0000000000e1', cliVersion: '2.1.347',
  dataB64: 'H4sI', bytes: 10, sha256: 'a'.repeat(64), cumulativeUsd: 0.25, lastSeq: 4, ...over,
});

describe('MemoryHikuSessionStore', () => {
  it('reads only for the owner; another owner cannot overwrite it', async () => {
    const store = new MemoryHikuSessionStore();
    await store.put(session(), [CAND, 'not-a-uuid']);
    expect((await store.get(CHAT, OWNER))?.cumulativeUsd).toBe(0.25);
    expect(await store.get(CHAT, OTHER)).toBeNull();
    await expect(store.put(session({ ownerId: OTHER }), [])).rejects.toThrow();
    expect([...store.candidates.get(CHAT)!]).toEqual([CAND]);
  });

  it('the erasure deletes every session naming the candidate', async () => {
    const store = new MemoryHikuSessionStore();
    await store.put(session(), [CAND]);
    await store.put(session({ conversationId: '00000000-0000-4000-8000-0000000000c2' }), []);
    expect(store.eraseCandidate(CAND.toUpperCase())).toBe(1);
    expect(await store.get(CHAT, OWNER)).toBeNull();
    expect(store.sessions.size).toBe(1);
  });

  it('the sweeper drops sessions idle 30 days, and only those', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const sessions = new MemoryHikuSessionStore(() => now);
    await sessions.put(session(), []);
    now += 29 * 86_400_000;
    await sessions.put(session({ conversationId: '00000000-0000-4000-8000-0000000000c2' }), []);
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
  function fakeClient() {
    const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
    const chain = (table: string, rows: unknown[] = []) => {
      const q: Record<string, unknown> = {};
      for (const op of ['select', 'eq', 'limit', 'upsert', 'delete']) {
        q[op] = (...args: unknown[]) => { calls.push({ table, op, args }); return q; };
      }
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null });
      return q;
    };
    const client = {
      from: (table: string) => chain(table, table === 'hiku_sessions' ? [{ conversation_id: CHAT, owner_id: OWNER, session_id: 's', cli_version: '2.1.347', data_b64: 'x', bytes: 1, sha256: 'a'.repeat(64), cumulative_usd: '0.5', last_seq: 2, last_used_at: 't' }] : []),
      rpc: vi.fn(async () => ({ data: 3, error: null })),
    };
    return { client: client as unknown as SupabaseClient, calls, rpc: client.rpc };
  }

  it('every read and delete carries the chat and the owner', async () => {
    const { client, calls } = fakeClient();
    const store = createSupabaseHikuSessionStore(client);
    expect((await store.get(CHAT, OWNER))?.cumulativeUsd).toBe(0.5);
    await store.drop(CHAT, OWNER);
    const eqs = calls.filter((c) => c.op === 'eq').map((c) => c.args);
    expect(eqs).toEqual([['conversation_id', CHAT], ['owner_id', OWNER], ['conversation_id', CHAT], ['owner_id', OWNER]]);
  });

  it('put upserts the session, then the candidates it names; the idle sweep is the 0219 function', async () => {
    const { client, calls, rpc } = fakeClient();
    const store = createSupabaseHikuSessionStore(client);
    await store.put(session(), [CAND, CAND]);
    const upserts = calls.filter((c) => c.op === 'upsert');
    expect(upserts.map((c) => c.table)).toEqual(['hiku_sessions', 'hiku_session_candidates']);
    expect(upserts[1].args[0]).toEqual([{ conversation_id: CHAT, candidate_id: CAND }]);
    expect(await store.dropIdle('2026-11-01T00:00:00.000Z')).toBe(3);
    expect(rpc).toHaveBeenCalledWith('hiku_sessions_drop_idle', { p_before: '2026-11-01T00:00:00.000Z' });
  });
});
