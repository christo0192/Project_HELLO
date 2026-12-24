/**
 * lib/accent-audio/reader.ts — the stored accent listening results, read for the TA-pending assistant (M060).
 *
 * WHAT A ROW IS. One result per candidate and model version, written by the accent listening agent
 * (lib/accent-audio/runtime.ts) from the candidate's own speech in their recorded, consented phone calls.
 * `score` is the raw output of the frozen voice model `xlsr16-s2-p5-v1`: higher = the speech sounds closer to
 * candidates TAs moved past TA Screen on the job it learned from. It is a first sort, never a verdict, and no
 * pitch value is stored anywhere.
 *
 * WHAT IS READ. Only through candidate_accent_scores_read (0245, service role): a stored result is returned only while
 * the 0245 gates still give the candidate recordings (TA pending, not fenced, no opt-out in any form, at least one
 * consented, ready, unrevoked recording), so an opt-out, a withdrawn recording or a fence after a result hides it at
 * once. A result that rests on OLDER recordings than the current ones IS returned: an ok result is kept while newer
 * recordings fail (the store's keep-ok rule), and it is still the candidate's own consented speech. Claim-only rows
 * are never returned. The DSAR export reads the table directly (the subject is entitled to the row).
 *
 * WHAT IS SHOWN. Never the raw score: `accentThird` places it in the upper / middle / lower third of the
 * reference group (193 scores, none of them in-sample; cut points fixed with the model version).
 */
import { chunkIds, mapChunks } from '../id-batches.js';

export const ACCENT_MODEL_VERSION = 'xlsr16-s2-p5-v1';

/** Tercile cut points of the reference scores for ACCENT_MODEL_VERSION. A new model version needs new cuts. */
export const ACCENT_THIRD_CUTS = { lower: 0.4834, upper: 0.5163 } as const;

export type AccentStatus = 'ok' | 'too_short' | 'unusable' | 'failed';
export type AccentThird = 'upper' | 'middle' | 'lower';

export interface AccentScoreRow {
  candidate_id: string;
  status: AccentStatus;
  /** Present only when status is `ok`. */
  score: number | null;
  /** Seconds of the candidate's own speech the result rests on. */
  speech_seconds: number | null;
}

export function accentThird(score: number): AccentThird {
  if (score >= ACCENT_THIRD_CUTS.upper) return 'upper';
  if (score < ACCENT_THIRD_CUTS.lower) return 'lower';
  return 'middle';
}

/**
 * The one call the reader makes, typed by shape: the house client of lib/supabase.ts (bound to screening_v2), a
 * plain SupabaseClient and the test fakes all fit, so no caller needs a cast.
 */
export interface AccentScoresReadClient {
  rpc(
    fn: 'candidate_accent_scores_read',
    args: { p_candidate_ids: string[]; p_model_version: string },
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

/** Ids per call (the function refuses more than 500; 100 keeps each answer small). */
export const ACCENT_READ_BATCH = 100;

const STATUSES: readonly AccentStatus[] = ['ok', 'too_short', 'unusable', 'failed'];
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/**
 * The stored results for these candidates that the gates still allow (see WHAT IS READ), batched by id. A candidate
 * with no returned row is absent from the map. Throws on a failed read (the caller decides what a missing lens means).
 */
export async function readAccentScores(
  client: AccentScoresReadClient,
  candidateIds: readonly string[],
  modelVersion: string = ACCENT_MODEL_VERSION,
): Promise<Map<string, AccentScoreRow>> {
  const out = new Map<string, AccentScoreRow>();
  const ids = [...new Set(candidateIds)];
  if (ids.length === 0) return out;
  const batches = await mapChunks(chunkIds(ids, ACCENT_READ_BATCH), async (chunk) => {
    const { data, error } = await client.rpc('candidate_accent_scores_read', {
      p_candidate_ids: chunk, p_model_version: modelVersion,
    });
    if (error || (data !== null && data !== undefined && !Array.isArray(data))) throw new Error('accent_scores_read_failed');
    return ((data ?? []) as unknown[]).filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null);
  });
  for (const rows of batches) {
    for (const r of rows ?? []) {
      const id = typeof r.candidate_id === 'string' ? r.candidate_id : null;
      const status = STATUSES.find((s) => s === r.status);
      if (!id || !status) continue;
      const score = status === 'ok' ? num(r.score) : null;
      if (status === 'ok' && score === null) continue;
      out.set(id, { candidate_id: id, status, score, speech_seconds: num(r.speech_seconds) });
    }
  }
  return out;
}
