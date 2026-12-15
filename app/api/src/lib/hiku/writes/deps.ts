/**
 * Ask Hiku writes (R71): what the /api/hiku/writes routes need, built once per runtime. Production builds the
 * writer from HIKU's own Ashby configuration (the same gate as the reads) with a short timeout and two attempts
 * (a mutation is never retried on an ambiguous failure by the client itself), and reads HIKU's own facts for a
 * stage move with the service role. Tests pass fakes.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createAshbyClient } from '../../../integrations/ashby/client.js';
import { isAshbyReadOnlyProbeActive, loadAshbyConfig, loadAshbyRuntimeConfig } from '../../../integrations/ashby/config.js';
import { createMetadataLogger } from '../../../integrations/ashby/logging.js';
import { HIKU_ASHBY_CLIENT_BOUNDS } from '../reads/deps.js';
import { HikuAshbyWriter, type HikuMoveFacts } from './ashby-writer.js';

/**
 * The writer's client bounds (review M2): ONE attempt. AshbyClient.request retries a 5xx even for a mutation,
 * so a 502 after Ashby committed would write the note (and its notification) twice; an unclear write is read
 * back instead, never sent again.
 */
export const HIKU_ASHBY_WRITE_CLIENT_BOUNDS = Object.freeze({ ...HIKU_ASHBY_CLIENT_BOUNDS, maxAttempts: 1 });

export interface HikuWritesDeps {
  ashby: () => HikuAshbyWriter | null;
}

/** HIKU's own facts for a stage move: the job's mapping, whether HIKU imported the application, its engagement. */
export function hikuMoveFacts(supabase: SupabaseClient) {
  return async (q: { applicationId: string; jobId: string }): Promise<HikuMoveFacts | null> => {
    const { data: maps, error: mapErr } = await supabase
      .from('ashby_job_mappings')
      .select('status, mapping_kind, ai_screening_stage_id, screening_mode')
      .eq('external_job_id', q.jobId)
      .is('archived_at', null)
      .limit(5);
    if (mapErr) return null;
    const rows = (maps ?? []) as Array<{ status: string; mapping_kind: string | null; ai_screening_stage_id: string | null; screening_mode: string | null }>;
    const phone = rows.find((m) => m.mapping_kind !== 'r1_interview') ?? rows[0] ?? null;
    const { data: link, error: linkErr } = await supabase
      .from('ashby_application_links')
      .select('id')
      .eq('external_application_id', q.applicationId)
      .limit(1)
      .maybeSingle();
    if (linkErr) return null;
    let engagementState: string | null = null;
    const linkId = (link as { id?: string } | null)?.id;
    if (linkId) {
      const { data: eng, error: engErr } = await supabase
        .from('phone_engagements')
        .select('state, created_at')
        .eq('application_link_id', linkId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (engErr) return null;
      engagementState = (eng as { state?: string } | null)?.state ?? null;
    }
    return {
      mapping: phone ? { status: phone.status, kind: phone.mapping_kind ?? 'phone', christyStageId: phone.ai_screening_stage_id, mode: phone.screening_mode } : null,
      imported: typeof linkId === 'string',
      engagementState,
    };
  };
}

export function createHikuWritesDeps(supabase: SupabaseClient | undefined, env: NodeJS.ProcessEnv = process.env): HikuWritesDeps {
  let writer: HikuAshbyWriter | null | undefined;
  return {
    ashby: () => {
      if (writer !== undefined) return writer;
      const config = loadAshbyConfig(env);
      const runtime = loadAshbyRuntimeConfig(env);
      writer = supabase && isAshbyReadOnlyProbeActive(config, runtime)
        ? new HikuAshbyWriter({
          client: createAshbyClient({ apiKey: runtime.apiKey, logger: createMetadataLogger('hiku-ashby-write'), ...HIKU_ASHBY_WRITE_CLIENT_BOUNDS }),
          moveFacts: hikuMoveFacts(supabase),
        })
        : null;
      return writer;
    },
  };
}
