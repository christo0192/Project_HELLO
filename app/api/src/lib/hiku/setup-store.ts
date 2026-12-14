/**
 * Ask Hiku: the store of slice S6 (design 3.7 attachments, 3.8 progress), kept apart from store.ts
 * and chat-store.ts so their contracts and pin tests are unchanged.
 *
 *  - Attachments: an uploaded job description that scanned clean, with its extracted text
 *    (`hiku_attachments`, migration 0196: only `scan_status = 'clean'` rows exist; text <= 100,000
 *    characters). Read back ONLY by id together with its owner and conversation, so the caller can
 *    refuse an attachment of another user or another chat.
 *  - The conversation's linked agent (`hiku_conversations.role_id`), set by the server when
 *    `agents.create_draft` (or `agents.duplicate`) succeeds, never by the model.
 *  - Agent facts for the progress panel and the conversation sub-line: COUNTS AND STATES ONLY (does
 *    the agent exist, does it have a JD, how many questions, is a chosen scorecard active and how many
 *    metrics it has). Read with the service-role client, scoped by the role ids the server linked;
 *    no text leaves this file (the JD presence is a filter, not a read of the JD).
 *
 * Every `in` filter goes through `chunkIds` (lib/id-batches.ts), so a long chat list never builds an
 * oversized URL. Errors are sanitised to stable codes like the engine store's. Never deletes.
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../id-batches.js';
import type { MemoryHikuStore } from './memory-store.js';
import { HikuStoreError } from './store.js';

export const HIKU_ATTACHMENT_MAX_CHARS = 100_000;
export const HIKU_ATTACHMENTS_PER_CONVERSATION = 3;

export interface HikuAttachmentRecord {
  id: string;
  conversationId: string;
  ownerId: string;
  filename: string;
  mime: string;
  bytes: number;
  /** Characters extracted before the 100,000 cut (so `textChars > text.length` means it was cut). */
  textChars: number;
  text: string;
  createdAt: string;
}

export interface HikuNewAttachment {
  conversationId: string;
  ownerId: string;
  filename: string;
  mime: string;
  bytes: number;
  sha256: string;
  textChars: number;
  text: string;
}

/** Counts and states of one agent (design 3.8 progress; never text). */
export interface HikuAgentFacts {
  exists: boolean;
  hasJd: boolean;
  /** null when not read (the conversation list reads no question lists, S-8). */
  questionCount: number | null;
  /** null: no scorecard chosen yet (none, or only the default one 0089 attaches at creation). */
  scorecardMetricCount: number | null;
}

export interface HikuSetupStore {
  countAttachments(conversationId: string): Promise<number>;
  insertAttachment(row: HikuNewAttachment): Promise<{ id: string; createdAt: string }>;
  /** The attachment only when it belongs to this owner AND this conversation (filtered in the read). */
  getAttachment(id: string, ownerId: string, conversationId: string): Promise<HikuAttachmentRecord | null>;
  /** Point the owner's chat at an agent; false when it is not theirs. */
  linkConversationRole(conversationId: string, ownerId: string, roleId: string): Promise<boolean>;
  /** Facts per role id; a role that cannot be read is absent from the map. */
  agentFacts(roleIds: readonly string[], opts?: { questions?: boolean }): Promise<Map<string, HikuAgentFacts>>;
  /** R50: per-candidate question sets of the role (a head count; throws when it cannot be read). */
  countCandidateQuestions(roleId: string): Promise<number>;
  /**
   * The statuses of the role's non-archived Ashby mappings (the live check; states only). One
   * role-scoped read, so it is never cut by a list page. Throws when it cannot be read.
   */
  mappingStatuses(roleId: string): Promise<string[]>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ATTACHMENT_COLUMNS = 'id, conversation_id, owner_id, filename, mime, bytes, text_chars, text, created_at';
/** Question lists are read for at most this many roles per call (the progress of one chat), S-8. */
export const HIKU_FACTS_QUESTION_ROLES = 5;
/** Metric rows per read stay under PostgREST's 1,000-row cap: <= 20 metrics x 40 versions. */
const VERSION_BATCH = 40;

type Row = Record<string, unknown>;

function toAttachment(row: Row): HikuAttachmentRecord {
  const s = (k: string): string => {
    if (typeof row[k] !== 'string') throw new HikuStoreError('hiku_store_bad_row');
    return row[k] as string;
  };
  const n = (k: string): number => {
    const v = typeof row[k] === 'string' ? Number(row[k]) : row[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new HikuStoreError('hiku_store_bad_row');
    return v;
  };
  return {
    id: s('id'),
    conversationId: s('conversation_id'),
    ownerId: s('owner_id'),
    filename: s('filename'),
    mime: s('mime'),
    bytes: n('bytes'),
    textChars: n('text_chars'),
    text: typeof row.text === 'string' ? row.text : '',
    createdAt: s('created_at'),
  };
}

function uniqueUuids(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === 'string' && UUID_RE.test(id)).map((id) => id.toLowerCase()))];
}

function questionCountOf(template: unknown): number {
  return Array.isArray(template) ? template.length : 0;
}

export function createSupabaseHikuSetupStore(client: SupabaseClient): HikuSetupStore {
  return {
    async countAttachments(conversationId) {
      const { count, error } = await client
        .from('hiku_attachments')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', conversationId);
      if (error) throw new HikuStoreError('hiku_store_attachments_read');
      return count ?? 0;
    },

    async insertAttachment(row) {
      const { data, error } = await client
        .from('hiku_attachments')
        .insert({
          conversation_id: row.conversationId,
          owner_id: row.ownerId,
          filename: row.filename,
          mime: row.mime,
          bytes: row.bytes,
          sha256: row.sha256,
          scan_status: 'clean',
          text_chars: row.textChars,
          text: row.text,
        })
        .select('id, created_at')
        .single();
      const r = data as Row | null;
      if (error || !r || typeof r.id !== 'string') throw new HikuStoreError('hiku_store_attachment_insert');
      return { id: r.id, createdAt: typeof r.created_at === 'string' ? r.created_at : new Date().toISOString() };
    },

    async getAttachment(id, ownerId, conversationId) {
      if (!UUID_RE.test(id)) return null;
      const { data, error } = await client
        .from('hiku_attachments')
        .select(ATTACHMENT_COLUMNS)
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('conversation_id', conversationId)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_attachments_read');
      return data ? toAttachment(data as Row) : null;
    },

    async linkConversationRole(conversationId, ownerId, roleId) {
      if (!UUID_RE.test(roleId)) return false;
      const { data, error } = await client
        .from('hiku_conversations')
        .update({ role_id: roleId.toLowerCase() })
        .eq('id', conversationId)
        .eq('owner_id', ownerId)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_conversation_link');
      return Array.isArray(data) && data.length > 0;
    },

    async countCandidateQuestions(roleId) {
      if (!UUID_RE.test(roleId)) throw new HikuStoreError('hiku_store_candidate_questions');
      const { count, error } = await client
        .from('candidate_screening_questions')
        // The table's key is engagement_id (0103): it has no id column.
        .select('engagement_id', { count: 'exact', head: true })
        .eq('role_id', roleId.toLowerCase());
      if (error || typeof count !== 'number') throw new HikuStoreError('hiku_store_candidate_questions');
      return count;
    },

    async mappingStatuses(roleId) {
      if (!UUID_RE.test(roleId)) throw new HikuStoreError('hiku_store_mapping_statuses');
      const { data, error } = await client
        .from('ashby_job_mappings')
        .select('status')
        .eq('role_id', roleId.toLowerCase())
        .is('archived_at', null)
        .limit(1000);
      if (error || !Array.isArray(data)) throw new HikuStoreError('hiku_store_mapping_statuses');
      return (data as Row[]).map((r) => (typeof r.status === 'string' ? r.status : 'unknown'));
    },

    async agentFacts(roleIds, opts = {}) {
      const ids = uniqueUuids(roleIds);
      const out = new Map<string, HikuAgentFacts>();
      if (ids.length === 0) return out;
      const versionOf = new Map<string, string>();
      for (const chunk of chunkIds(ids)) {
        // S-8: ids and the scorecard pointer only; question lists are read below, for a few roles.
        const { data, error } = await client
          .from('roles')
          .select('id, active_scorecard_version_id')
          .in('id', chunk);
        if (error) throw new HikuStoreError('hiku_store_agent_facts');
        for (const r of (data ?? []) as Row[]) {
          if (typeof r.id !== 'string') continue;
          out.set(r.id, { exists: true, hasJd: false, questionCount: null, scorecardMetricCount: null });
          if (typeof r.active_scorecard_version_id === 'string') versionOf.set(r.id, r.active_scorecard_version_id);
        }
        // JD presence as a filter: the JD text itself is never read here.
        const { data: withJd, error: jdError } = await client.from('roles').select('id').in('id', chunk).not('jd', 'is', null).neq('jd', '');
        if (jdError) throw new HikuStoreError('hiku_store_agent_facts');
        for (const r of (withJd ?? []) as Row[]) {
          const f = typeof r.id === 'string' ? out.get(r.id) : undefined;
          if (f) f.hasJd = true;
        }
      }
      if (opts.questions === true) {
        const known = ids.filter((id) => out.has(id));
        const at = 0;
        if (known.length > 0) {
          // A bounded batch: the first HIKU_FACTS_QUESTION_ROLES roles only.
          const { data, error } = await client.from('roles').select('id, screening_template').in('id', known.slice(at, at + HIKU_FACTS_QUESTION_ROLES));
          if (error) throw new HikuStoreError('hiku_store_agent_facts');
          for (const r of (data ?? []) as Row[]) {
            const f = typeof r.id === 'string' ? out.get(r.id) : undefined;
            if (f) f.questionCount = questionCountOf(r.screening_template);
          }
        }
      }
      // A scorecard counts as chosen when its active version was written by a person (a PUT or a
      // copy sets created_by; the default 0089 attaches at creation has none).
      const versionIds = uniqueUuids([...versionOf.values()]);
      const chosen = new Set<string>();
      for (const chunk of chunkIds(versionIds)) {
        const { data, error } = await client.from('role_scorecard_versions').select('id, created_by').in('id', chunk);
        if (error) throw new HikuStoreError('hiku_store_agent_facts');
        for (const r of (data ?? []) as Row[]) if (typeof r.id === 'string' && r.created_by != null) chosen.add(r.id);
      }
      const metrics = new Map<string, number>();
      for (const chunk of chunkIds([...chosen], VERSION_BATCH)) {
        const { data, error } = await client
          .from('role_scorecard_version_metrics')
          .select('scorecard_version_id')
          .in('scorecard_version_id', chunk);
        if (error) throw new HikuStoreError('hiku_store_agent_facts');
        for (const r of (data ?? []) as Row[]) {
          if (typeof r.scorecard_version_id === 'string') metrics.set(r.scorecard_version_id, (metrics.get(r.scorecard_version_id) ?? 0) + 1);
        }
      }
      for (const [roleId, versionId] of versionOf) {
        const f = out.get(roleId);
        if (f && chosen.has(versionId)) f.scorecardMetricCount = metrics.get(versionId) ?? 0;
      }
      return out;
    },
  };
}

/** The in-memory setup store over the engine's memory store (tests and fixtures only). */
export class MemoryHikuSetupStore implements HikuSetupStore {
  readonly attachments: Array<HikuAttachmentRecord & { sha256: string }> = [];
  /** Test seam: the facts the progress reads answer (default: nothing known). */
  facts: (roleIds: readonly string[], opts?: { questions?: boolean }) => Promise<Map<string, HikuAgentFacts>> = async () => new Map();

  constructor(private readonly mem: MemoryHikuStore) {}

  async countAttachments(conversationId: string): Promise<number> {
    return this.attachments.filter((a) => a.conversationId === conversationId).length;
  }

  async insertAttachment(row: HikuNewAttachment): Promise<{ id: string; createdAt: string }> {
    if (row.text.length > HIKU_ATTACHMENT_MAX_CHARS || row.text.includes('\u0000')) throw new HikuStoreError('hiku_store_attachment_insert');
    if (row.filename.length < 1 || row.filename.length > 200 || !/^[0-9a-f]{64}$/.test(row.sha256)) throw new HikuStoreError('hiku_store_attachment_insert');
    const id = randomUUID();
    const createdAt = new Date(this.mem.clock()).toISOString();
    this.attachments.push({ ...row, id, createdAt });
    return { id, createdAt };
  }

  async getAttachment(id: string, ownerId: string, conversationId: string): Promise<HikuAttachmentRecord | null> {
    const a = this.attachments.find((x) => x.id === id && x.ownerId === ownerId && x.conversationId === conversationId);
    if (!a) return null;
    const { sha256: _s, ...rest } = a;
    return { ...rest };
  }

  async linkConversationRole(conversationId: string, ownerId: string, roleId: string): Promise<boolean> {
    const c = this.mem.conversations.get(conversationId);
    if (!c || c.ownerId !== ownerId || !UUID_RE.test(roleId)) return false;
    (c as unknown as { roleId: string }).roleId = roleId.toLowerCase();
    return true;
  }

  async agentFacts(roleIds: readonly string[], opts?: { questions?: boolean }): Promise<Map<string, HikuAgentFacts>> {
    return this.facts(uniqueUuids(roleIds), opts);
  }

  /** Test seam: per-candidate question set counts by role id (absent: 0); a role in `failing` throws. */
  readonly candidateQuestionCounts = new Map<string, number>();
  readonly failing = new Set<string>();

  /** Test seam: the live check's statuses (default: no mapping). */
  statuses: (roleId: string) => Promise<string[]> = async () => [];

  async mappingStatuses(roleId: string): Promise<string[]> {
    if (this.failing.has(roleId.toLowerCase())) throw new HikuStoreError('hiku_store_mapping_statuses');
    return this.statuses(roleId.toLowerCase());
  }

  async countCandidateQuestions(roleId: string): Promise<number> {
    if (this.failing.has(roleId.toLowerCase())) throw new HikuStoreError('hiku_store_candidate_questions');
    return this.candidateQuestionCounts.get(roleId.toLowerCase()) ?? 0;
  }
}
