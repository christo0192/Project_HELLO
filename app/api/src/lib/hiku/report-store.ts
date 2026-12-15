/**
 * Ask Hiku, slice S7: the stored reports (`hiku_reports`, the Hiku tables migration) and the digest's
 * once-a-day claim on a chat (`hiku_conversations.digest_opt_in` / `digest_last_posted_on`). New
 * tables only; no existing table is written except `audit_events`, where an export adds one
 * `export_completed` row exactly as the existing export paths write it (routes/export.ts).
 *
 * Kept apart from store.ts so the engine's store contract is unchanged. The Supabase implementation
 * reads and writes with the service role; every read is scoped by id and the owner check is the
 * caller's (`ownerId` is returned for it). Errors are sanitised to stable codes.
 *
 * The digest claim (design 7) is ONE conditional UPDATE: it sets `digest_last_posted_on` to today
 * only when the chat is the caller's, active, opted in, and not yet posted today. Postgres row
 * locking makes it exactly-once across machines: a second machine's UPDATE waits for the first, then
 * re-checks its WHERE clause, finds today's date and updates nothing. No migration is needed.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { MemoryHikuStore } from './memory-store.js';
import { HIKU_REPORT_KINDS, type HikuReportKind } from './report-messages.js';
import type { HikuReportData, HikuStoredReport } from './reports.js';
import { HikuStoreError } from './store.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface HikuNewReport {
  ownerId: string;
  conversationId: string | null;
  kind: HikuReportKind;
  params: Record<string, unknown>;
  data: HikuReportData;
  sources: unknown;
}

export interface HikuReportExportAudit {
  actorId: string;
  reportId: string;
  format: 'csv' | 'print';
  kind: HikuReportKind;
  correlationId: string | null;
}

export interface HikuReportStore {
  insertReport(report: HikuNewReport): Promise<HikuStoredReport>;
  /** How many reports this owner stored since an instant (the daily cap, review S2; owner + time index). */
  countReportsSince(ownerId: string, sinceIso: string): Promise<number>;
  /** A stored report by id (no owner filter: the caller checks owner or admin). */
  getReport(id: string): Promise<HikuStoredReport | null>;
  /** The `export_completed` audit row (best effort at the caller: a failure is logged, not shown). */
  recordExport(audit: HikuReportExportAudit): Promise<void>;
  /** The digest's exactly-once claim for today (IST): true only for the one caller that set it. */
  claimDigest(input: { conversationId: string; ownerId: string; todayIst: string }): Promise<boolean>;
  /** Set the chat's digest opt-in; false when the chat is not the owner's (or not active). */
  setDigestOptIn(input: { conversationId: string; ownerId: string; optIn: boolean }): Promise<boolean>;
}

type Row = Record<string, unknown>;

const REPORT_COLUMNS = 'id, conversation_id, owner_id, kind, params, data, sources, generated_at';

function toReport(row: Row): HikuStoredReport {
  const kind = row.kind;
  const data = row.data;
  if (typeof row.id !== 'string' || typeof row.owner_id !== 'string' || typeof row.generated_at !== 'string'
    || typeof kind !== 'string' || !(HIKU_REPORT_KINDS as readonly string[]).includes(kind)
    || !data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HikuStoreError('hiku_store_bad_row');
  }
  const generated = Date.parse(row.generated_at);
  return {
    id: row.id,
    conversationId: typeof row.conversation_id === 'string' ? row.conversation_id : null,
    ownerId: row.owner_id,
    kind: kind as HikuReportKind,
    params: row.params && typeof row.params === 'object' && !Array.isArray(row.params) ? (row.params as Record<string, unknown>) : {},
    data: data as HikuReportData,
    sources: row.sources ?? [],
    generatedAt: Number.isFinite(generated) ? new Date(generated).toISOString() : row.generated_at,
  };
}

export function createSupabaseHikuReportStore(client: SupabaseClient): HikuReportStore {
  return {
    async insertReport(report) {
      const { data, error } = await client
        .from('hiku_reports')
        .insert({
          owner_id: report.ownerId,
          conversation_id: report.conversationId,
          kind: report.kind,
          params: report.params,
          data: report.data,
          sources: report.sources,
        })
        .select(REPORT_COLUMNS)
        .single();
      if (error || !data) throw new HikuStoreError('hiku_store_report_insert');
      return toReport(data as Row);
    },

    async countReportsSince(ownerId, sinceIso) {
      const { count, error } = await client
        .from('hiku_reports')
        .select('id', { count: 'exact', head: true })
        .eq('owner_id', ownerId)
        .gte('generated_at', sinceIso);
      if (error) throw new HikuStoreError('hiku_store_report_count');
      return count ?? 0;
    },

    async getReport(id) {
      const { data, error } = await client.from('hiku_reports').select(REPORT_COLUMNS).eq('id', id).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_report_read');
      return data ? toReport(data as Row) : null;
    },

    async recordExport(audit) {
      const { error } = await client.from('audit_events').insert({
        actor_id: audit.actorId,
        actor_type: 'recruiter',
        action: 'export_completed',
        target_type: 'hiku_report',
        target_id: audit.reportId,
        result: 'success',
        correlation_id: audit.correlationId,
        metadata: { format: audit.format, report_kind: audit.kind, record_types: ['hiku_report'] },
      });
      if (error) throw new HikuStoreError('hiku_store_report_audit');
    },

    async claimDigest({ conversationId, ownerId, todayIst }) {
      if (!DAY_RE.test(todayIst)) throw new HikuStoreError('hiku_store_digest_claim');
      const { data, error } = await client
        .from('hiku_conversations')
        .update({ digest_last_posted_on: todayIst })
        .eq('id', conversationId)
        .eq('owner_id', ownerId)
        .eq('status', 'active')
        .eq('digest_opt_in', true)
        .or(`digest_last_posted_on.is.null,digest_last_posted_on.lt.${todayIst}`)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_digest_claim');
      return Array.isArray(data) && data.length === 1;
    },

    async setDigestOptIn({ conversationId, ownerId, optIn }) {
      const { data, error } = await client
        .from('hiku_conversations')
        .update({ digest_opt_in: optIn })
        .eq('id', conversationId)
        .eq('owner_id', ownerId)
        .eq('status', 'active')
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_digest_opt_in');
      return Array.isArray(data) && data.length === 1;
    },
  };
}

/** The in-memory report store over the engine's memory store (tests and fixtures only). */
export class MemoryHikuReportStore implements HikuReportStore {
  readonly rows = new Map<string, HikuStoredReport>();
  readonly audits: HikuReportExportAudit[] = [];
  /** Per chat: opt-in and the last day a digest was claimed. */
  readonly digest = new Map<string, { optIn: boolean; lastPostedOn: string | null }>();
  readonly failOn = new Set<string>();

  constructor(private readonly mem: MemoryHikuStore) {}

  private maybeFail(op: string): void {
    if (this.failOn.has(op)) throw new HikuStoreError(`hiku_store_${op}`);
  }

  async insertReport(report: HikuNewReport): Promise<HikuStoredReport> {
    this.maybeFail('report_insert');
    // The memory store's own list feeds the grounding check (design 6.3 source 1).
    const mem = this.mem.addReport({ conversationId: report.conversationId, ownerId: report.ownerId, data: report.data as unknown as Record<string, unknown> });
    const stored: HikuStoredReport = JSON.parse(JSON.stringify({
      id: mem.id, conversationId: report.conversationId, ownerId: report.ownerId, kind: report.kind,
      params: report.params, data: report.data, sources: report.sources, generatedAt: mem.generatedAt,
    }));
    this.rows.set(stored.id, stored);
    return JSON.parse(JSON.stringify(stored));
  }

  async countReportsSince(ownerId: string, sinceIso: string): Promise<number> {
    this.maybeFail('report_count');
    const since = Date.parse(sinceIso);
    return [...this.rows.values()].filter((r) => r.ownerId === ownerId && Date.parse(r.generatedAt) >= since).length;
  }

  async getReport(id: string): Promise<HikuStoredReport | null> {
    this.maybeFail('report_read');
    const r = this.rows.get(id);
    return r ? JSON.parse(JSON.stringify(r)) : null;
  }

  async recordExport(audit: HikuReportExportAudit): Promise<void> {
    this.maybeFail('report_audit');
    this.audits.push({ ...audit });
  }

  async claimDigest({ conversationId, ownerId, todayIst }: { conversationId: string; ownerId: string; todayIst: string }): Promise<boolean> {
    this.maybeFail('digest_claim');
    const c = this.mem.conversations.get(conversationId);
    const d = this.digest.get(conversationId);
    if (!c || c.ownerId !== ownerId || c.status !== 'active' || !d?.optIn) return false;
    if (d.lastPostedOn !== null && d.lastPostedOn >= todayIst) return false;
    d.lastPostedOn = todayIst;
    return true;
  }

  async setDigestOptIn({ conversationId, ownerId, optIn }: { conversationId: string; ownerId: string; optIn: boolean }): Promise<boolean> {
    this.maybeFail('digest_opt_in');
    const c = this.mem.conversations.get(conversationId);
    if (!c || c.ownerId !== ownerId || c.status !== 'active') return false;
    const d = this.digest.get(conversationId) ?? { optIn: false, lastPostedOn: null };
    d.optIn = optIn;
    this.digest.set(conversationId, d);
    // The conversation row's own column, as the chat reads show it.
    (c as unknown as { digestOptIn?: boolean }).digestOptIn = optIn;
    return true;
  }
}
