/**
 * lib/accent-audio/rpc.ts — the accent listening agent's only way into the database (migration 0245).
 *
 * Three service-role functions, called by name, nothing else:
 *   candidate_accent_audio_inputs(p_model_version, p_limit)   the due TA-pending candidates (all jobs), newest
 *                                                             first, each with at most six consented recordings
 *                                                             (attempt id + object key, oldest first) and their
 *                                                             recordings key; `truncated` when more were due;
 *   candidate_accent_claim(p_candidate_id, p_model_version, p_recordings_key, p_ttl_seconds)
 *                                                             the compare-and-set claim before the scorer is called;
 *   candidate_accent_store(p_candidate_id, p_model_version, p_recordings_key, p_status, p_score,
 *                          p_speech_seconds, p_calls, p_code)  the ONLY write of a result, by the holder of the
 *                                                             claim, while the recordings are still the current ones.
 * Every call the agent makes through these is bounded by `withTimeout` (ACCENT_CALL_TIMEOUT_MS).
 * Errors are never logged verbatim (a driver message can carry a URL); callers log a fixed code.
 */
import type { AccentStatus } from './reader.js';

export interface AccentRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/** The most candidates one input read returns (the SQL caps it at 50). */
export const ACCENT_INPUT_LIMIT = 20;
/** How long a claim holds (longer than one scorer request, 270 s, plus signing and the store). */
export const ACCENT_CLAIM_TTL_SECONDS = 360;

/**
 * The codes the store accepts: the scorer's own. The agent's own faults (a link it could not mint, or one that failed
 * its own origin check) are never stored: they must not use up the candidate's tries.
 */
export const STORE_CODES = [
  'download_failed', 'not_allowed_url', 'too_large', 'too_long', 'decode_failed', 'mono_or_empty', 'timeout', 'internal',
] as const;
export type StoreCode = (typeof STORE_CODES)[number];

export interface AccentRecording {
  attempt_id: string;
  object_key: string;
}

export interface AccentInputRow {
  candidate_id: string;
  recordings_key: string;
  /** 1 to 6, oldest call first. */
  recordings: AccentRecording[];
}

export interface AccentInputs {
  truncated: boolean;
  rows: AccentInputRow[];
}

export type ClaimAnswer = 'claimed' | 'held' | 'not_due' | 'refused' | 'gone';
/** `changed`: the recordings are no longer the current ones (nothing written but the claim cleared). */
export type StoreAnswer = 'stored' | 'refused' | 'changed' | 'gone';

export interface AccentStoreWrite {
  candidate_id: string;
  model_version: string;
  recordings_key: string;
  status: AccentStatus;
  score: number | null;
  speech_seconds: number | null;
  calls: number | null;
  code: StoreCode | null;
}

export class AccentRpcError extends Error {
  constructor(readonly stage: 'inputs' | 'claim' | 'store') {
    super(`accent_${stage}_failed`);
  }
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[0-9a-f]{64}$/;
/** What 0050 allows a phone recording object to be called. */
const OBJECT_KEY = /^phone-[0-9a-f-]{36}-egress\.(ogg|mp3)$/;

function recordingOf(value: unknown): AccentRecording | null {
  if (!isRecord(value)) return null;
  const { attempt_id: attemptId, object_key: objectKey } = value;
  if (typeof attemptId !== 'string' || !UUID.test(attemptId)) return null;
  if (typeof objectKey !== 'string' || !OBJECT_KEY.test(objectKey)) return null;
  return { attempt_id: attemptId, object_key: objectKey };
}

function inputRowOf(value: unknown): AccentInputRow | null {
  if (!isRecord(value)) return null;
  const { candidate_id: candidateId, recordings_key: key, recordings } = value;
  if (typeof candidateId !== 'string' || !UUID.test(candidateId)) return null;
  if (typeof key !== 'string' || !KEY.test(key)) return null;
  if (!Array.isArray(recordings) || recordings.length < 1 || recordings.length > 6) return null;
  const out: AccentRecording[] = [];
  for (const r of recordings) {
    const rec = recordingOf(r);
    if (!rec) return null;
    out.push(rec);
  }
  return { candidate_id: candidateId, recordings_key: key, recordings: out };
}

/** The pass's read. Throws AccentRpcError('inputs') on any error or malformed answer. */
export async function loadAccentInputs(
  client: AccentRpcClient,
  modelVersion: string,
  limit: number = ACCENT_INPUT_LIMIT,
): Promise<AccentInputs> {
  let answer: { data: unknown; error: unknown };
  try {
    answer = await client.rpc('candidate_accent_audio_inputs', { p_model_version: modelVersion, p_limit: limit });
  } catch {
    throw new AccentRpcError('inputs');
  }
  const { data, error } = answer;
  if (error || !isRecord(data) || typeof data.truncated !== 'boolean' || !Array.isArray(data.rows)) {
    throw new AccentRpcError('inputs');
  }
  const rows: AccentInputRow[] = [];
  const seen = new Set<string>();
  for (const raw of data.rows) {
    const row = inputRowOf(raw);
    // One row per candidate, every field well formed: anything else is not an answer the pass can trust.
    if (!row || seen.has(row.candidate_id)) throw new AccentRpcError('inputs');
    seen.add(row.candidate_id);
    rows.push(row);
  }
  if (rows.length > limit) throw new AccentRpcError('inputs');
  return { truncated: data.truncated, rows };
}

const CLAIM_ANSWERS: readonly ClaimAnswer[] = ['claimed', 'held', 'not_due', 'refused', 'gone'];
const STORE_ANSWERS: readonly StoreAnswer[] = ['stored', 'refused', 'changed', 'gone'];

/** The compare-and-set claim. Throws AccentRpcError('claim') on any error or unknown answer. */
export async function claimAccentCandidate(
  client: AccentRpcClient,
  candidateId: string,
  modelVersion: string,
  recordingsKey: string,
  ttlSeconds: number = ACCENT_CLAIM_TTL_SECONDS,
): Promise<ClaimAnswer> {
  let answer: { data: unknown; error: unknown };
  try {
    answer = await client.rpc('candidate_accent_claim', {
      p_candidate_id: candidateId, p_model_version: modelVersion, p_recordings_key: recordingsKey, p_ttl_seconds: ttlSeconds,
    });
  } catch {
    throw new AccentRpcError('claim');
  }
  const found = CLAIM_ANSWERS.find((a) => a === answer.data);
  if (answer.error || !found) throw new AccentRpcError('claim');
  return found;
}

/** The one write of a result. Throws AccentRpcError('store') on any error or unknown answer. */
export async function storeAccentResult(client: AccentRpcClient, write: AccentStoreWrite): Promise<StoreAnswer> {
  let answer: { data: unknown; error: unknown };
  try {
    answer = await client.rpc('candidate_accent_store', {
      p_candidate_id: write.candidate_id,
      p_model_version: write.model_version,
      p_recordings_key: write.recordings_key,
      p_status: write.status,
      p_score: write.status === 'ok' ? write.score : null,
      p_speech_seconds: write.speech_seconds,
      p_calls: write.calls,
      p_code: write.code,
    });
  } catch {
    throw new AccentRpcError('store');
  }
  const found = STORE_ANSWERS.find((a) => a === answer.data);
  if (answer.error || !found) throw new AccentRpcError('store');
  return found;
}

/** The longest one storage or database call of the agent may take before the pass gives up on it. */
export const ACCENT_CALL_TIMEOUT_MS = 20_000;

/** Thrown by withTimeout when the call took too long, or when the pass was stopped meanwhile. */
export class AccentCallTimeout extends Error {
  constructor(readonly why: 'timeout' | 'aborted') {
    super(`accent_call_${why}`);
  }
}

/**
 * The call's answer, or AccentCallTimeout after `ms` (or at once when `signal` aborts): a hung storage or database
 * call can never hold a pass in flight or outlast shutdown. The underlying call is left to finish on its own.
 */
export function withTimeout<T>(call: PromiseLike<T>, ms: number = ACCENT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new AccentCallTimeout('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { done(); reject(new AccentCallTimeout('aborted')); };
    const timer = setTimeout(() => { done(); reject(new AccentCallTimeout('timeout')); }, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(call).then((v) => { done(); resolve(v); }, (e: unknown) => { done(); reject(e); });
  });
}
