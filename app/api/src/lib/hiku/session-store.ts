/**
 * Ask Hiku continuous runs (calibration slice 2): the CLI session of each chat between questions
 * (migration 0219). The brain returns the session file (gzip, base64) at the end of each run; it is kept with
 * the chat and sent back for the next question.
 *
 * OWNER IN EVERY QUERY: each read and write carries both the chat and `owner_id = <the signed-in user>`, as the
 * chat store does; a chat of someone else's reads as no session. The candidates a session names are kept
 * beside it so a candidate's erasure deletes every session that may hold them (lib/dsar.ts). Sessions idle 30
 * days are dropped by the sweeper. Nothing here is logged except sizes.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { HikuStoreError } from './store.js';

/** Stored sessions (gzip, base64) at most this long: a longer one is not stored (the chat rebuilds). */
export const HIKU_SESSION_MAX_B64 = 6 * 1024 * 1024;
export const HIKU_SESSION_IDLE_DAYS = 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export interface HikuSessionStore {
  get(conversationId: string, ownerId: string): Promise<HikuStoredSession | null>;
  /** Insert or replace the chat's session, with the candidates it names. */
  put(session: Omit<HikuStoredSession, 'lastUsedAt'>, candidateIds: readonly string[]): Promise<void>;
  /** The chat's session goes (a resume that failed, an unreadable file). */
  drop(conversationId: string, ownerId: string): Promise<void>;
  /** Sessions idle since `beforeIso` (0219 hiku_sessions_drop_idle). */
  dropIdle(beforeIso: string): Promise<number>;
}

type Row = Record<string, unknown>;

function toSession(r: Row): HikuStoredSession {
  return {
    conversationId: String(r.conversation_id),
    ownerId: String(r.owner_id),
    sessionId: String(r.session_id),
    cliVersion: String(r.cli_version),
    dataB64: String(r.data_b64),
    bytes: Number(r.bytes) || 0,
    sha256: String(r.sha256),
    cumulativeUsd: Number(r.cumulative_usd) || 0,
    lastSeq: Number(r.last_seq) || 0,
    lastUsedAt: String(r.last_used_at),
  };
}

export function createSupabaseHikuSessionStore(client: SupabaseClient): HikuSessionStore {
  return {
    async get(conversationId, ownerId) {
      const { data, error } = await client.from('hiku_sessions').select('*').eq('conversation_id', conversationId).eq('owner_id', ownerId).limit(1);
      if (error) throw new HikuStoreError('hiku_session_read');
      const row = ((data ?? []) as Row[])[0];
      return row ? toSession(row) : null;
    },
    async put(s, candidateIds) {
      // A chat has one owner for life, and the engine writes only for a chat it read with that owner; the
      // read here refuses a row of another owner all the same (an upsert carries no filter).
      const { data: held, error: heldError } = await client.from('hiku_sessions').select('owner_id').eq('conversation_id', s.conversationId).limit(1);
      if (heldError) throw new HikuStoreError('hiku_session_read');
      const heldOwner = ((held ?? []) as Row[])[0]?.owner_id;
      if (heldOwner !== undefined && heldOwner !== s.ownerId) throw new HikuStoreError('hiku_session_write');
      const { error } = await client.from('hiku_sessions').upsert({
        conversation_id: s.conversationId, owner_id: s.ownerId, session_id: s.sessionId, cli_version: s.cliVersion, format: 1,
        data_b64: s.dataB64, bytes: s.bytes, sha256: s.sha256, cumulative_usd: s.cumulativeUsd, last_seq: s.lastSeq, last_used_at: new Date().toISOString(),
      }, { onConflict: 'conversation_id' });
      if (error) throw new HikuStoreError('hiku_session_write');
      const ids = [...new Set(candidateIds.filter((id) => UUID_RE.test(id)).map((id) => id.toLowerCase()))].slice(0, 2_000);
      if (ids.length > 0) {
        const { error: candError } = await client.from('hiku_session_candidates')
          .upsert(ids.map((candidate_id) => ({ conversation_id: s.conversationId, candidate_id })), { onConflict: 'conversation_id,candidate_id', ignoreDuplicates: true });
        if (candError) throw new HikuStoreError('hiku_session_write');
      }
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

/** In memory, for tests and the offline evaluation: the same owner rule. */
export class MemoryHikuSessionStore implements HikuSessionStore {
  readonly sessions = new Map<string, HikuStoredSession>();
  readonly candidates = new Map<string, Set<string>>();

  constructor(private readonly clock: () => number = () => Date.now()) {}

  async get(conversationId: string, ownerId: string) {
    const s = this.sessions.get(conversationId);
    return s && s.ownerId === ownerId ? { ...s } : null;
  }

  async put(s: Omit<HikuStoredSession, 'lastUsedAt'>, candidateIds: readonly string[]) {
    const prev = this.sessions.get(s.conversationId);
    if (prev && prev.ownerId !== s.ownerId) throw new HikuStoreError('hiku_session_write');
    this.sessions.set(s.conversationId, { ...s, lastUsedAt: new Date(this.clock()).toISOString() });
    const set = this.candidates.get(s.conversationId) ?? new Set<string>();
    for (const id of candidateIds) if (UUID_RE.test(id)) set.add(id.toLowerCase());
    this.candidates.set(s.conversationId, set);
  }

  async drop(conversationId: string, ownerId: string) {
    if (this.sessions.get(conversationId)?.ownerId === ownerId) {
      this.sessions.delete(conversationId);
      this.candidates.delete(conversationId);
    }
  }

  async dropIdle(beforeIso: string) {
    let n = 0;
    for (const [id, s] of this.sessions) {
      if (s.lastUsedAt < beforeIso) {
        this.sessions.delete(id);
        this.candidates.delete(id);
        n += 1;
      }
    }
    return n;
  }

  /** The erasure (0219 hiku_session_erase_candidate). */
  eraseCandidate(candidateId: string): number {
    let n = 0;
    for (const [id, set] of this.candidates) {
      if (set.has(candidateId.toLowerCase())) {
        this.sessions.delete(id);
        this.candidates.delete(id);
        n += 1;
      }
    }
    return n;
  }
}
