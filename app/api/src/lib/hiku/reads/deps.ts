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
import { HikuAshbyReader } from './ashby-reader.js';
import { HikuDbReader } from './db-reader.js';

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
      })
      : null,
    ashby: () => {
      if (ashby !== undefined) return ashby;
      const config = loadAshbyConfig(env);
      const runtime = loadAshbyRuntimeConfig(env);
      ashby = isAshbyReadOnlyProbeActive(config, runtime)
        ? new HikuAshbyReader({
          client: createAshbyClient({ apiKey: runtime.apiKey, logger: createMetadataLogger('hiku-ashby-read'), ...HIKU_ASHBY_CLIENT_BOUNDS }),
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
