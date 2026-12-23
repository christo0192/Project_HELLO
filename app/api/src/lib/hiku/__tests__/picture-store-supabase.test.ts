/**
 * The Supabase picture store (migration 0241): every query it makes, through a recording stand-in for the client. Pins
 * that EVERY read and write carries the owner and the chat, that the claim is ONE conditional update (free and fresh, or
 * held by this same client id), that release only touches what this id holds, that deleting is for unsent pictures
 * only, and how bytes cross PostgREST (`\x` hex).
 */
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { bytesFromPostgrest, createSupabaseHikuPictureStore } from '../picture-store.js';
import { HIKU_PICTURES_PENDING_TTL_MS } from '../pictures.js';

type Call = [method: string, ...args: unknown[]];

/** A stand-in whose every query chain records its calls and answers `answer`. */
function fake(answers: Array<{ data?: unknown; error?: unknown; count?: number }> = []) {
  const queries: Array<{ table: string; calls: Call[] }> = [];
  const client = {
    from(table: string) {
      const q = { table, calls: [] as Call[] };
      queries.push(q);
      const answer = answers[queries.length - 1] ?? { data: [], error: null };
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'is', 'gte', 'lt', 'or', 'order', 'limit']) {
        chain[m] = (...args: unknown[]) => { q.calls.push([m, ...args]); return chain; };
      }
      chain.single = () => { q.calls.push(['single']); return Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null }); };
      chain.maybeSingle = () => { q.calls.push(['maybeSingle']); return Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null }); };
      chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve({ data: answer.data ?? [], error: answer.error ?? null, count: answer.count ?? 0 }).then(res, rej);
      return chain;
    },
  } as unknown as SupabaseClient;
  return { client, queries };
}

const OWNER = '11111111-1111-4111-8111-111111111111';
const CHAT = '22222222-2222-4222-8222-222222222222';
const MSG = '33333333-3333-4333-8333-333333333333';
const P1 = '44444444-4444-4444-8444-444444444444';
const P2 = '55555555-5555-4555-8555-555555555555';
const NOW = Date.parse('2026-12-23T10:00:00.000Z');
const CUTOFF = new Date(NOW - HIKU_PICTURES_PENDING_TTL_MS).toISOString();
const has = (calls: Call[], ...want: Call) => calls.some((c) => c.length === want.length && c.every((x, i) => JSON.stringify(x) === JSON.stringify(want[i])));
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, mime: 'image/png', bytes: 4, width: 10, height: 10, ...extra });

describe('the Supabase picture store', () => {
  it('insert: the bytes go as \\x hex, scan_status clean, owner and chat on the row', async () => {
    const { client, queries } = fake([{ data: { id: P1, created_at: '2026-12-23T10:00:00Z' } }]);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    await store.insert({ conversationId: CHAT, ownerId: OWNER, mime: 'image/png', bytes: 4, width: 10, height: 10, sha256: 'a'.repeat(64), data: Buffer.from([1, 2, 3, 255]) });
    const insert = queries[0].calls.find((c) => c[0] === 'insert') as Call;
    expect(insert[1]).toMatchObject({ conversation_id: CHAT, owner_id: OWNER, mime: 'image/png', scan_status: 'clean', data: '\\x010203ff' });
    expect(bytesFromPostgrest('\\x010203ff')).toEqual(Buffer.from([1, 2, 3, 255]));
    expect(() => bytesFromPostgrest('not hex text')).toThrow();
  });

  it('every read and write carries the owner AND the chat', async () => {
    const answers = [{ count: 2 }, { data: [row(P1)] }, { data: [row(P1)] }, {}, { data: [row(P1)] }, {}, { data: row(P1, { data: '\\x01020304', model_refused: false }) }, { data: [row(P1, { data: '\\x01020304' })] }];
    const { client, queries } = fake(answers);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    await store.countPending(CHAT, OWNER);
    await store.expireUnclaimed(CHAT, OWNER);
    await store.claim([P1], OWNER, CHAT, MSG);
    await store.release([P1], OWNER, CHAT, MSG);
    await store.deleteUnclaimed(P1, OWNER, CHAT);
    await store.markRefused([P1], OWNER, CHAT);
    await store.read(P1, OWNER, CHAT);
    await store.readMany([P1], OWNER, CHAT);
    expect(queries).toHaveLength(8);
    for (const q of queries) {
      expect(q.table).toBe('hiku_pictures');
      expect(has(q.calls, 'eq', 'owner_id', OWNER), JSON.stringify(q.calls)).toBe(true);
      expect(has(q.calls, 'eq', 'conversation_id', CHAT), JSON.stringify(q.calls)).toBe(true);
    }
  });

  it('claim: ONE conditional update, free-and-fresh or held by this same id, returning what it took', async () => {
    const { client, queries } = fake([{ data: [row(P2), row(P1)] }]);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    const refs = await store.claim([P1, P2], OWNER, CHAT, MSG);
    expect(refs?.map((r) => r.id)).toEqual([P1, P2]);
    expect(queries).toHaveLength(1);
    const calls = queries[0].calls;
    expect(has(calls, 'update', { claimed_by: MSG })).toBe(true);
    expect(has(calls, 'in', 'id', [P1, P2])).toBe(true);
    expect(has(calls, 'or', `and(claimed_by.is.null,created_at.gte.${CUTOFF}),claimed_by.eq.${MSG}`)).toBe(true);
    expect(calls.some((c) => c[0] === 'select')).toBe(true); // `returning`
  });

  it('claim: fewer rows than asked is refused and what was taken is let go (only what this id holds)', async () => {
    const { client, queries } = fake([{ data: [row(P1)] }, {}]);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    expect(await store.claim([P1, P2], OWNER, CHAT, MSG)).toBeNull();
    expect(queries).toHaveLength(2);
    const release = queries[1].calls;
    expect(has(release, 'update', { claimed_by: null })).toBe(true);
    expect(has(release, 'in', 'id', [P1])).toBe(true);
    expect(has(release, 'eq', 'claimed_by', MSG)).toBe(true);
  });

  it('claim refuses a bad id, a duplicate, more than four and an empty list without a query', async () => {
    const { client, queries } = fake();
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    expect(await store.claim([], OWNER, CHAT, MSG)).toBeNull();
    expect(await store.claim([P1, P1], OWNER, CHAT, MSG)).toBeNull();
    expect(await store.claim(['x'], OWNER, CHAT, MSG)).toBeNull();
    expect(await store.claim([P1, P2, P1, P2, P1], OWNER, CHAT, MSG)).toBeNull();
    expect(await store.claim([P1], OWNER, CHAT, 'not-a-uuid')).toBeNull();
    expect(queries).toHaveLength(0);
  });

  it('release only touches what this client id holds; delete only unsent; expiry only unsent and past the hour; pending only fresh', async () => {
    const { client, queries } = fake([{}, { data: [{ id: P1 }] }, { data: [{ id: P1 }, { id: P2 }] }, { count: 3 }]);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    await store.release([P1], OWNER, CHAT, MSG);
    expect(await store.deleteUnclaimed(P1, OWNER, CHAT)).toBe(true);
    expect(await store.expireUnclaimed(CHAT, OWNER)).toBe(2);
    expect(await store.countPending(CHAT, OWNER)).toBe(3);
    expect(has(queries[0].calls, 'eq', 'claimed_by', MSG)).toBe(true);
    expect(has(queries[1].calls, 'is', 'claimed_by', null)).toBe(true);
    expect(queries[1].calls.some((c) => c[0] === 'delete')).toBe(true);
    expect(has(queries[2].calls, 'is', 'claimed_by', null)).toBe(true);
    expect(has(queries[2].calls, 'lt', 'created_at', CUTOFF)).toBe(true);
    expect(has(queries[3].calls, 'is', 'claimed_by', null)).toBe(true);
    expect(has(queries[3].calls, 'gte', 'created_at', CUTOFF)).toBe(true);
  });

  it('a database error is a stable code, never the database\'s words', async () => {
    const { client } = fake([{ error: { message: 'relation "hiku_pictures" does not exist: secret detail' } }]);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    await expect(store.countPending(CHAT, OWNER)).rejects.toMatchObject({ code: 'hiku_store_pictures_read' });
  });

  it('reads back the refused flag with the bytes', async () => {
    const { client } = fake([{ data: row(P1, { data: '\\x01020304', model_refused: true }) }]);
    const store = createSupabaseHikuPictureStore(client, () => NOW);
    const found = await store.read(P1, OWNER, CHAT);
    expect(found?.refused).toBe(true);
    expect(found?.data).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});
