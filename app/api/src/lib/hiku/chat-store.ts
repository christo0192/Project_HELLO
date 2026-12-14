/**
 * Ask Hiku: the chat-side reads and writes the routes need on top of the engine's store
 * (design 3.4 and 3.8, the Hiku tables migration): create and list a user's chats, read messages after a seq,
 * find the chat's active turn and its pending card, and decline that card when a new message
 * arrives (design 3.8 step 1, `hiku_decide_pending_action(..., 'decline', 'new_message')`).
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
  lastSeq: number;
  createdAt: string;
  lastMessageAt: string;
}

export interface HikuPendingCard {
  id: string;
  tool: string;
  expiresAt: string;
}

export type HikuDeclineResult = 'declined' | 'not_found' | 'already_decided' | 'expired' | 'hash_mismatch';

export interface HikuChatStore {
  createConversation(input: { ownerId: string; kind: HikuConversationKind; title: string }): Promise<HikuConversationRecord>;
  /** The owner's active chats, most recent first. */
  listConversations(ownerId: string, limit: number): Promise<HikuConversationRecord[]>;
  getConversation(id: string): Promise<HikuConversationRecord | null>;
  /** How many active (not archived) chats the owner has. */
  countActiveConversations(ownerId: string): Promise<number>;
  /** Archive the owner's active chat; null when it is not theirs or not active. Never deletes. */
  archiveConversation(id: string, ownerId: string): Promise<HikuConversationRecord | null>;
  /** Messages with seq > afterSeq, oldest first, at most `limit`. */
  listMessagesAfter(conversationId: string, afterSeq: number, limit: number): Promise<HikuMessage[]>;
  /** The message a user posted with this client id, if any (the idempotency check before anything else). */
  messageByClientId(conversationId: string, clientMessageId: string): Promise<{ id: string; seq: number } | null>;
  /** The chat's queued or running turn (at most one, by the migration's unique index). */
  activeTurn(conversationId: string): Promise<HikuTurn | null>;
  /** The chat's undecided card, if any (at most one, by the migration's unique index). */
  pendingCard(conversationId: string): Promise<HikuPendingCard | null>;
  /** Decline a card because a new message arrived (single use, never after expiry: the migration's decide function). */
  declineForNewMessage(actionId: string, userId: string): Promise<HikuDeclineResult>;
}

/** RPC argument names this store sends (pinned against the migration by a test). */
export const HIKU_CHAT_RPC_ARGS = Object.freeze({
  hiku_decide_pending_action: ['p_action_id', 'p_user_id', 'p_decision', 'p_decided_by', 'p_preview_hash'],
} as const);

const CONVERSATION_COLUMNS = 'id, owner_id, title, kind, status, role_id, mapping_id, last_seq, created_at, last_message_at';

type Row = Record<string, unknown>;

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
    lastSeq: seq,
    createdAt: str('created_at'),
    lastMessageAt: str('last_message_at'),
  };
}

const DECLINE_RESULTS: readonly HikuDeclineResult[] = ['declined', 'not_found', 'already_decided', 'expired', 'hash_mismatch'];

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

    async pendingCard(conversationId) {
      const { data, error } = await client
        .from('hiku_pending_actions')
        .select('id, tool, expires_at')
        .eq('conversation_id', conversationId)
        .eq('state', 'pending')
        .limit(1);
      if (error) throw new HikuStoreError('hiku_store_pending_read');
      const row = Array.isArray(data) ? (data[0] as Row | undefined) : undefined;
      if (!row || typeof row.id !== 'string' || typeof row.tool !== 'string' || typeof row.expires_at !== 'string') return null;
      return { id: row.id, tool: row.tool, expiresAt: row.expires_at };
    },

    async declineForNewMessage(actionId, userId) {
      const { data, error } = await client.rpc('hiku_decide_pending_action', {
        p_action_id: actionId,
        p_user_id: userId,
        p_decision: 'decline',
        p_decided_by: 'new_message',
        p_preview_hash: null,
      });
      if (error) throw new HikuStoreError('hiku_store_pending_decide');
      if (typeof data !== 'string' || !(DECLINE_RESULTS as readonly string[]).includes(data)) {
        throw new HikuStoreError('hiku_store_pending_decide');
      }
      return data as HikuDeclineResult;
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
    const extra = c as unknown as { roleId?: string | null; mappingId?: string | null };
    return {
      id: c.id,
      ownerId: c.ownerId,
      title: c.title,
      kind: c.kind,
      status: c.status,
      roleId: extra.roleId ?? null,
      mappingId: extra.mappingId ?? null,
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

  async pendingCard(conversationId: string): Promise<HikuPendingCard | null> {
    const p = this.mem.pendingActions.find((a) => a.conversationId === conversationId && a.state === 'pending');
    return p ? { id: p.id, tool: p.tool, expiresAt: p.expiresAt } : null;
  }

  async declineForNewMessage(actionId: string, userId: string): Promise<HikuDeclineResult> {
    const p = this.mem.pendingActions.find((a) => a.id === actionId);
    if (!p || p.userId !== userId) return 'not_found';
    if (p.state !== 'pending') return 'already_decided';
    const now = new Date(this.mem.clock()).toISOString();
    if (Date.parse(p.expiresAt) <= this.mem.clock()) {
      p.state = 'expired';
      p.decidedBy = 'expiry';
      p.decidedAt = now;
      return 'expired';
    }
    p.state = 'declined';
    p.decidedBy = 'new_message';
    p.decidedAt = now;
    return 'declined';
  }
}
