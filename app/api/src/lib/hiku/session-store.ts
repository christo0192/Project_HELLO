/**
 * Ask Hiku continuous runs (calibration slice 2): the CLI session of each chat between questions
 * (migration 0220). The brain returns the session file (gzip, base64) at the end of each run; it is kept with
 * the chat and sent back for the next question.
 *
 * OWNER IN EVERY QUERY: each read and delete carries both the chat and `owner_id = <the signed-in user>`, as the
 * chat store does; a chat of someone else's reads as no session. Writes go only through hiku_session_put, which
 * checks the owner too.
 *
 * ERASURE (review finding 3): a session is only a cache and may know a person by things that carry no HIKU id,
 * so ANY candidate erasure deletes every stored session and raises the erasure epoch (lib/dsar.ts). A run reads
 * the epoch at its start and its session is stored only if no erasure happened since ('stale' otherwise). The
 * chat rebuilds from its messages. Sessions idle 30 days are dropped by the sweeper. Nothing here is logged.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { HikuStoreError } from './store.js';

export const HIKU_SESSION_IDLE_DAYS = 30;

export interface HikuStoredSession {
  conversationId: string;
  ownerId: string;
  sessionId: string;
  cliVersion: string;
  dataB64: string;
  bytes: number;
  sha256: string;
  cumulativeUsd: number;
  lastSeq: number;
  lastUsedAt: string;
}

/** A stored session without its blob: everything the engine decides on before it reads the data. */
export type HikuSessionMeta = Omit<HikuStoredSession, 'dataB64'>;

export type HikuSessionPutResult = 'stored' | 'stale' | 'not_owner';

export interface HikuSessionStore {
  get(conversationId: string, ownerId: string): Promise<HikuStoredSession | null>;
  /** The chat's session without `data_b64` (a metadata read: the blob can be megabytes). */
  peek(conversationId: string, ownerId: string): Promise<HikuSessionMeta | null>;
  /** The erasure epoch now (read at the start of a run). */
  epoch(): Promise<number>;
  /** Insert or replace the chat's session, unless an erasure happened since `epoch` was read. */
  put(session: Omit<HikuStoredSession, 'lastUsedAt'>, epoch: number): Promise<HikuSessionPutResult>;
  /** The chat's session goes (a resume that failed, an unreadable file). */
  drop(conversationId: string, ownerId: string): Promise<void>;
  /** Sessions idle since `beforeIso` (0220 hiku_sessions_drop_idle). */
  dropIdle(beforeIso: string): Promise<number>;
}

type Row = Record<string, unknown>;

const META_COLUMNS = 'conversation_id, owner_id, session_id, cli_version, bytes, sha256, cumulative_usd, last_seq, last_used_at';

function toMeta(r: Row): HikuSessionMeta {
  return {
    conversationId: String(r.conversation_id),
    ownerId: String(r.owner_id),
    sessionId: String(r.session_id),
    cliVersion: String(r.cli_version),
    bytes: Number(r.bytes) || 0,
    sha256: String(r.sha256),
    cumulativeUsd: Number(r.cumulative_usd) || 0,
    lastSeq: Number(r.last_seq) || 0,
    lastUsedAt: String(r.last_used_at),
  };
}

function toSession(r: Row): HikuStoredSession {
  return { ...toMeta(r), dataB64: String(r.data_b64) };
}

export function createSupabaseHikuSessionStore(client: SupabaseClient): HikuSessionStore {
  return {
    async get(conversationId, ownerId) {
      const { data, error } = await client.from('hiku_sessions').select('*').eq('conversation_id', conversationId).eq('owner_id', ownerId).limit(1);
      if (error) throw new HikuStoreError('hiku_session_read');
      const row = ((data ?? []) as Row[])[0];
      return row ? toSession(row) : null;
    },
    async peek(conversationId, ownerId) {
      const { data, error } = await client.from('hiku_sessions').select(META_COLUMNS).eq('conversation_id', conversationId).eq('owner_id', ownerId).limit(1);
      if (error) throw new HikuStoreError('hiku_session_read');
      const row = ((data ?? []) as Row[])[0];
      return row ? toMeta(row) : null;
    },
    async epoch() {
      const { data, error } = await client.from('hiku_session_epoch').select('epoch').eq('id', 1).limit(1);
      if (error) throw new HikuStoreError('hiku_session_read');
      const row = ((data ?? []) as Row[])[0];
      const epoch = Number(row?.epoch);
      if (!Number.isSafeInteger(epoch)) throw new HikuStoreError('hiku_session_read');
      return epoch;
    },
    async put(s, epoch) {
      const { data, error } = await client.rpc('hiku_session_put', {
        p_conversation_id: s.conversationId,
        p_owner_id: s.ownerId,
        p_session_id: s.sessionId,
        p_cli_version: s.cliVersion,
        p_data_b64: s.dataB64,
        p_bytes: s.bytes,
        p_sha256: s.sha256,
        p_cumulative_usd: s.cumulativeUsd,
        p_last_seq: s.lastSeq,
        p_epoch: epoch,
      });
      if (error) throw new HikuStoreError('hiku_session_write');
      if (data === 'stored' || data === 'stale' || data === 'not_owner') return data;
      throw new HikuStoreError('hiku_session_write');
    },
    async drop(conversationId, ownerId) {
      const { error } = await client.from('hiku_sessions').delete().eq('conversation_id', conversationId).eq('owner_id', ownerId);
      if (error) throw new HikuStoreError('hiku_session_write');
    },
    async dropIdle(beforeIso) {
      const { data, error } = await client.rpc('hiku_sessions_drop_idle', { p_before: beforeIso });
      if (error) throw new HikuStoreError('hiku_session_write');
      return typeof data === 'number' ? data : 0;
    },
  };
}

/** In memory, for tests and the offline evaluation: the same owner and epoch rules. */
export class MemoryHikuSessionStore implements HikuSessionStore {
  readonly sessions = new Map<string, HikuStoredSession>();
  private currentEpoch = 0;

  constructor(private readonly clock: () => number = () => Date.now()) {}

  async get(conversationId: string, ownerId: string) {
    const s = this.sessions.get(conversationId);
    return s && s.ownerId === ownerId ? { ...s } : null;
  }

  async peek(conversationId: string, ownerId: string) {
    const s = this.sessions.get(conversationId);
    if (!s || s.ownerId !== ownerId) return null;
    const { dataB64: _data, ...meta } = s;
    return meta;
  }

  async epoch() {
    return this.currentEpoch;
  }

  async put(s: Omit<HikuStoredSession, 'lastUsedAt'>, epoch: number): Promise<HikuSessionPutResult> {
    if (epoch !== this.currentEpoch) return 'stale';
    const prev = this.sessions.get(s.conversationId);
    if (prev && prev.ownerId !== s.ownerId) return 'not_owner';
    this.sessions.set(s.conversationId, { ...s, lastUsedAt: new Date(this.clock()).toISOString() });
    return 'stored';
  }

  async drop(conversationId: string, ownerId: string) {
    if (this.sessions.get(conversationId)?.ownerId === ownerId) this.sessions.delete(conversationId);
  }

  async dropIdle(beforeIso: string) {
    let n = 0;
    for (const [id, s] of this.sessions) {
      if (s.lastUsedAt < beforeIso) {
        this.sessions.delete(id);
        n += 1;
      }
    }
    return n;
  }

  /** Any candidate erasure (0220 hiku_sessions_erase_all): every session goes, the epoch moves on. */
  eraseAll(): number {
    const n = this.sessions.size;
    this.sessions.clear();
    this.currentEpoch += 1;
    return n;
  }
}
