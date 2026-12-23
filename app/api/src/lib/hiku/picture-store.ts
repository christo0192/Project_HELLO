/**
 * Ask Hiku: the store of pasted pictures (migration 0241 `hiku_pictures`), kept apart from store.ts, chat-store.ts
 * and setup-store.ts so their contracts and pin tests are unchanged.
 *
 * Every read and write carries the OWNER and the CHAT: a picture of someone else's chat, or of another of the
 * owner's chats, reads as no picture (the route answers the same 404 as for a missing one). The writes:
 *   - insert (only pictures that scanned clean ever get here);
 *   - claim: ONE update statement takes the pictures for a message, and only pictures that are free (and not past
 *     their hour) or already held by this same client id. A picture a sent message carries cannot be taken by another
 *     message. If the statement took fewer than asked, what it took is let go again and the claim is refused;
 *   - release: lets go only of what this client id holds (the route never calls it for a message that was stored);
 *   - deleteUnclaimed and expireUnclaimed: a picture nobody sent can be deleted by its owner, and is dropped after an
 *     hour;
 *   - markRefused: the model API refused a run that carried it, so it is never sent again.
 * Nothing else deletes: a chat's pictures go with the chat by cascade, but no job deletes chats today; a candidate
 * erasure deletes every picture (hiku_pictures_erase_all, called by lib/dsar.ts). Errors are sanitised to stable codes.
 * The bytes are never logged.
 *
 * Bytes travel through PostgREST as the `\x` hex text of a bytea column.
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../id-batches.js';
import type { MemoryHikuStore } from './memory-store.js';
import { HIKU_PICTURE_MAX_BYTES, HIKU_PICTURES_PENDING_TTL_MS, HIKU_PICTURES_PER_MESSAGE, isHikuPictureMime, type HikuPictureMime, type HikuPictureRef } from './pictures.js';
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
  /** The model API refused a run that carried it: do not send it again. */
  refused: boolean;
}

export interface HikuPictureStore {
  insert(row: HikuNewPicture): Promise<{ id: string; createdAt: string }>;
  /** Pictures of this chat that no message carries yet and that are not past their hour. */
  countPending(conversationId: string, ownerId: string): Promise<number>;
  /** Delete this owner's unsent pictures of this chat that are past their hour. Returns how many. */
  expireUnclaimed(conversationId: string, ownerId: string): Promise<number>;
  /**
   * The message with this client id takes these pictures, in this order, in ONE statement. Only the owner's pictures of
   * THIS chat that are free (and fresh) or already held by this same client id can be taken. Null when any of them
   * cannot be, and then none is.
   */
  claim(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<HikuPictureRef[] | null>;
  /** Let go of the pictures THIS client id holds (they wait again). Never touches a picture another message holds. */
  release(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<void>;
  /** Delete one picture, only when it is the owner's, in this chat and not carried by any message. True when deleted. */
  deleteUnclaimed(id: string, ownerId: string, conversationId: string): Promise<boolean>;
  /** The model API refused a run that carried these pictures. */
  markRefused(ids: readonly string[], ownerId: string, conversationId: string): Promise<void>;
  /** One picture with its bytes, only for its owner and its chat. */
  read(id: string, ownerId: string, conversationId: string): Promise<HikuStoredPicture | null>;
  /** The pictures by id (those found, owner and chat checked), bytes included. */
  readMany(ids: readonly string[], ownerId: string, conversationId: string): Promise<Map<string, HikuStoredPicture>>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_COLUMNS = 'id, mime, bytes, width, height';
const DATA_COLUMNS = 'id, mime, bytes, width, height, data, model_refused';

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

/** The cut-off: a picture nobody sent, made before this, is expired. */
function cutoffIso(nowMs: number): string {
  return new Date(nowMs - HIKU_PICTURES_PENDING_TTL_MS).toISOString();
}

export function createSupabaseHikuPictureStore(client: SupabaseClient, clock: () => number = () => Date.now()): HikuPictureStore {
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
        .is('claimed_by', null)
        .gte('created_at', cutoffIso(clock()));
      if (error) throw new HikuStoreError('hiku_store_pictures_read');
      return count ?? 0;
    },

    async expireUnclaimed(conversationId, ownerId) {
      const { data, error } = await client
        .from('hiku_pictures')
        .delete()
        .eq('conversation_id', conversationId)
        .eq('owner_id', ownerId)
        .is('claimed_by', null)
        .lt('created_at', cutoffIso(clock()))
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_picture_expire');
      return Array.isArray(data) ? data.length : 0;
    },

    async claim(ids, ownerId, conversationId, clientMessageId) {
      const wanted = ids.map((id) => id.toLowerCase());
      // At most one message's worth: the lists below are never longer than that.
      if (wanted.length === 0 || wanted.length > HIKU_PICTURES_PER_MESSAGE || new Set(wanted).size !== wanted.length || wanted.some((id) => !UUID_RE.test(id))) return null;
      if (!UUID_RE.test(clientMessageId)) return null;
      // ONE statement: update ... where (free and fresh) or held by this same id, returning what it took.
      const { data, error } = await client
        .from('hiku_pictures')
        .update({ claimed_by: clientMessageId })
        .in('id', wanted)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId)
        .or(`and(claimed_by.is.null,created_at.gte.${cutoffIso(clock())}),claimed_by.eq.${clientMessageId}`)
        .select(META_COLUMNS);
      if (error) throw new HikuStoreError('hiku_store_picture_claim');
      const byId = new Map<string, HikuPictureRef>();
      for (const r of (data ?? []) as Row[]) {
        const ref = toRef(r);
        byId.set(ref.id, ref);
      }
      if (wanted.some((id) => !byId.has(id))) {
        // Fewer than asked: let go of what this statement took, so a refused message leaves nothing held.
        const took = [...byId.keys()];
        if (took.length > 0) await this.release(took, ownerId, conversationId, clientMessageId).catch(() => undefined);
        return null;
      }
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

    async deleteUnclaimed(id, ownerId, conversationId) {
      if (!UUID_RE.test(id)) return false;
      const { data, error } = await client
        .from('hiku_pictures')
        .delete()
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId)
        .is('claimed_by', null)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_picture_delete');
      return Array.isArray(data) && data.length > 0;
    },

    async markRefused(ids, ownerId, conversationId) {
      const wanted = ids.map((id) => id.toLowerCase()).filter((id) => UUID_RE.test(id)).slice(0, HIKU_PICTURES_PER_MESSAGE);
      if (wanted.length === 0) return;
      const { error } = await client
        .from('hiku_pictures')
        .update({ model_refused: true })
        .in('id', wanted)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId);
      if (error) throw new HikuStoreError('hiku_store_picture_refused');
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
      return { ref: toRef(r), data: bytesFromPostgrest(r.data), refused: r.model_refused === true };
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
          out.set(ref.id, { ref, data: bytesFromPostgrest(r.data), refused: r.model_refused === true });
        }
      }
      return out;
    },
  };
}

type MemRow = HikuPictureRef & { conversationId: string; ownerId: string; sha256: string; data: Buffer; claimedBy: string | null; refused: boolean; createdAtMs: number };

/** The in-memory picture store (tests and the offline evaluation): the same rules as the database one. */
export class MemoryHikuPictureStore implements HikuPictureStore {
  readonly pictures = new Map<string, MemRow>();
  /** Test seam: operation names that throw a HikuStoreError. */
  readonly failOn = new Set<string>();

  constructor(private readonly mem?: MemoryHikuStore) {}

  private now(): number {
    return this.mem?.clock() ?? Date.now();
  }

  private maybeFail(op: string): void {
    if (this.failOn.has(op)) throw new HikuStoreError(`hiku_store_${op}`);
  }

  private fresh(p: MemRow): boolean {
    return p.createdAtMs >= this.now() - HIKU_PICTURES_PENDING_TTL_MS;
  }

  async insert(row: HikuNewPicture): Promise<{ id: string; createdAt: string }> {
    this.maybeFail('picture_insert');
    if (row.data.length !== row.bytes || row.bytes < 1 || row.bytes > HIKU_PICTURE_MAX_BYTES || !/^[0-9a-f]{64}$/.test(row.sha256)) throw new HikuStoreError('hiku_store_picture_insert');
    const id = randomUUID();
    const createdAtMs = this.now();
    this.pictures.set(id, { id, mime: row.mime, bytes: row.bytes, width: row.width, height: row.height, conversationId: row.conversationId, ownerId: row.ownerId, sha256: row.sha256, data: Buffer.from(row.data), claimedBy: null, refused: false, createdAtMs });
    return { id, createdAt: new Date(createdAtMs).toISOString() };
  }

  async countPending(conversationId: string, ownerId: string): Promise<number> {
    this.maybeFail('pictures_read');
    return [...this.pictures.values()].filter((p) => p.conversationId === conversationId && p.ownerId === ownerId && p.claimedBy === null && this.fresh(p)).length;
  }

  async expireUnclaimed(conversationId: string, ownerId: string): Promise<number> {
    this.maybeFail('picture_expire');
    let n = 0;
    for (const [id, p] of this.pictures) {
      if (p.conversationId === conversationId && p.ownerId === ownerId && p.claimedBy === null && !this.fresh(p)) {
        this.pictures.delete(id);
        n += 1;
      }
    }
    return n;
  }

  async claim(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<HikuPictureRef[] | null> {
    this.maybeFail('picture_claim');
    const wanted = ids.map((id) => id.toLowerCase());
    if (wanted.length === 0 || wanted.length > HIKU_PICTURES_PER_MESSAGE || new Set(wanted).size !== wanted.length) return null;
    const found = wanted.map((id) => this.pictures.get(id));
    const takeable = (p: MemRow | undefined): p is MemRow => p !== undefined && p.ownerId === ownerId && p.conversationId === conversationId
      && ((p.claimedBy === null && this.fresh(p)) || p.claimedBy === clientMessageId);
    // All or nothing, as the store's statement-then-let-go is.
    if (!found.every(takeable)) return null;
    for (const p of found) (p as MemRow).claimedBy = clientMessageId;
    return found.map((p) => ({ id: p!.id, mime: p!.mime, bytes: p!.bytes, width: p!.width, height: p!.height }));
  }

  async release(ids: readonly string[], ownerId: string, conversationId: string, clientMessageId: string): Promise<void> {
    for (const id of ids) {
      const p = this.pictures.get(id.toLowerCase());
      if (p && p.ownerId === ownerId && p.conversationId === conversationId && p.claimedBy === clientMessageId) p.claimedBy = null;
    }
  }

  async deleteUnclaimed(id: string, ownerId: string, conversationId: string): Promise<boolean> {
    this.maybeFail('picture_delete');
    const p = this.pictures.get(id.toLowerCase());
    if (!p || p.ownerId !== ownerId || p.conversationId !== conversationId || p.claimedBy !== null) return false;
    this.pictures.delete(p.id);
    return true;
  }

  async markRefused(ids: readonly string[], ownerId: string, conversationId: string): Promise<void> {
    this.maybeFail('picture_refused');
    for (const id of ids) {
      const p = this.pictures.get(id.toLowerCase());
      if (p && p.ownerId === ownerId && p.conversationId === conversationId) p.refused = true;
    }
  }

  /** A candidate erasure (hiku_pictures_erase_all): every picture goes. */
  eraseAll(): number {
    const n = this.pictures.size;
    this.pictures.clear();
    return n;
  }

  async read(id: string, ownerId: string, conversationId: string): Promise<HikuStoredPicture | null> {
    this.maybeFail('pictures_read');
    const p = this.pictures.get(id.toLowerCase());
    if (!p || p.ownerId !== ownerId || p.conversationId !== conversationId) return null;
    return { ref: { id: p.id, mime: p.mime, bytes: p.bytes, width: p.width, height: p.height }, data: Buffer.from(p.data), refused: p.refused };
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
