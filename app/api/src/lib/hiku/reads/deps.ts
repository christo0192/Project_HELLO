/**
 * Ask Hiku reads: what the /api/hiku/reads routes need, built once per runtime. Production builds them
 * from the service-role Supabase client and HIKU's own Ashby configuration; tests pass fakes.
 *
 *   db              the database reader (null without a Supabase client)
 *   ashby()         the Ashby reader, built on first use; null while the Ashby integration or its key is
 *                   not configured (the same gate as the Live Jobs read-only probe)
 *   countCallsSince the user's tool calls of one tool since an instant (the daily budgets; the call being
 *                   made is already recorded, so it is counted)
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createAshbyClient } from '../../../integrations/ashby/client.js';
import { isAshbyReadOnlyProbeActive, loadAshbyConfig, loadAshbyRuntimeConfig } from '../../../integrations/ashby/config.js';
import { createMetadataLogger } from '../../../integrations/ashby/logging.js';
import { HikuAshbyReader, type HikuAshbyBlocks } from './ashby-reader.js';
import { HikuDbReader } from './db-reader.js';
import { chunkIds } from '../../id-batches.js';
import { getFunnelRefresher } from '../../funnel/refresh.js';

export interface HikuReadsDeps {
  db: HikuDbReader | null;
  ashby: () => HikuAshbyReader | null;
  countCallsSince: (userId: string, tool: string, sinceIso: string) => Promise<number>;
}

/** Ashby client bounds for Hiku: short timeout, two attempts at most, short Retry-After and backoff. */
export const HIKU_ASHBY_CLIENT_BOUNDS = Object.freeze({ timeoutMs: 5_000, maxAttempts: 2, maxRetryAfterMs: 2_000, backoffMaxMs: 1_000 });

export function createHikuReadsDeps(supabase: SupabaseClient | undefined, env: NodeJS.ProcessEnv = process.env): HikuReadsDeps {
  let ashby: HikuAshbyReader | null | undefined;
  return {
    db: supabase
      ? new HikuDbReader(async (sql, signal) => {
        const { data, error } = await supabase.rpc('hiku_read_query', { p_sql: sql }).abortSignal(signal);
        return { data, error: error ? { code: error.code, message: error.message } : null };
      }, { freshenFunnel: () => getFunnelRefresher().ensureFresh() })
      : null,
    ashby: () => {
      if (ashby !== undefined) return ashby;
      const config = loadAshbyConfig(env);
      const runtime = loadAshbyRuntimeConfig(env);
      ashby = isAshbyReadOnlyProbeActive(config, runtime)
        ? new HikuAshbyReader({
          client: createAshbyClient({ apiKey: runtime.apiKey, logger: createMetadataLogger('hiku-ashby-read'), ...HIKU_ASHBY_CLIENT_BOUNDS }),
          ...(supabase ? hikuAshbyLookups(supabase) : {}),
        })
        : null;
      return ashby;
    },
    countCallsSince: async (userId, tool, sinceIso) => {
      if (!supabase) throw new Error('hiku_reads_no_client');
      const { count, error } = await supabase
        .from('hiku_tool_calls')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('tool', tool)
        .gte('started_at', sinceIso);
      if (error) throw new Error('hiku_reads_count_failed');
      return count ?? 0;
    },
  };
}

const LOOKUP_MAX = 200;

/**
 * Security review M2 / S1: the service-role lookups the Ashby reader needs from HIKU's own records. Every
 * failure answers null (or an empty map), which the reader treats fail closed.
 */
export function hikuAshbyLookups(supabase: SupabaseClient) {
  return {
    async blocks(q: { candidateIds: string[]; applicationIds: string[] }): Promise<HikuAshbyBlocks | null> {
      const rows: Array<{ external_candidate_id: string | null; external_application_id: string | null; candidate_id: string | null }> = [];
      for (const [column, ids] of [['external_candidate_id', q.candidateIds], ['external_application_id', q.applicationIds]] as const) {
        for (const chunk of chunkIds(ids.slice(0, LOOKUP_MAX))) {
          const { data, error } = await supabase
            .from('ashby_application_links')
            .select('external_candidate_id, external_application_id, candidate_id')
            .in(column, chunk);
          if (error) return null;
          rows.push(...((data ?? []) as typeof rows));
        }
      }
      const candidateIds = [...new Set(rows.map((r) => r.candidate_id).filter((x): x is string => typeof x === 'string'))];
      const blockedHiku = new Set<string>();
      for (const chunk of chunkIds(candidateIds.slice(0, LOOKUP_MAX))) {
        const { data, error } = await supabase.from('candidates').select('id, decision_use_blocked_at').in('id', chunk);
        if (error) return null;
        for (const c of (data ?? []) as Array<{ id: string; decision_use_blocked_at: string | null }>) if (c.decision_use_blocked_at !== null) blockedHiku.add(c.id);
      }
      const candidates = new Set<string>();
      const applications = new Set<string>();
      for (const r of rows) {
        if (!r.candidate_id || !blockedHiku.has(r.candidate_id)) continue;
        if (r.external_candidate_id) candidates.add(r.external_candidate_id.toLowerCase());
        if (r.external_application_id) applications.add(r.external_application_id.toLowerCase());
      }
      return { candidates, applications };
    },
    async localApplicationJobs(applicationIds: string[]): Promise<Map<string, string>> {
      const out = new Map<string, string>();
      for (const chunk of chunkIds(applicationIds.slice(0, LOOKUP_MAX))) {
        const { data, error } = await supabase
          .from('ashby_application_links')
          .select('external_application_id, external_job_id')
          .in('external_application_id', chunk);
        if (error) return out;
        for (const r of (data ?? []) as Array<{ external_application_id: string | null; external_job_id: string | null }>) {
          if (r.external_application_id && r.external_job_id) out.set(r.external_application_id.toLowerCase(), r.external_job_id.toLowerCase());
        }
      }
      return out;
    },
    async hikuFeedbackFormIds(): Promise<ReadonlySet<string> | null> {
      const { data, error } = await supabase.from('ashby_job_mappings').select('feedback_form_id').not('feedback_form_id', 'is', null);
      if (error) return null;
      return new Set(((data ?? []) as Array<{ feedback_form_id: string }>).map((r) => r.feedback_form_id.toLowerCase()));
    },
  };
}
