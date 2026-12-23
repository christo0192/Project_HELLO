/**
 * Ask Hiku: the chat-side reads and writes the routes need on top of the engine's store
 * (design 3.4 and 3.8, the Hiku tables migration): create and list a user's chats, read messages after a seq,
 * find the chat's active turn. (A pending card is read and declined through the engine store:
 * lib/hiku/confirm.ts `declinePendingForNewMessage`, the one decline path for a new message, S4.)
 *
 * Kept apart from `store.ts` so the engine's store contract (and its pin test) is unchanged. The
 * Supabase implementation reads and writes only the Hiku tables migration's tables and functions; errors are sanitised
 * to stable codes like the engine store's. The in-memory implementation works over the engine's
 * `MemoryHikuStore` tables, for the route tests.
 *
 * Every read is scoped by id; the owner check is the route's (`ownerId` is returned for it).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { MemoryHikuStore } from './memory-store.js';
import { chunkIds } from '../id-batches.js';
import { HIKU_DEFAULT_TITLE } from './chat-title.js';
import { HikuStoreError, MESSAGE_COLUMNS, toMessage, toTurn, TURN_COLUMNS, type HikuMessage, type HikuTurn } from './store.js';

export const HIKU_CONVERSATION_KINDS = ['setup_christy', 'setup_lexy', 'question', 'report', 'other'] as const;
export type HikuConversationKind = (typeof HIKU_CONVERSATION_KINDS)[number];

export interface HikuConversationRecord {
  id: string;
  ownerId: string;
  title: string;
  kind: string;
  status: 'active' | 'archived';
  roleId: string | null;
  mappingId: string | null;
  /** The chat's digest opt-in (design 7; unchecked by default, R2/Q7). */
  digestOptIn: boolean;
  lastSeq: number;
  createdAt: string;
  lastMessageAt: string;
}

export interface HikuChatStore {
  createConversation(input: { ownerId: string; kind: HikuConversationKind; title: string }): Promise<HikuConversationRecord>;
  /** The owner's active chats, most recent first. */
  listConversations(ownerId: string, limit: number): Promise<HikuConversationRecord[]>;
  getConversation(id: string): Promise<HikuConversationRecord | null>;
  /** How many active (not archived) chats the owner has. */
  countActiveConversations(ownerId: string): Promise<number>;
  /**
   * Hide the owner's active chat (status `archived`); null when it is not theirs or not active. Never
   * deletes a row: the messages, turns and tool calls stay as the audit trail. This is what "Delete chat"
   * does, and a hidden chat is not found by any route.
   */
  archiveConversation(id: string, ownerId: string): Promise<HikuConversationRecord | null>;
  /** A title the owner typed, on their active chat; null when it is not theirs or not active. */
  renameConversation(id: string, ownerId: string, title: string): Promise<HikuConversationRecord | null>;
  /** The automatic name: written only while the chat still has the default title. True when it was written. */
  setAutoTitle(id: string, ownerId: string, title: string): Promise<boolean>;
  /**
   * The text of each chat's first user message (looked for among its first few messages), keyed by chat id.
   * Chats with none are left out.
   */
  firstUserTexts(conversationIds: readonly string[]): Promise<Map<string, string>>;
  /** Messages with seq > afterSeq, oldest first, at most `limit`. */
  listMessagesAfter(conversationId: string, afterSeq: number, limit: number): Promise<HikuMessage[]>;
  /** The message a user posted with this client id, if any (the idempotency check before anything else). */
  messageByClientId(conversationId: string, clientMessageId: string): Promise<{ id: string; seq: number } | null>;
  /** The chat's queued or running turn (at most one, by the migration's unique index). */
  activeTurn(conversationId: string): Promise<HikuTurn | null>;
}

const CONVERSATION_COLUMNS = 'id, owner_id, title, kind, status, role_id, mapping_id, digest_opt_in, last_seq, created_at, last_message_at';

type Row = Record<string, unknown>;

/** A chat's first user message is looked for among its first few messages (it is normally the first). */
const FIRST_MESSAGES_WINDOW = 4;

function toConversation(row: Row): HikuConversationRecord {
  const str = (key: string): string => {
    const v = row[key];
    if (typeof v !== 'string') throw new HikuStoreError('hiku_store_bad_row');
    return v;
  };
  const opt = (key: string): string | null => (typeof row[key] === 'string' ? (row[key] as string) : null);
  const seq = typeof row.last_seq === 'string' ? Number(row.last_seq) : row.last_seq;
  if (typeof seq !== 'number' || !Number.isFinite(seq)) throw new HikuStoreError('hiku_store_bad_row');
  return {
    id: str('id'),
    ownerId: str('owner_id'),
    title: str('title'),
    kind: str('kind'),
    status: str('status') === 'archived' ? 'archived' : 'active',
    roleId: opt('role_id'),
    mappingId: opt('mapping_id'),
    digestOptIn: row.digest_opt_in === true,
    lastSeq: seq,
    createdAt: str('created_at'),
    lastMessageAt: str('last_message_at'),
  };
}

export function createSupabaseHikuChatStore(client: SupabaseClient): HikuChatStore {
  return {
    async createConversation(input) {
      const { data, error } = await client
        .from('hiku_conversations')
        .insert({ owner_id: input.ownerId, kind: input.kind, title: input.title })
        .select(CONVERSATION_COLUMNS)
        .single();
      if (error || !data) throw new HikuStoreError('hiku_store_conversation_create');
      return toConversation(data as Row);
    },

    async listConversations(ownerId, limit) {
      const { data, error } = await client
        .from('hiku_conversations')
        .select(CONVERSATION_COLUMNS)
        .eq('owner_id', ownerId)
        .eq('status', 'active')
        .order('last_message_at', { ascending: false })
        .limit(limit);
      if (error) throw new HikuStoreError('hiku_store_conversations_read');
      return ((data ?? []) as Row[]).map(toConversation);
    },

    async getConversation(id) {
      const { data, error } = await client.from('hiku_conversations').select(CONVERSATION_COLUMNS).eq('id', id).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_conversation_read');
      return data ? toConversation(data as Row) : null;
    },

    async countActiveConversations(ownerId) {
      const { count, error } = await client
        .from('hiku_conversations')
        .select('id', { count: 'exact', head: true })
        .eq('owner_id', ownerId)
        .eq('status', 'active');
      if (error) throw new HikuStoreError('hiku_store_conversations_read');
      return count ?? 0;
    },

    async archiveConversation(id, ownerId) {
      const at = new Date().toISOString();
      const { data, error } = await client
        .from('hiku_conversations')
        .update({ status: 'archived', archived_at: at })
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('status', 'active')
        .select(CONVERSATION_COLUMNS);
      if (error) throw new HikuStoreError('hiku_store_conversation_archive');
      const row = Array.isArray(data) ? (data[0] as Row | undefined) : undefined;
      return row ? toConversation(row) : null;
    },

    async renameConversation(id, ownerId, title) {
      const { data, error } = await client
        .from('hiku_conversations')
        .update({ title })
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('status', 'active')
        .select(CONVERSATION_COLUMNS);
      if (error) throw new HikuStoreError('hiku_store_conversation_rename');
      const row = Array.isArray(data) ? (data[0] as Row | undefined) : undefined;
      return row ? toConversation(row) : null;
    },

    async setAutoTitle(id, ownerId, title) {
      const { data, error } = await client
        .from('hiku_conversations')
        .update({ title })
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('status', 'active')
        .eq('title', HIKU_DEFAULT_TITLE)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_conversation_rename');
      return Array.isArray(data) && data.length > 0;
    },

    async firstUserTexts(conversationIds) {
      const out = new Map<string, string>();
      if (conversationIds.length === 0) return out;
      for (const chunk of chunkIds(conversationIds)) {
        const { data, error } = await client
          .from('hiku_messages')
          .select('conversation_id, seq, body')
          .in('conversation_id', chunk)
          .eq('author', 'user')
          .eq('kind', 'text')
          .lte('seq', FIRST_MESSAGES_WINDOW)
          .order('seq', { ascending: true })
          .limit(chunk.length * FIRST_MESSAGES_WINDOW);
        if (error) throw new HikuStoreError('hiku_store_messages_read');
        for (const row of (data ?? []) as Row[]) {
          const id = row.conversation_id;
          if (typeof id === 'string' && typeof row.body === 'string' && row.body.trim() !== '' && !out.has(id)) out.set(id, row.body);
        }
      }
      return out;
    },

    async listMessagesAfter(conversationId, afterSeq, limit) {
      const { data, error } = await client
        .from('hiku_messages')
        .select(MESSAGE_COLUMNS)
        .eq('conversation_id', conversationId)
        .gt('seq', afterSeq)
        .order('seq', { ascending: true })
        .limit(limit);
      if (error) throw new HikuStoreError('hiku_store_messages_read');
      return ((data ?? []) as Row[]).map(toMessage);
    },

    async messageByClientId(conversationId, clientMessageId) {
      const { data, error } = await client
        .from('hiku_messages')
        .select('id, seq')
        .eq('conversation_id', conversationId)
        .eq('client_message_id', clientMessageId)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_messages_read');
      const row = data as Row | null;
      if (!row || typeof row.id !== 'string') return null;
      const seq = typeof row.seq === 'string' ? Number(row.seq) : row.seq;
      return typeof seq === 'number' && Number.isFinite(seq) ? { id: row.id, seq } : null;
    },

    async activeTurn(conversationId) {
      const { data, error } = await client
        .from('hiku_turns')
        .select(TURN_COLUMNS)
        .eq('conversation_id', conversationId)
        .in('state', ['queued', 'running'])
        .order('created_at', { ascending: false })
        .limit(1);
      if (error) throw new HikuStoreError('hiku_store_turn_read');
      const row = Array.isArray(data) ? (data[0] as Row | undefined) : undefined;
      return row ? toTurn(row) : null;
    },
  };
}

/** The in-memory chat store over the engine's memory store (tests and fixtures only). */
export class MemoryHikuChatStore implements HikuChatStore {
  private readonly created = new Map<string, string>();

  constructor(private readonly mem: MemoryHikuStore) {}

  private record(id: string): HikuConversationRecord | null {
    const c = this.mem.conversations.get(id);
    if (!c) return null;
    const extra = c as unknown as { roleId?: string | null; mappingId?: string | null; digestOptIn?: boolean };
    return {
      id: c.id,
      ownerId: c.ownerId,
      title: c.title,
      kind: c.kind,
      status: c.status,
      roleId: extra.roleId ?? null,
      mappingId: extra.mappingId ?? null,
      digestOptIn: extra.digestOptIn === true,
      lastSeq: c.lastSeq,
      createdAt: this.created.get(c.id) ?? c.lastMessageAt,
      lastMessageAt: c.lastMessageAt,
    };
  }

  async createConversation(input: { ownerId: string; kind: HikuConversationKind; title: string }): Promise<HikuConversationRecord> {
    const c = this.mem.addConversation({ ownerId: input.ownerId, kind: input.kind, title: input.title });
    this.created.set(c.id, new Date(this.mem.clock()).toISOString());
    return this.record(c.id) as HikuConversationRecord;
  }

  async listConversations(ownerId: string, limit: number): Promise<HikuConversationRecord[]> {
    return [...this.mem.conversations.values()]
      .filter((c) => c.ownerId === ownerId && c.status === 'active')
      .sort((a, b) => (a.lastMessageAt < b.lastMessageAt ? 1 : a.lastMessageAt > b.lastMessageAt ? -1 : 0))
      .slice(0, limit)
      .map((c) => this.record(c.id) as HikuConversationRecord);
  }

  async getConversation(id: string): Promise<HikuConversationRecord | null> {
    return this.record(id);
  }

  async countActiveConversations(ownerId: string): Promise<number> {
    return [...this.mem.conversations.values()].filter((c) => c.ownerId === ownerId && c.status === 'active').length;
  }

  async archiveConversation(id: string, ownerId: string): Promise<HikuConversationRecord | null> {
    const c = this.mem.conversations.get(id);
    if (!c || c.ownerId !== ownerId || c.status !== 'active') return null;
    c.status = 'archived';
    return this.record(id);
  }

  async renameConversation(id: string, ownerId: string, title: string): Promise<HikuConversationRecord | null> {
    const c = this.mem.conversations.get(id);
    if (!c || c.ownerId !== ownerId || c.status !== 'active') return null;
    c.title = title;
    return this.record(id);
  }

  async setAutoTitle(id: string, ownerId: string, title: string): Promise<boolean> {
    const c = this.mem.conversations.get(id);
    if (!c || c.ownerId !== ownerId || c.status !== 'active' || c.title !== HIKU_DEFAULT_TITLE) return false;
    c.title = title;
    return true;
  }

  async firstUserTexts(conversationIds: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of conversationIds) {
      const first = this.mem.messagesOf(id).find((m) => m.author === 'user' && m.kind === 'text' && m.seq <= FIRST_MESSAGES_WINDOW && (m.body ?? '').trim() !== '');
      if (first?.body) out.set(id, first.body);
    }
    return out;
  }

  async listMessagesAfter(conversationId: string, afterSeq: number, limit: number): Promise<HikuMessage[]> {
    return this.mem.messagesOf(conversationId)
      .filter((m) => m.seq > afterSeq)
      .slice(0, limit)
      .map((m) => {
        const { clientMessageId: _c, ...rest } = m as HikuMessage & { clientMessageId?: string | null };
        return { ...rest };
      });
  }

  async messageByClientId(conversationId: string, clientMessageId: string): Promise<{ id: string; seq: number } | null> {
    const list = (this.mem.messages.get(conversationId) ?? []) as Array<HikuMessage & { clientMessageId: string | null }>;
    const m = list.find((x) => x.clientMessageId === clientMessageId);
    return m ? { id: m.id, seq: m.seq } : null;
  }

  async activeTurn(conversationId: string): Promise<HikuTurn | null> {
    const turn = [...this.mem.turns.values()].find((t) => t.conversationId === conversationId && (t.state === 'queued' || t.state === 'running'));
    return turn ? this.mem.getTurn(turn.id) : null;
  }
}
