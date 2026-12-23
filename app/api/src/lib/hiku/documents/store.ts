/**
 * Ask Hiku documents: the stored pages (`hiku_documents`, migration 0242), one row per version.
 *
 * Reads and writes with the service role; every read is by id and the owner and chat checks are the caller's (the
 * rows carry `ownerId` and `conversationId` for them). Errors are sanitised to stable codes. The page source is
 * returned to the caller only; nothing in this file puts it anywhere a browser could navigate to.
 *
 * Facts the owner should have: no deletion job exists for these rows; they stay when a chat is hidden (archived); a candidate's
 * erasure does not reach them (a page may carry a candidate's name; chat messages and reports are the same today). The daily and
 * per-chat caps are counted here before each insert (`countSince`, `countInConversation`), not enforced by the database: a small
 * overshoot is possible only if one user's turns run at the same moment, which the engine limits, and the per-turn cap bounds it.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { HikuStoreError } from '../store.js';
import type { DocumentPage } from './source.js';

export interface HikuDocumentRow {
  documentId: string;
  version: number;
  conversationId: string;
  ownerId: string;
  title: string;
  summary: string;
  page: DocumentPage;
  widthPx: number | null;
  heightPx: number | null;
  html: string;
  css: string;
  createdAt: string;
}

export interface HikuNewDocument {
  /** Absent: a new document (version 1, a fresh id). Present: the next version of that document. */
  documentId?: string;
  conversationId: string;
  ownerId: string;
  title: string;
  summary: string;
  page: DocumentPage;
  widthPx: number | null;
  heightPx: number | null;
  html: string;
  css: string;
}

export interface HikuDocumentStore {
  /** Stores a new document (version 1) or the next version of one; `document_changed` when another version took the number. */
  insert(doc: HikuNewDocument): Promise<HikuDocumentRow>;
  /** The newest version of a document, or null. */
  latest(documentId: string): Promise<HikuDocumentRow | null>;
  /** One version of a document, or null. */
  get(documentId: string, version: number): Promise<HikuDocumentRow | null>;
  /** How many versions this owner stored since an instant (the daily cap). */
  countSince(ownerId: string, sinceIso: string): Promise<number>;
  /** How many versions this chat holds (the per-chat cap). */
  countInConversation(conversationId: string): Promise<number>;
}

type Row = Record<string, unknown>;

const COLUMNS = 'document_id, version, conversation_id, owner_id, title, summary, page, width_px, height_px, html, css, created_at';

function toRow(row: Row): HikuDocumentRow {
  const s = (k: string): string => {
    const v = row[k];
    if (typeof v !== 'string') throw new HikuStoreError('hiku_store_bad_row');
    return v;
  };
  const n = (k: string): number | null => (typeof row[k] === 'number' ? (row[k] as number) : null);
  const version = n('version');
  if (version === null) throw new HikuStoreError('hiku_store_bad_row');
  return {
    documentId: s('document_id'),
    version,
    conversationId: s('conversation_id'),
    ownerId: s('owner_id'),
    title: s('title'),
    summary: s('summary'),
    page: s('page') as DocumentPage,
    widthPx: n('width_px'),
    heightPx: n('height_px'),
    html: s('html'),
    css: typeof row.css === 'string' ? row.css : '',
    createdAt: s('created_at'),
  };
}

export function createSupabaseHikuDocumentStore(client: SupabaseClient): HikuDocumentStore {
  return {
    async insert(doc) {
      let version = 1;
      if (doc.documentId) {
        const { data, error } = await client
          .from('hiku_documents')
          .select('version')
          .eq('document_id', doc.documentId)
          .order('version', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) throw new HikuStoreError('hiku_store_document_read');
        if (!data) throw new HikuStoreError('hiku_store_document_missing');
        version = (data as { version: number }).version + 1;
      }
      const { data, error } = await client
        .from('hiku_documents')
        .insert({
          ...(doc.documentId ? { document_id: doc.documentId } : {}),
          version,
          conversation_id: doc.conversationId,
          owner_id: doc.ownerId,
          title: doc.title,
          summary: doc.summary,
          page: doc.page,
          width_px: doc.widthPx,
          height_px: doc.heightPx,
          html: doc.html,
          css: doc.css,
        })
        .select(COLUMNS)
        .single();
      // 23505: another version took the number between the read and the write.
      if (error?.code === '23505') throw new HikuStoreError('document_changed');
      if (error || !data) throw new HikuStoreError('hiku_store_document_insert');
      return toRow(data as Row);
    },

    async latest(documentId) {
      const { data, error } = await client
        .from('hiku_documents')
        .select(COLUMNS)
        .eq('document_id', documentId)
        .order('version', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_document_read');
      return data ? toRow(data as Row) : null;
    },

    async get(documentId, version) {
      const { data, error } = await client.from('hiku_documents').select(COLUMNS).eq('document_id', documentId).eq('version', version).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_document_read');
      return data ? toRow(data as Row) : null;
    },

    async countSince(ownerId, sinceIso) {
      const { count, error } = await client
        .from('hiku_documents')
        .select('document_id', { count: 'exact', head: true })
        .eq('owner_id', ownerId)
        .gte('created_at', sinceIso);
      if (error) throw new HikuStoreError('hiku_store_document_count');
      return count ?? 0;
    },

    async countInConversation(conversationId) {
      const { count, error } = await client.from('hiku_documents').select('document_id', { count: 'exact', head: true }).eq('conversation_id', conversationId);
      if (error) throw new HikuStoreError('hiku_store_document_count');
      return count ?? 0;
    },
  };
}

let idCounter = 0;

/** The in-memory document store (tests and the offline evaluation only). */
export class MemoryHikuDocumentStore implements HikuDocumentStore {
  readonly rows: HikuDocumentRow[] = [];
  readonly failOn = new Set<string>();
  private seq = 0;

  constructor(private readonly clock: () => number = () => Date.now(), private readonly newId: () => string = () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`) {}

  private maybeFail(op: string): void {
    if (this.failOn.has(op)) throw new HikuStoreError(`hiku_store_${op}`);
  }

  async insert(doc: HikuNewDocument): Promise<HikuDocumentRow> {
    this.maybeFail('document_insert');
    let version = 1;
    if (doc.documentId) {
      const mine = this.rows.filter((r) => r.documentId === doc.documentId);
      if (mine.length === 0) throw new HikuStoreError('hiku_store_document_missing');
      version = Math.max(...mine.map((r) => r.version)) + 1;
    }
    this.seq += 1;
    const row: HikuDocumentRow = {
      documentId: doc.documentId ?? this.newId(),
      version,
      conversationId: doc.conversationId,
      ownerId: doc.ownerId,
      title: doc.title,
      summary: doc.summary,
      page: doc.page,
      widthPx: doc.widthPx,
      heightPx: doc.heightPx,
      html: doc.html,
      css: doc.css,
      createdAt: new Date(this.clock() + this.seq).toISOString(),
    };
    this.rows.push(row);
    return { ...row };
  }

  async latest(documentId: string): Promise<HikuDocumentRow | null> {
    this.maybeFail('document_read');
    const mine = this.rows.filter((r) => r.documentId === documentId);
    if (mine.length === 0) return null;
    return { ...mine.reduce((a, b) => (b.version > a.version ? b : a)) };
  }

  async get(documentId: string, version: number): Promise<HikuDocumentRow | null> {
    this.maybeFail('document_read');
    const row = this.rows.find((r) => r.documentId === documentId && r.version === version);
    return row ? { ...row } : null;
  }

  async countSince(ownerId: string, sinceIso: string): Promise<number> {
    this.maybeFail('document_count');
    const since = Date.parse(sinceIso);
    return this.rows.filter((r) => r.ownerId === ownerId && Date.parse(r.createdAt) >= since).length;
  }

  async countInConversation(conversationId: string): Promise<number> {
    this.maybeFail('document_count');
    return this.rows.filter((r) => r.conversationId === conversationId).length;
  }
}
