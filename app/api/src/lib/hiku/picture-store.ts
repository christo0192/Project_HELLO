/**
 * Ask Hiku: the store of pasted pictures (migration 0241 `hiku_pictures`), kept apart from store.ts, chat-store.ts
 * and setup-store.ts so their contracts and pin tests are unchanged.
 *
 * Every read and write carries the OWNER and the CHAT: a picture of someone else's chat, or of another of the
 * owner's chats, reads as no picture (the route answers the same 404 as for a missing one). Writes are an insert
 * (only pictures that scanned clean ever get here), a claim (one message takes a picture, once) and nothing else;
 * nothing here deletes (the chat's retention does, by cascade). Errors are sanitised to stable codes. The bytes are
 * never logged.
 *
 * Bytes travel through PostgREST as the `\x` hex text of a bytea column.
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../id-batches.js';
import type { MemoryHikuStore } from './memory-store.js';
import { HIKU_PICTURES_PER_MESSAGE, isHikuPictureMime, type HikuPictureMime, type HikuPictureRef } from './pictures.js';
import { HikuStoreError } from './store.js';

export interface HikuNewPicture {
  conversationId: string;
  ownerId: string;
  mime: HikuPictureMime;
  bytes: number;
  width: number;
  height: number;
  sha256: string;
  data: Buffer;
}

export interface HikuStoredPicture {
  ref: HikuPictureRef;
  data: Buffer;
}

export interface HikuPictureStore {
  insert(row: HikuNewPicture): Promise<{ id: string; createdAt: string }>;
  /** Pictures of this chat that no message carries yet. */
  countPending(conversationId: string, ownerId: string): Promise<number>;
  /**
   * The message with this client id takes these pictures, in this order. Only the owner's pictures of THIS chat can be
   * taken (a picture of another user's chat, or of another of the owner's chats, reads as missing). A picture may be
   * taken again by a later message of the same chat (Retry after an error reply sends the same pictures once more).
   * Null when any of them cannot be taken, and then none is.
   */
  claim(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<HikuPictureRef[] | null>;
  /** Let go of the pictures a refused or failed message had taken (only those this client id holds): they wait again. */
  release(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<void>;
  /** One picture with its bytes, only for its owner and its chat. */
  read(id: string, ownerId: string, conversationId: string): Promise<HikuStoredPicture | null>;
  /** The pictures by id (those found, owner and chat checked), bytes included. */
  readMany(ids: readonly string[], ownerId: string, conversationId: string): Promise<Map<string, HikuStoredPicture>>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_COLUMNS = 'id, mime, bytes, width, height';
const DATA_COLUMNS = 'id, mime, bytes, width, height, data';

type Row = Record<string, unknown>;

function toRef(row: Row): HikuPictureRef {
  const n = (k: string): number => {
    const v = typeof row[k] === 'string' ? Number(row[k]) : row[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new HikuStoreError('hiku_store_bad_row');
    return v;
  };
  if (typeof row.id !== 'string' || !isHikuPictureMime(row.mime)) throw new HikuStoreError('hiku_store_bad_row');
  return { id: row.id.toLowerCase(), mime: row.mime, bytes: n('bytes'), width: n('width'), height: n('height') };
}

/** PostgREST returns a bytea column as `\x<hex>`. */
export function bytesFromPostgrest(value: unknown): Buffer {
  if (typeof value !== 'string' || !value.startsWith('\\x')) throw new HikuStoreError('hiku_store_bad_row');
  return Buffer.from(value.slice(2), 'hex');
}

export function createSupabaseHikuPictureStore(client: SupabaseClient): HikuPictureStore {
  return {
    async insert(row) {
      const { data, error } = await client
        .from('hiku_pictures')
        .insert({
          conversation_id: row.conversationId,
          owner_id: row.ownerId,
          mime: row.mime,
          bytes: row.bytes,
          width: row.width,
          height: row.height,
          sha256: row.sha256,
          scan_status: 'clean',
          data: `\\x${row.data.toString('hex')}`,
        })
        .select('id, created_at')
        .single();
      const r = data as Row | null;
      if (error || !r || typeof r.id !== 'string') throw new HikuStoreError('hiku_store_picture_insert');
      return { id: r.id, createdAt: typeof r.created_at === 'string' ? r.created_at : new Date().toISOString() };
    },

    async countPending(conversationId, ownerId) {
      const { count, error } = await client
        .from('hiku_pictures')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', conversationId)
        .eq('owner_id', ownerId)
        .is('claimed_by', null);
      if (error) throw new HikuStoreError('hiku_store_pictures_read');
      return count ?? 0;
    },

    async claim(ids, ownerId, conversationId, clientMessageId) {
      const wanted = ids.map((id) => id.toLowerCase());
      // At most one message's worth: the lists below are never longer than that.
      if (wanted.length === 0 || wanted.length > HIKU_PICTURES_PER_MESSAGE || new Set(wanted).size !== wanted.length || wanted.some((id) => !UUID_RE.test(id))) return null;
      const { data: found, error: readError } = await client
        .from('hiku_pictures')
        .select(META_COLUMNS)
        .in('id', wanted)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId);
      if (readError) throw new HikuStoreError('hiku_store_picture_claim');
      const byId = new Map<string, HikuPictureRef>();
      for (const r of (found ?? []) as Row[]) {
        const ref = toRef(r);
        byId.set(ref.id, ref);
      }
      if (wanted.some((id) => !byId.has(id))) return null;
      const { error } = await client
        .from('hiku_pictures')
        .update({ claimed_by: clientMessageId })
        .in('id', wanted)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId);
      if (error) throw new HikuStoreError('hiku_store_picture_claim');
      return wanted.map((id) => byId.get(id) as HikuPictureRef);
    },

    async release(ids, ownerId, conversationId, clientMessageId) {
      const wanted = ids.map((id) => id.toLowerCase()).filter((id) => UUID_RE.test(id)).slice(0, HIKU_PICTURES_PER_MESSAGE);
      if (wanted.length === 0) return;
      const { error } = await client
        .from('hiku_pictures')
        .update({ claimed_by: null })
        .in('id', wanted)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId)
        .eq('claimed_by', clientMessageId);
      if (error) throw new HikuStoreError('hiku_store_picture_claim');
    },

    async read(id, ownerId, conversationId) {
      if (!UUID_RE.test(id)) return null;
      const { data, error } = await client
        .from('hiku_pictures')
        .select(DATA_COLUMNS)
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_pictures_read');
      if (!data) return null;
      const r = data as Row;
      return { ref: toRef(r), data: bytesFromPostgrest(r.data) };
    },

    async readMany(ids, ownerId, conversationId) {
      const out = new Map<string, HikuStoredPicture>();
      const wanted = [...new Set(ids.map((id) => id.toLowerCase()).filter((id) => UUID_RE.test(id)))];
      // A few at a time: the bytes of a batch are held in memory together.
      for (const chunk of chunkIds(wanted, 4)) {
        const { data, error } = await client
          .from('hiku_pictures')
          .select(DATA_COLUMNS)
          .in('id', chunk)
          .eq('owner_id', ownerId)
          .eq('conversation_id', conversationId);
        if (error) throw new HikuStoreError('hiku_store_pictures_read');
        for (const r of (data ?? []) as Row[]) {
          const ref = toRef(r);
          out.set(ref.id, { ref, data: bytesFromPostgrest(r.data) });
        }
      }
      return out;
    },
  };
}

/** The in-memory picture store (tests and the offline evaluation). */
export class MemoryHikuPictureStore implements HikuPictureStore {
  readonly pictures = new Map<string, HikuPictureRef & { conversationId: string; ownerId: string; sha256: string; data: Buffer; claimedBy: string | null }>();
  /** Test seam: operation names that throw a HikuStoreError. */
  readonly failOn = new Set<string>();

  constructor(private readonly mem?: MemoryHikuStore) {}

  private maybeFail(op: string): void {
    if (this.failOn.has(op)) throw new HikuStoreError(`hiku_store_${op}`);
  }

  async insert(row: HikuNewPicture): Promise<{ id: string; createdAt: string }> {
    this.maybeFail('picture_insert');
    if (row.data.length !== row.bytes || row.bytes < 1 || row.bytes > 5 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(row.sha256)) throw new HikuStoreError('hiku_store_picture_insert');
    const id = randomUUID();
    this.pictures.set(id, { id, mime: row.mime, bytes: row.bytes, width: row.width, height: row.height, conversationId: row.conversationId, ownerId: row.ownerId, sha256: row.sha256, data: Buffer.from(row.data), claimedBy: null });
    return { id, createdAt: new Date(this.mem?.clock() ?? Date.now()).toISOString() };
  }

  async countPending(conversationId: string, ownerId: string): Promise<number> {
    this.maybeFail('pictures_read');
    return [...this.pictures.values()].filter((p) => p.conversationId === conversationId && p.ownerId === ownerId && p.claimedBy === null).length;
  }

  async claim(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<HikuPictureRef[] | null> {
    this.maybeFail('picture_claim');
    const wanted = ids.map((id) => id.toLowerCase());
    if (wanted.length === 0 || new Set(wanted).size !== wanted.length) return null;
    const found = wanted.map((id) => this.pictures.get(id));
    if (found.some((p) => !p || p.ownerId !== ownerId || p.conversationId !== conversationId)) return null;
    for (const p of found) (p as { claimedBy: string | null }).claimedBy = clientMessageId;
    return found.map((p) => ({ id: p!.id, mime: p!.mime, bytes: p!.bytes, width: p!.width, height: p!.height }));
  }

  async release(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<void> {
    for (const id of ids) {
      const p = this.pictures.get(id.toLowerCase());
      if (p && p.ownerId === ownerId && p.conversationId === conversationId && p.claimedBy === clientMessageId) p.claimedBy = null;
    }
  }

  async read(id: string, ownerId: string, conversationId: string): Promise<HikuStoredPicture | null> {
    this.maybeFail('pictures_read');
    const p = this.pictures.get(id.toLowerCase());
    if (!p || p.ownerId !== ownerId || p.conversationId !== conversationId) return null;
    return { ref: { id: p.id, mime: p.mime, bytes: p.bytes, width: p.width, height: p.height }, data: Buffer.from(p.data) };
  }

  async readMany(ids: readonly string[], ownerId: string, conversationId: string): Promise<Map<string, HikuStoredPicture>> {
    const out = new Map<string, HikuStoredPicture>();
    for (const id of ids) {
      const found = await this.read(id, ownerId, conversationId);
      if (found) out.set(found.ref.id, found);
    }
    return out;
  }
}
