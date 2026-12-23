/**
 * Ask Hiku: the thumbs up / down on one Hiku reply (migration 0237, table hiku_reply_ratings).
 *
 * Kept apart from `store.ts` and `chat-store.ts` so the engine's store contract and its pin test are unchanged.
 * The Supabase implementation reads and writes only the 0237 table, plus a few reads of hiku_messages,
 * hiku_conversations and hiku_turns (to check what is being rated and to show an admin the rated text); errors
 * are sanitised to stable codes like the other stores'. The in-memory implementation works over the engine's
 * `MemoryHikuStore` tables, for the route tests.
 *
 * Every read is scoped by the user (their own ratings) except `listRatings` / `dailyTotals`, which are the
 * admin read: the route that calls them is the one that checks the caller is an admin.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds, mapChunks, POSTGREST_MAX_ROWS } from '../id-batches.js';
import type { MemoryHikuStore } from './memory-store.js';
import { HikuStoreError } from './store.js';

export const HIKU_RATINGS = ['up', 'down'] as const;
export type HikuRating = (typeof HIKU_RATINGS)[number];
/** The longest note on a "not helpful" rating, in characters (the table's CHECK). */
export const HIKU_RATING_NOTE_MAX = 500;

export interface HikuRatableMessage {
  id: string;
  conversationId: string;
  seq: number;
  author: string;
  kind: string;
  turnId: string | null;
  /** When the reply was written (an ISO instant), or null when the store does not say. */
  createdAt: string | null;
}

export interface HikuRatingRecord {
  id: string;
  userId: string;
  conversationId: string;
  messageId: string;
  messageSeq: number;
  turnId: string | null;
  rating: HikuRating;
  note: string | null;
  modelReported: string | null;
  engine: string | null;
  agentId: string | null;
  agentName: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What the route resolves before a rating is written (the store adds the id, the times and the real seq). */
export interface HikuRatingWrite {
  userId: string;
  conversationId: string;
  messageId: string;
  /** Advisory: the table's guard writes the reply's real seq over it. */
  messageSeq: number;
  turnId: string | null;
  rating: HikuRating;
  /**
   * The note. `undefined` leaves the stored note as it is (the column is left out of the write, so it is kept
   * atomically and a clear that lands meanwhile is never undone); `null` removes it. A rating other than
   * `down` must send `null` (the table refuses a note on an `up`).
   */
  note?: string | null;
  /** What produced the reply. A null here never overwrites what is already stored: the column is left out. */
  modelReported: string | null;
  engine: string | null;
  agentId: string | null;
  agentName: string | null;
}

/** The longest reply or question the admin read returns, in characters. */
export const HIKU_FEEDBACK_TEXT_MAX = 4_000;

export interface HikuClippedText {
  text: string;
  /** The text was longer than HIKU_FEEDBACK_TEXT_MAX and was cut. */
  truncated: boolean;
}

/** Cut a text to HIKU_FEEDBACK_TEXT_MAX characters (whole characters, never half of an emoji). */
export function clipText(text: string): HikuClippedText {
  const chars = Array.from(text);
  return chars.length > HIKU_FEEDBACK_TEXT_MAX ? { text: chars.slice(0, HIKU_FEEDBACK_TEXT_MAX).join(''), truncated: true } : { text, truncated: false };
}

export interface HikuFeedbackFilter {
  rating?: HikuRating;
  /** Inclusive lower bound on the rating's last change (an ISO instant). */
  fromIso?: string;
  /** Exclusive upper bound. */
  toIso?: string;
}

export interface HikuFeedbackCursor {
  /** The row's updated_at exactly as the database returned it. */
  at: string;
  id: string;
}

export interface HikuFeedbackItem {
  id: string;
  userId: string;
  rating: HikuRating;
  note: string | null;
  ratedAt: string;
  createdAt: string;
  conversationId: string;
  messageId: string;
  messageSeq: number;
  turnId: string | null;
  modelReported: string | null;
  engine: string | null;
  agentId: string | null;
  agentName: string | null;
  /** The chat was deleted (hidden) by its owner after the rating was given: then no chat text is returned. */
  chatHidden: boolean;
  /**
   * The latest user text message before the reply in that chat (an older one after a card or a multi-reply turn),
   * or null when there is none, or when the chat is hidden.
   */
  question: { seq: number; text: string; truncated: boolean } | null;
  /** The rated reply's text, or null when the message is gone or the chat is hidden. */
  reply: HikuClippedText | null;
  /** The cursor that continues after this row. */
  cursor: HikuFeedbackCursor;
}

export interface HikuFeedbackPage {
  items: HikuFeedbackItem[];
  hasMore: boolean;
}

export interface HikuFeedbackDay {
  /** An India (IST) calendar day, `YYYY-MM-DD`. */
  day: string;
  up: number;
  down: number;
}

export interface HikuFeedbackTotals {
  days: HikuFeedbackDay[];
  up: number;
  down: number;
  /** True when more rows matched than the read looks at (the totals then undercount). */
  truncated: boolean;
}

export interface HikuFeedbackStore {
  /** The message `messageId` of chat `conversationId`, or null when there is no such message in that chat. */
  messageForRating(conversationId: string, messageId: string): Promise<HikuRatableMessage | null>;
  /** The model a turn reported, or null. */
  turnModel(turnId: string): Promise<string | null>;
  /** The user's own rating of one reply, or null. */
  getRating(userId: string, messageId: string): Promise<HikuRatingRecord | null>;
  /** The user's ratings of some of a chat's replies, by message id. Ids are looked up in batches. */
  ratingsFor(userId: string, conversationId: string, messageIds: readonly string[]): Promise<Map<string, { rating: HikuRating; note: string | null }>>;
  /**
   * Insert or replace the user's rating of one reply. Null when the table's guard refuses it (not a Hiku text
   * reply, or not the user's chat). Never changes who, which chat or which message.
   */
  setRating(input: HikuRatingWrite): Promise<HikuRatingRecord | null>;
  /** Delete the user's rating of one reply; true when there was one. */
  clearRating(userId: string, messageId: string): Promise<boolean>;
  /** Admin read: ratings newest first (by last change), with the question and the reply text. */
  listRatings(filter: HikuFeedbackFilter, page: { limit: number; after?: HikuFeedbackCursor }): Promise<HikuFeedbackPage>;
  /** Admin read: counts per IST day (the rows in the window, at most the read bound). */
  dailyTotals(filter: HikuFeedbackFilter): Promise<HikuFeedbackTotals>;
}

type Row = Record<string, unknown>;

const RATING_COLUMNS = 'id, user_id, conversation_id, message_id, message_seq, turn_id, rating, note, model_reported, engine, agent_id, agent_name, created_at, updated_at';
/** The totals read looks at most this many pages of PostgREST's row cap (20 x 1,000 rows). */
const TOTALS_MAX_PAGES = 20;
/** Question lookups run this many at a time (one small keyed read each). */
const QUESTION_BATCH = 10;
const IST_OFFSET_MS = 330 * 60_000;

/** The India calendar day of an instant, `YYYY-MM-DD`. */
export function istDay(iso: string): string {
  const ms = Date.parse(iso);
  return new Date((Number.isFinite(ms) ? ms : 0) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function str(row: Row, key: string): string {
  const v = row[key];
  if (typeof v !== 'string') throw new HikuStoreError('hiku_store_bad_row');
  return v;
}

function strOrNull(row: Row, key: string): string | null {
  return typeof row[key] === 'string' ? (row[key] as string) : null;
}

function toRating(row: Row): HikuRatingRecord {
  const rating = str(row, 'rating');
  if (rating !== 'up' && rating !== 'down') throw new HikuStoreError('hiku_store_bad_row');
  const seqRaw = row.message_seq;
  const seq = typeof seqRaw === 'string' ? Number(seqRaw) : seqRaw;
  if (typeof seq !== 'number' || !Number.isFinite(seq)) throw new HikuStoreError('hiku_store_bad_row');
  return {
    id: str(row, 'id'),
    userId: str(row, 'user_id'),
    conversationId: str(row, 'conversation_id'),
    messageId: str(row, 'message_id'),
    messageSeq: seq,
    turnId: strOrNull(row, 'turn_id'),
    rating,
    note: strOrNull(row, 'note'),
    modelReported: strOrNull(row, 'model_reported'),
    engine: strOrNull(row, 'engine'),
    agentId: strOrNull(row, 'agent_id'),
    agentName: strOrNull(row, 'agent_name'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  };
}

/** A guard's refusal word (0237 raises P0001 with a message starting with it), else null. */
function guardWord(error: unknown): string | null {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (!e || e.code !== 'P0001' || typeof e.message !== 'string') return null;
  const m = /^(hiku_[a-z_]+)/.exec(e.message);
  return m ? m[1] : null;
}

/** A cursor as it travels in a URL: base64url of `at|id`. Null for anything that is not one. */
export function encodeFeedbackCursor(c: HikuFeedbackCursor): string {
  return Buffer.from(`${c.at}|${c.id}`, 'utf8').toString('base64url');
}

const CURSOR_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function decodeFeedbackCursor(raw: string): HikuFeedbackCursor | null {
  if (raw.length > 120 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const bar = text.indexOf('|');
  if (bar < 0) return null;
  const at = text.slice(0, bar);
  const id = text.slice(bar + 1);
  // Both parts go into a filter string: only their exact shapes are let through.
  if (!CURSOR_AT_RE.test(at) || !UUID_RE.test(id)) return null;
  return { at, id: id.toLowerCase() };
}

export function createSupabaseHikuFeedbackStore(client: SupabaseClient): HikuFeedbackStore {
  type Query = {
    eq(column: string, value: string): Query;
    gte(column: string, value: string): Query;
    lt(column: string, value: string): Query;
  };
  const applyFilter = <T>(query: T, filter: HikuFeedbackFilter): T => {
    let q = query as unknown as Query;
    if (filter.rating) q = q.eq('rating', filter.rating);
    if (filter.fromIso) q = q.gte('updated_at', filter.fromIso);
    if (filter.toIso) q = q.lt('updated_at', filter.toIso);
    return q as unknown as T;
  };

  return {
    async messageForRating(conversationId, messageId) {
      const { data, error } = await client
        .from('hiku_messages')
        .select('id, conversation_id, seq, author, kind, turn_id, created_at')
        .eq('id', messageId)
        .eq('conversation_id', conversationId)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_messages_read');
      const row = data as Row | null;
      if (!row) return null;
      const seq = typeof row.seq === 'string' ? Number(row.seq) : row.seq;
      if (typeof seq !== 'number' || !Number.isFinite(seq)) throw new HikuStoreError('hiku_store_bad_row');
      return { id: str(row, 'id'), conversationId: str(row, 'conversation_id'), seq, author: str(row, 'author'), kind: str(row, 'kind'), turnId: strOrNull(row, 'turn_id'), createdAt: strOrNull(row, 'created_at') };
    },

    async turnModel(turnId) {
      const { data, error } = await client.from('hiku_turns').select('model_reported').eq('id', turnId).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_turn_read');
      return strOrNull((data ?? {}) as Row, 'model_reported');
    },

    async getRating(userId, messageId) {
      const { data, error } = await client
        .from('hiku_reply_ratings')
        .select(RATING_COLUMNS)
        .eq('user_id', userId)
        .eq('message_id', messageId)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_rating_read');
      return data ? toRating(data as Row) : null;
    },

    async ratingsFor(userId, conversationId, messageIds) {
      const out = new Map<string, { rating: HikuRating; note: string | null }>();
      if (messageIds.length === 0) return out;
      // One chat's ratings by this user: the (user, chat) index, narrowed to the messages asked for.
      for (const chunk of chunkIds(messageIds)) {
        const { data, error } = await client
          .from('hiku_reply_ratings')
          .select('message_id, rating, note')
          .eq('user_id', userId)
          .eq('conversation_id', conversationId)
          .in('message_id', chunk);
        if (error) throw new HikuStoreError('hiku_store_rating_read');
        for (const row of (data ?? []) as Row[]) {
          const id = row.message_id;
          if (typeof id === 'string' && (row.rating === 'up' || row.rating === 'down')) out.set(id, { rating: row.rating, note: strOrNull(row, 'note') });
        }
      }
      return out;
    },

    async setRating(input) {
      const { data, error } = await client
        .from('hiku_reply_ratings')
        .upsert(
          {
            user_id: input.userId,
            conversation_id: input.conversationId,
            message_id: input.messageId,
            message_seq: input.messageSeq,
            turn_id: input.turnId,
            rating: input.rating,
            // A column left out of an upsert keeps what is stored (and is null on a new row): so a repeated press
            // with no note, or with nothing known about the turn, never changes those columns.
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.modelReported !== null ? { model_reported: input.modelReported } : {}),
            ...(input.engine !== null ? { engine: input.engine } : {}),
            ...(input.agentId !== null || input.agentName !== null ? { agent_id: input.agentId, agent_name: input.agentName } : {}),
          },
          { onConflict: 'user_id,message_id' },
        )
        .select(RATING_COLUMNS)
        .single();
      if (error) {
        const word = guardWord(error);
        // The guard says it is not a Hiku reply in this user's chat; a key error says the message is gone.
        if (word === 'hiku_rating_not_reply' || (error as { code?: unknown }).code === '23503') return null;
        throw new HikuStoreError('hiku_store_rating_write');
      }
      if (!data) throw new HikuStoreError('hiku_store_rating_write');
      return toRating(data as Row);
    },

    async clearRating(userId, messageId) {
      const { data, error } = await client
        .from('hiku_reply_ratings')
        .delete()
        .eq('user_id', userId)
        .eq('message_id', messageId)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_rating_write');
      return Array.isArray(data) && data.length > 0;
    },

    async listRatings(filter, page) {
      let query = applyFilter(client.from('hiku_reply_ratings').select(RATING_COLUMNS), filter);
      if (page.after) {
        // Keyset: strictly after the cursor row in (updated_at desc, id desc). Both parts are shape-checked.
        query = query.or(`updated_at.lt.${page.after.at},and(updated_at.eq.${page.after.at},id.lt.${page.after.id})`);
      }
      const { data, error } = await query.order('updated_at', { ascending: false }).order('id', { ascending: false }).limit(page.limit + 1);
      if (error) throw new HikuStoreError('hiku_store_rating_read');
      const all = ((data ?? []) as Row[]).map(toRating);
      const rows = all.slice(0, page.limit);

      // Whether each chat is still shown (batched reads). A chat the read did not confirm as active counts as hidden.
      const chatIds = [...new Set(rows.map((r) => r.conversationId))];
      const shownChats = new Set<string>();
      for (const chunk of chunkIds(chatIds)) {
        const { data: chats, error: e } = await client.from('hiku_conversations').select('id, status').in('id', chunk);
        if (e) throw new HikuStoreError('hiku_store_conversation_read');
        for (const c of (chats ?? []) as Row[]) if (typeof c.id === 'string' && c.status === 'active') shownChats.add(c.id);
      }
      // Chat text is read only for chats that are still shown: a deleted chat's words are not read at all.
      const shownRows = rows.filter((r) => shownChats.has(r.conversationId));
      const replies = new Map<string, string>();
      for (const chunk of chunkIds([...new Set(shownRows.map((r) => r.messageId))])) {
        const { data: msgs, error: e } = await client.from('hiku_messages').select('id, body').in('id', chunk);
        if (e) throw new HikuStoreError('hiku_store_messages_read');
        for (const m of (msgs ?? []) as Row[]) if (typeof m.id === 'string' && typeof m.body === 'string') replies.set(m.id, m.body);
      }
      // The question before each reply: the latest user text message in the chat with a smaller seq.
      const questions = new Map<string, { seq: number; text: string }>();
      await mapChunks(chunkIds(shownRows, QUESTION_BATCH), async (group) => {
        await Promise.all(group.map(async (r) => {
          const { data: q, error: e } = await client
            .from('hiku_messages')
            .select('seq, body')
            .eq('conversation_id', r.conversationId)
            .eq('author', 'user')
            .eq('kind', 'text')
            .lt('seq', r.messageSeq)
            .order('seq', { ascending: false })
            .limit(1);
          if (e) throw new HikuStoreError('hiku_store_messages_read');
          const first = ((q ?? []) as Row[])[0];
          if (first && typeof first.body === 'string') {
            const seq = typeof first.seq === 'string' ? Number(first.seq) : first.seq;
            if (typeof seq === 'number' && Number.isFinite(seq)) questions.set(r.id, { seq, text: first.body });
          }
        }));
      });

      return {
        hasMore: all.length > page.limit,
        items: rows.map((r) => ({
          id: r.id,
          userId: r.userId,
          rating: r.rating,
          note: r.note,
          ratedAt: r.updatedAt,
          createdAt: r.createdAt,
          conversationId: r.conversationId,
          messageId: r.messageId,
          messageSeq: r.messageSeq,
          turnId: r.turnId,
          modelReported: r.modelReported,
          engine: r.engine,
          agentId: r.agentId,
          agentName: r.agentName,
          chatHidden: !shownChats.has(r.conversationId),
          question: questions.has(r.id) ? { seq: questions.get(r.id)!.seq, ...clipText(questions.get(r.id)!.text) } : null,
          reply: replies.has(r.messageId) ? clipText(replies.get(r.messageId)!) : null,
          cursor: { at: r.updatedAt, id: r.id },
        })),
      };
    },

    async dailyTotals(filter) {
      const rows: Row[] = [];
      let truncated = true;
      for (let p = 0; p < TOTALS_MAX_PAGES; p += 1) {
        const from = p * POSTGREST_MAX_ROWS;
        const { data, error } = await applyFilter(client.from('hiku_reply_ratings').select('rating, updated_at'), filter)
          .order('updated_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, from + POSTGREST_MAX_ROWS - 1);
        if (error) throw new HikuStoreError('hiku_store_rating_read');
        const got = (Array.isArray(data) ? data : []) as Row[];
        rows.push(...got);
        if (got.length < POSTGREST_MAX_ROWS) {
          truncated = false;
          break;
        }
      }
      // More rows than the bound is not an error: the days are counted from the newest rows, flagged truncated.
      return countDays(rows, truncated);
    },
  };
}

function countDays(rows: readonly Row[], truncated: boolean): HikuFeedbackTotals {
  const byDay = new Map<string, HikuFeedbackDay>();
  let up = 0;
  let down = 0;
  for (const r of rows) {
    if ((r.rating !== 'up' && r.rating !== 'down') || typeof r.updated_at !== 'string') continue;
    const day = istDay(r.updated_at);
    const d = byDay.get(day) ?? { day, up: 0, down: 0 };
    d[r.rating] += 1;
    if (r.rating === 'up') up += 1;
    else down += 1;
    byDay.set(day, d);
  }
  return { days: [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0)), up, down, truncated };
}

/** The in-memory feedback store over the engine's memory store (tests and fixtures only). */
export class MemoryHikuFeedbackStore implements HikuFeedbackStore {
  readonly ratings = new Map<string, HikuRatingRecord & { order: number }>();
  /** Operation names that throw a HikuStoreError (to test failure paths). */
  readonly failOn = new Set<string>();
  private order = 0;

  constructor(private readonly mem: MemoryHikuStore) {}

  private maybeFail(op: string): void {
    if (this.failOn.has(op)) throw new HikuStoreError(`hiku_store_${op}`);
  }

  private key(userId: string, messageId: string): string {
    return `${userId}|${messageId}`;
  }

  private nowIso(): string {
    return new Date(this.mem.clock()).toISOString();
  }

  async messageForRating(conversationId: string, messageId: string): Promise<HikuRatableMessage | null> {
    this.maybeFail('messages_read');
    const m = (this.mem.messages.get(conversationId) ?? []).find((x) => x.id === messageId);
    return m ? { id: m.id, conversationId: m.conversationId, seq: m.seq, author: m.author, kind: m.kind, turnId: m.turnId, createdAt: m.createdAt } : null;
  }

  async turnModel(turnId: string): Promise<string | null> {
    this.maybeFail('turn_read');
    const t = this.mem.turns.get(turnId) as unknown as { modelReported?: string | null } | undefined;
    return t?.modelReported ?? null;
  }

  async getRating(userId: string, messageId: string): Promise<HikuRatingRecord | null> {
    this.maybeFail('rating_read');
    const r = this.ratings.get(this.key(userId, messageId));
    if (!r) return null;
    const { order: _o, ...rest } = r;
    return { ...rest };
  }

  async ratingsFor(userId: string, conversationId: string, messageIds: readonly string[]): Promise<Map<string, { rating: HikuRating; note: string | null }>> {
    this.maybeFail('rating_read');
    const out = new Map<string, { rating: HikuRating; note: string | null }>();
    for (const id of messageIds) {
      const r = this.ratings.get(this.key(userId, id));
      if (r && r.conversationId === conversationId) out.set(id, { rating: r.rating, note: r.note });
    }
    return out;
  }

  async setRating(input: HikuRatingWrite): Promise<HikuRatingRecord | null> {
    this.maybeFail('rating_write');
    // The table's guard: a Hiku text reply of this user's own chat.
    const chat = this.mem.conversations.get(input.conversationId);
    const msg = (this.mem.messages.get(input.conversationId) ?? []).find((x) => x.id === input.messageId);
    if (!chat || chat.ownerId !== input.userId || !msg || msg.author !== 'hiku' || msg.kind !== 'text') return null;
    // The table's CHECKs.
    const now = this.nowIso();
    const k = this.key(input.userId, input.messageId);
    const prior = this.ratings.get(k);
    // A column left out of the write keeps what is stored, as an upsert that omits it does.
    const note = input.note === undefined ? (prior?.note ?? null) : input.note;
    // The table's CHECKs.
    if (note !== null && (input.rating !== 'down' || note.length === 0 || Array.from(note).length > HIKU_RATING_NOTE_MAX)) {
      throw new HikuStoreError('hiku_store_rating_write');
    }
    const next = {
      id: prior?.id ?? `00000000-0000-4000-8000-${String(this.order + 1).padStart(12, '0')}`,
      userId: input.userId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      messageSeq: msg.seq,
      turnId: input.turnId,
      rating: input.rating,
      note,
      modelReported: input.modelReported ?? prior?.modelReported ?? null,
      engine: input.engine ?? prior?.engine ?? null,
      agentId: input.agentId !== null || input.agentName !== null ? input.agentId : (prior?.agentId ?? null),
      agentName: input.agentId !== null || input.agentName !== null ? input.agentName : (prior?.agentName ?? null),
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      order: (this.order += 1),
    };
    this.ratings.set(k, next);
    const { order: _o, ...rest } = next;
    return { ...rest };
  }

  async clearRating(userId: string, messageId: string): Promise<boolean> {
    this.maybeFail('rating_write');
    return this.ratings.delete(this.key(userId, messageId));
  }

  private matching(filter: HikuFeedbackFilter): Array<HikuRatingRecord & { order: number }> {
    return [...this.ratings.values()].filter((r) => (
      (!filter.rating || r.rating === filter.rating)
      && (!filter.fromIso || r.updatedAt >= filter.fromIso)
      && (!filter.toIso || r.updatedAt < filter.toIso)
    ));
  }

  async listRatings(filter: HikuFeedbackFilter, page: { limit: number; after?: HikuFeedbackCursor }): Promise<HikuFeedbackPage> {
    this.maybeFail('rating_read');
    const sorted = this.matching(filter).sort((a, b) => (
      a.updatedAt !== b.updatedAt ? (a.updatedAt < b.updatedAt ? 1 : -1) : a.order !== b.order ? b.order - a.order : 0
    ));
    // The cursor row's position in this order (ties on the time break by the arrival order, as `id` does).
    let start = 0;
    if (page.after) {
      const at = sorted.findIndex((r) => r.id === page.after!.id);
      start = at >= 0 ? at + 1 : sorted.filter((r) => r.updatedAt >= page.after!.at).length;
    }
    const slice = sorted.slice(start, start + page.limit);
    return {
      hasMore: sorted.length > start + page.limit,
      items: slice.map((r) => {
        const chat = this.mem.conversations.get(r.conversationId);
        const shown = chat?.status === 'active';
        const list = this.mem.messages.get(r.conversationId) ?? [];
        const reply = list.find((m) => m.id === r.messageId);
        const q = [...list].reverse().find((m) => m.author === 'user' && m.kind === 'text' && m.seq < r.messageSeq && m.body !== null);
        return {
          id: r.id,
          userId: r.userId,
          rating: r.rating,
          note: r.note,
          ratedAt: r.updatedAt,
          createdAt: r.createdAt,
          conversationId: r.conversationId,
          messageId: r.messageId,
          messageSeq: r.messageSeq,
          turnId: r.turnId,
          modelReported: r.modelReported,
          engine: r.engine,
          agentId: r.agentId,
          agentName: r.agentName,
          chatHidden: !shown,
          question: shown && q && q.body !== null ? { seq: q.seq, ...clipText(q.body) } : null,
          reply: shown && reply?.body ? clipText(reply.body) : null,
          cursor: { at: r.updatedAt, id: r.id },
        };
      }),
    };
  }

  async dailyTotals(filter: HikuFeedbackFilter): Promise<HikuFeedbackTotals> {
    this.maybeFail('rating_read');
    return countDays(this.matching(filter).map((r) => ({ rating: r.rating, updated_at: r.updatedAt })), false);
  }
}
