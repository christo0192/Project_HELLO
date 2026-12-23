/**
 * The reply-feedback store (0237): the Supabase one against the migration's own table and columns with a
 * recording client (no database), and the in-memory one that mirrors it for the route tests.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  clipText,
  createSupabaseHikuFeedbackStore,
  HIKU_FEEDBACK_TEXT_MAX,
  decodeFeedbackCursor,
  encodeFeedbackCursor,
  istDay,
  MemoryHikuFeedbackStore,
  type HikuRatingWrite,
} from '../feedback-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { OTHER_USER_ID, USER_ID } from './helpers.js';

const MIGRATION = readFileSync(new URL('../../../../../supabase/migrations/0237_hiku_reply_ratings.sql', import.meta.url), 'utf8');
const TABLE_COLUMNS = (() => {
  const m = /create table if not exists screening_v2\.hiku_reply_ratings \(\n([\s\S]*?)\n\);/.exec(MIGRATION);
  const cols = new Set<string>();
  for (const line of (m?.[1] ?? '').split('\n')) {
    const c = /^\s{2}([a-z_]+)\s+[a-z]/.exec(line);
    if (c && c[1] !== 'constraint') cols.add(c[1]);
  }
  return cols;
})();

const NOW = '2026-12-23T08:00:00.123456+00:00';
const MSG = '99999999-9999-4999-8999-999999999999';
const CHAT = '88888888-8888-4888-8888-888888888888';

const write = (over: Partial<HikuRatingWrite> = {}): HikuRatingWrite => ({
  userId: USER_ID, conversationId: CHAT, messageId: MSG, messageSeq: 2, turnId: null, rating: 'down', note: 'Wrong job',
  modelReported: 'claude-opus-5-5', engine: 'continuous', agentId: null, agentName: null, ...over,
});

interface Op { table: string; kind: string; columns: string[]; filters: string[]; payload?: string[] }

/** A recording client: answers canned rows per table and notes every table, column and filter used. */
function fakeClient(answers: Record<string, unknown[]> = {}, errors: Record<string, unknown> = {}) {
  const ops: Op[] = [];
  function builder(table: string) {
    let op: Op | null = null;
    let single = false;
    const cols = (s: string) => s.split(',').map((c) => c.trim()).filter(Boolean);
    const api: Record<string, unknown> = {
      select(c = '*') { if (!op) { op = { table, kind: 'select', columns: cols(c), filters: [] }; ops.push(op); } else op.columns.push(...cols(c)); return api; },
      upsert(v: Record<string, unknown>) { op = { table, kind: 'upsert', columns: Object.keys(v), filters: [], payload: Object.keys(v) }; ops.push(op); return api; },
      delete() { op = { table, kind: 'delete', columns: [], filters: [] }; ops.push(op); return api; },
      or(f: string) { op!.filters.push(`or:${f}`); return api; },
      order(c: string) { op!.filters.push(`order:${c}`); return api; },
      range(a: number) { op!.filters.push(`range:${a}`); return api; },
      limit() { return api; },
      maybeSingle() { single = true; return api; },
      single() { single = true; return api; },
      then(resolve: (v: unknown) => unknown) {
        const key = `${table}:${op?.kind ?? 'select'}`;
        const rows = answers[key] ?? answers[table] ?? [];
        const error = errors[key] ?? errors[table] ?? null;
        return Promise.resolve({ data: error ? null : single ? (rows[0] ?? null) : rows, error }).then(resolve);
      },
    };
    for (const name of ['eq', 'in', 'is', 'gt', 'lt', 'lte', 'gte']) api[name] = (c: string) => { op!.filters.push(c); return api; };
    return api;
  }
  return { client: { from: (t: string) => builder(t) } as unknown as SupabaseClient, ops };
}

const ratingRow = (over: Record<string, unknown> = {}) => ({
  id: '77777777-7777-4777-8777-777777777777', user_id: USER_ID, conversation_id: CHAT, message_id: MSG, message_seq: '2', turn_id: null,
  rating: 'down', note: 'Wrong job', model_reported: 'claude-opus-5-5', engine: 'continuous', agent_id: null, agent_name: null,
  created_at: NOW, updated_at: NOW, ...over,
});

describe('createSupabaseHikuFeedbackStore against the migration', () => {
  it('uses only the new table and its columns for ratings, and never an unscoped delete', async () => {
    const { client, ops } = fakeClient({
      hiku_reply_ratings: [ratingRow()],
      hiku_messages: [{ id: MSG, conversation_id: CHAT, seq: 2, author: 'hiku', kind: 'text', turn_id: null, body: 'Here is the answer' }],
      hiku_turns: [{ model_reported: 'claude-opus-5-5' }],
      hiku_conversations: [{ id: CHAT, status: 'active' }],
    });
    const store = createSupabaseHikuFeedbackStore(client);
    expect(await store.messageForRating(CHAT, MSG)).toMatchObject({ id: MSG, seq: 2, author: 'hiku', kind: 'text' });
    expect(await store.turnModel('t')).toBe('claude-opus-5-5');
    expect(await store.getRating(USER_ID, MSG)).toMatchObject({ rating: 'down', note: 'Wrong job', messageSeq: 2, engine: 'continuous' });
    expect(await store.setRating(write())).toMatchObject({ rating: 'down' });
    expect(await store.setRating(write({ note: undefined, modelReported: null, engine: null, agentId: null, agentName: null }))).toMatchObject({ rating: 'down' });
    expect((await store.ratingsFor(USER_ID, CHAT, [MSG])).get(MSG)).toMatchObject({ rating: 'down' });
    await store.listRatings({ rating: 'down', fromIso: NOW, toIso: NOW }, { limit: 10 });
    await store.dailyTotals({});
    expect(await store.clearRating(USER_ID, MSG)).toBe(true);

    for (const op of ops.filter((o) => o.table === 'hiku_reply_ratings')) {
      for (const c of op.columns.filter((x) => x !== '*')) expect(TABLE_COLUMNS.has(c), `${op.kind} ${c}`).toBe(true);
    }
    const upserts = ops.filter((o) => o.kind === 'upsert');
    expect(upserts[0].payload).toEqual(expect.arrayContaining(['user_id', 'conversation_id', 'message_id', 'rating', 'note', 'model_reported', 'engine']));
    // A repeated press with no note and nothing known about the turn leaves those columns out of the write, so
    // the database keeps what it holds (atomically: nothing is read first).
    for (const c of ['note', 'model_reported', 'engine', 'agent_id', 'agent_name']) expect(upserts[1].payload, c).not.toContain(c);
    expect(upserts[1].payload).toEqual(expect.arrayContaining(['user_id', 'message_id', 'rating']));
    // The delete names both the user and the message.
    const del = ops.find((o) => o.kind === 'delete')!;
    expect(del.filters).toEqual(expect.arrayContaining(['user_id', 'message_id']));
    // A user's own reads carry the user.
    for (const op of ops.filter((o) => o.table === 'hiku_reply_ratings' && o.kind === 'select' && o.filters.includes('message_id'))) {
      expect(op.filters).toContain('user_id');
    }
    // The only table other than the new one that is read is read-only.
    expect(ops.filter((o) => o.table !== 'hiku_reply_ratings').every((o) => o.kind === 'select')).toBe(true);
  });

  it('reads a chat\'s ratings by user, chat and message ids in batches of 100', async () => {
    const ids = Array.from({ length: 230 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const { client, ops } = fakeClient({ hiku_reply_ratings: [{ message_id: ids[3], rating: 'up', note: null }] });
    const got = await createSupabaseHikuFeedbackStore(client).ratingsFor(USER_ID, CHAT, ids);
    expect(ops.filter((o) => o.kind === 'select')).toHaveLength(3);
    expect(ops[0].filters).toEqual(expect.arrayContaining(['user_id', 'conversation_id', 'message_id']));
    expect(got.get(ids[3])).toEqual({ rating: 'up', note: null });
  });

  it('answers null when the table\'s guard refuses the reply, and a plain error code otherwise', async () => {
    const refused = fakeClient({}, { 'hiku_reply_ratings:upsert': { code: 'P0001', message: 'hiku_rating_not_reply: message x' } });
    expect(await createSupabaseHikuFeedbackStore(refused.client).setRating(write())).toBeNull();
    const gone = fakeClient({}, { 'hiku_reply_ratings:upsert': { code: '23503', message: 'key' } });
    expect(await createSupabaseHikuFeedbackStore(gone.client).setRating(write())).toBeNull();
    const broken = fakeClient({}, { 'hiku_reply_ratings:upsert': { code: '57014', message: 'secret database text' } });
    const err = await createSupabaseHikuFeedbackStore(broken.client).setRating(write()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'hiku_store_rating_write' });
    expect(String((err as Error).message)).not.toContain('secret');
  });

  it('clearRating says whether a row was there', async () => {
    expect(await createSupabaseHikuFeedbackStore(fakeClient({ hiku_reply_ratings: [] }).client).clearRating(USER_ID, MSG)).toBe(false);
  });

  it('lists newest first with the question, the reply, the hidden flag and a next-page flag', async () => {
    const rows = [ratingRow({ id: '77777777-7777-4777-8777-000000000003' }), ratingRow({ id: '77777777-7777-4777-8777-000000000002' }), ratingRow({ id: '77777777-7777-4777-8777-000000000001' })];
    const { client, ops } = fakeClient({
      hiku_reply_ratings: rows,
      'hiku_messages': [{ id: MSG, body: 'The reply', seq: 1 }],
      hiku_conversations: [{ id: CHAT, status: 'archived' }],
    });
    const page = await createSupabaseHikuFeedbackStore(client).listRatings({}, { limit: 2, after: { at: NOW, id: '77777777-7777-4777-8777-777777777777' } });
    expect(page.hasMore).toBe(true);
    expect(page.items).toHaveLength(2);
    // The chat is deleted: the rating, its note and day stay, no chat text is returned and none was read.
    expect(page.items[0]).toMatchObject({ reply: null, question: null, note: 'Wrong job', chatHidden: true, ratedAt: NOW, cursor: { at: NOW, id: '77777777-7777-4777-8777-000000000003' } });
    expect(ops.filter((o) => o.table === 'hiku_messages')).toEqual([]);
    const list = ops[0];
    expect(list.filters.some((f) => f.startsWith('or:updated_at.lt.'))).toBe(true);
    expect(list.filters).toEqual(expect.arrayContaining(['order:updated_at', 'order:id']));
  });

  it('returns the reply and the question of a shown chat, each cut at 4,000 characters with a flag', async () => {
    const long = 'x'.repeat(HIKU_FEEDBACK_TEXT_MAX + 50);
    const { client } = fakeClient({
      hiku_reply_ratings: [ratingRow()],
      hiku_messages: [{ id: MSG, body: long, seq: 1 }],
      hiku_conversations: [{ id: CHAT, status: 'active' }],
    });
    const [item] = (await createSupabaseHikuFeedbackStore(client).listRatings({}, { limit: 5 })).items;
    expect(item.chatHidden).toBe(false);
    expect(item.reply).toEqual({ text: 'x'.repeat(HIKU_FEEDBACK_TEXT_MAX), truncated: true });
    expect(item.question).toEqual({ seq: 1, text: 'x'.repeat(HIKU_FEEDBACK_TEXT_MAX), truncated: true });
    const { client: short } = fakeClient({ hiku_reply_ratings: [ratingRow()], hiku_messages: [{ id: MSG, body: 'ok', seq: 1 }], hiku_conversations: [{ id: CHAT, status: 'active' }] });
    expect((await createSupabaseHikuFeedbackStore(short).listRatings({}, { limit: 5 })).items[0].reply).toEqual({ text: 'ok', truncated: false });
  });

  it('a chat the read did not confirm as active is treated as hidden (no text)', async () => {
    const { client } = fakeClient({ hiku_reply_ratings: [ratingRow()], hiku_messages: [{ id: MSG, body: 'secret words', seq: 1 }], hiku_conversations: [] });
    const [item] = (await createSupabaseHikuFeedbackStore(client).listRatings({}, { limit: 5 })).items;
    expect(item).toMatchObject({ chatHidden: true, reply: null, question: null });
  });

  it('totals count India days, newest first, and flag a read that hit its bound', async () => {
    const day = (iso: string, rating: string) => ({ rating, updated_at: iso });
    const { client } = fakeClient({
      hiku_reply_ratings: [day('2026-12-22T19:00:00Z', 'up'), day('2026-12-22T17:00:00Z', 'down'), day('2026-12-22T18:29:59Z', 'down'), { rating: 'weird', updated_at: NOW }],
    });
    const totals = await createSupabaseHikuFeedbackStore(client).dailyTotals({});
    // 19:00Z is already 00:30 on the 23rd in India; 18:29:59Z is still the 22nd.
    expect(totals.days).toEqual([{ day: '2026-12-23', up: 1, down: 0 }, { day: '2026-12-22', up: 0, down: 2 }]);
    expect(totals).toMatchObject({ up: 1, down: 2, truncated: false });

    const full = Array.from({ length: 1000 }, () => day('2026-12-22T10:00:00Z', 'up'));
    const big = await createSupabaseHikuFeedbackStore(fakeClient({ hiku_reply_ratings: full }).client).dailyTotals({});
    expect(big.truncated).toBe(true);
    expect(big.up).toBe(20_000);
  });

  it('a malformed row is a plain store error, not a crash with row text', async () => {
    const bad = fakeClient({ hiku_reply_ratings: [ratingRow({ rating: 'sideways' })] });
    await expect(createSupabaseHikuFeedbackStore(bad.client).getRating(USER_ID, MSG)).rejects.toMatchObject({ code: 'hiku_store_bad_row' });
  });
});

describe('the cursor', () => {
  it('round-trips and refuses anything that is not exactly an instant and a uuid', () => {
    const c = { at: NOW, id: '77777777-7777-4777-8777-777777777777' };
    expect(decodeFeedbackCursor(encodeFeedbackCursor(c))).toEqual(c);
    const enc = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
    expect(decodeFeedbackCursor(enc(`${NOW}|not-a-uuid`))).toBeNull();
    expect(decodeFeedbackCursor(enc(`x),id.eq.1|${c.id}`))).toBeNull();
    expect(decodeFeedbackCursor(enc(`${NOW}`))).toBeNull();
    expect(decodeFeedbackCursor('not base64!')).toBeNull();
    expect(decodeFeedbackCursor('A'.repeat(200))).toBeNull();
  });
});

describe('clipText', () => {
  it('cuts by whole characters, never through an emoji', () => {
    const emoji = '\u{1F600}'.repeat(HIKU_FEEDBACK_TEXT_MAX + 1);
    const out = clipText(emoji);
    expect(out.truncated).toBe(true);
    expect(Array.from(out.text)).toHaveLength(HIKU_FEEDBACK_TEXT_MAX);
    expect(clipText('\u{1F600}'.repeat(HIKU_FEEDBACK_TEXT_MAX))).toMatchObject({ truncated: false });
  });
});

describe('istDay', () => {
  it('moves the day at 18:30 UTC', () => {
    expect(istDay('2026-12-22T18:29:59Z')).toBe('2026-12-22');
    expect(istDay('2026-12-22T18:30:00Z')).toBe('2026-12-23');
  });
});

describe('MemoryHikuFeedbackStore', () => {
  function world() {
    let t = Date.parse('2026-12-23T08:00:00Z');
    const mem = new MemoryHikuStore(() => (t += 1000));
    const chat = mem.addConversation({ ownerId: USER_ID });
    return { mem, chat, store: new MemoryHikuFeedbackStore(mem) };
  }
  async function exchange(w: ReturnType<typeof world>, question: string, answer: string) {
    const q = await w.mem.appendMessage({ conversationId: w.chat.id, author: 'user', kind: 'text', body: question, clientMessageId: crypto.randomUUID() });
    const a = await w.mem.appendMessage({ conversationId: w.chat.id, author: 'hiku', kind: 'text', body: answer });
    return { q, a };
  }
  const put = (w: ReturnType<typeof world>, messageId: string, over: Partial<HikuRatingWrite> = {}) => w.store.setRating(write({ conversationId: w.chat.id, messageId, ...over }));

  it('stores one rating per user and reply, replaced by the next, keeping when it was first made', async () => {
    const w = world();
    const { a } = await exchange(w, 'Q1', 'A1');
    const first = (await put(w, a.messageId, { rating: 'up', note: null }))!;
    const second = (await put(w, a.messageId, { rating: 'down', note: 'No' }))!;
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt > first.updatedAt).toBe(true);
    expect(second).toMatchObject({ rating: 'down', note: 'No', messageSeq: a.seq });
    expect(w.store.ratings.size).toBe(1);
    expect(await w.store.getRating(USER_ID, a.messageId)).toMatchObject({ rating: 'down' });
    expect(await w.store.getRating(OTHER_USER_ID, a.messageId)).toBeNull();
  });

  it('refuses what the table\'s guard refuses: a user\'s own message, a notice, a stranger\'s chat, an unknown id', async () => {
    const w = world();
    const { q, a } = await exchange(w, 'Q', 'A');
    const notice = await w.mem.appendMessage({ conversationId: w.chat.id, author: 'hiku', kind: 'notice', body: 'Heads up' });
    expect(await put(w, q.messageId)).toBeNull();
    expect(await put(w, notice.messageId)).toBeNull();
    expect(await put(w, '00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(await put(w, a.messageId, { userId: OTHER_USER_ID })).toBeNull();
    expect(w.store.ratings.size).toBe(0);
  });

  it('enforces the note rule: only on a "not helpful", 500 characters at most', async () => {
    const w = world();
    const { a } = await exchange(w, 'Q', 'A');
    await expect(put(w, a.messageId, { rating: 'up', note: 'x' })).rejects.toMatchObject({ code: 'hiku_store_rating_write' });
    await expect(put(w, a.messageId, { note: 'y'.repeat(501) })).rejects.toMatchObject({ code: 'hiku_store_rating_write' });
    expect(await put(w, a.messageId, { note: 'y'.repeat(500) })).toMatchObject({ rating: 'down' });
  });

  it('clears, and says whether there was one', async () => {
    const w = world();
    const { a } = await exchange(w, 'Q', 'A');
    await put(w, a.messageId);
    expect(await w.store.clearRating(USER_ID, a.messageId)).toBe(true);
    expect(await w.store.clearRating(USER_ID, a.messageId)).toBe(false);
  });

  it('ratingsFor is one user\'s, one chat\'s', async () => {
    const w = world();
    const { a } = await exchange(w, 'Q', 'A');
    await put(w, a.messageId, { rating: 'up', note: null });
    expect([...(await w.store.ratingsFor(USER_ID, w.chat.id, [a.messageId])).entries()]).toEqual([[a.messageId, { rating: 'up', note: null }]]);
    expect((await w.store.ratingsFor(OTHER_USER_ID, w.chat.id, [a.messageId])).size).toBe(0);
    expect((await w.store.ratingsFor(USER_ID, '00000000-0000-4000-8000-000000000001', [a.messageId])).size).toBe(0);
  });

  it('lists newest first with the question before the reply, filters, pages by cursor and counts days', async () => {
    const w = world();
    const ids: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const { a } = await exchange(w, `Question ${i}`, `Answer ${i}`);
      await put(w, a.messageId, { rating: i % 2 === 0 ? 'up' : 'down', note: i % 2 === 0 ? null : `Why ${i}` });
      ids.push(a.messageId);
    }
    const all = await w.store.listRatings({}, { limit: 100 });
    expect(all.items.map((i) => i.reply?.text)).toEqual(['Answer 5', 'Answer 4', 'Answer 3', 'Answer 2', 'Answer 1']);
    expect(all.items[0].question).toMatchObject({ text: 'Question 5' });
    expect((await w.store.listRatings({ rating: 'up' }, { limit: 100 })).items.map((i) => i.reply?.text)).toEqual(['Answer 4', 'Answer 2']);

    const p1 = await w.store.listRatings({}, { limit: 2 });
    expect(p1.hasMore).toBe(true);
    const p2 = await w.store.listRatings({}, { limit: 2, after: p1.items[1].cursor });
    const p3 = await w.store.listRatings({}, { limit: 2, after: p2.items[1].cursor });
    expect([...p1.items, ...p2.items, ...p3.items].map((i) => i.reply?.text)).toEqual(all.items.map((i) => i.reply?.text));
    expect(p3.hasMore).toBe(false);

    const totals = await w.store.dailyTotals({});
    expect(totals).toMatchObject({ up: 2, down: 3, truncated: false });
    expect(totals.days).toHaveLength(1);
    // A window in the past holds nothing.
    expect((await w.store.listRatings({ toIso: '2026-01-01T00:00:00Z' }, { limit: 10 })).items).toEqual([]);
  });

  it('a write with no note, or nothing known about the turn, keeps what is stored; a clear is never undone by it', async () => {
    const w = world();
    const { a } = await exchange(w, 'Q', 'A');
    await put(w, a.messageId, { note: 'Wrong week', modelReported: 'claude-opus-5-5', engine: 'continuous', agentId: '55555555-5555-4555-8555-555555555555', agentName: 'Pune screener' });
    // The same press again: no note, nothing known: the stored values stay (a null never overwrites).
    const again = (await put(w, a.messageId, { note: undefined, modelReported: null, engine: null, agentId: null, agentName: null }))!;
    expect(again).toMatchObject({ note: 'Wrong week', modelReported: 'claude-opus-5-5', engine: 'continuous', agentName: 'Pune screener' });
    // A note sent as null removes it; a different model replaces the stored one.
    expect(await put(w, a.messageId, { note: null, modelReported: 'claude-opus-5-6' })).toMatchObject({ note: null, modelReported: 'claude-opus-5-6' });
    // Cleared, then pressed again with no note: a fresh row, no note, nothing resurrected.
    await put(w, a.messageId, { note: 'Another' });
    expect(await w.store.clearRating(USER_ID, a.messageId)).toBe(true);
    expect(await put(w, a.messageId, { note: undefined, modelReported: null, engine: null, agentId: null, agentName: null })).toMatchObject({ note: null, modelReported: null, engine: null });
    // The table's CHECK: a note cannot stay on an up.
    await put(w, a.messageId, { note: 'Kept' });
    await expect(put(w, a.messageId, { rating: 'up', note: undefined })).rejects.toMatchObject({ code: 'hiku_store_rating_write' });
  });

  it('marks a hidden chat\'s ratings', async () => {
    const w = world();
    const { a } = await exchange(w, 'Q', 'A');
    await put(w, a.messageId);
    w.mem.conversations.get(w.chat.id)!.status = 'archived';
    const [item] = (await w.store.listRatings({}, { limit: 5 })).items;
    expect(item).toMatchObject({ chatHidden: true, reply: null, question: null, rating: 'down' });
  });

  it('fails like the real store when told to', async () => {
    const w = world();
    w.store.failOn.add('rating_read');
    await expect(w.store.getRating(USER_ID, MSG)).rejects.toMatchObject({ code: 'hiku_store_rating_read' });
  });
});
