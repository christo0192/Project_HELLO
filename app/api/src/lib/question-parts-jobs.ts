/**
 * Working out the parts of every saved question, as durable background work.
 *
 * TRIGGERS (all behind `QUESTION_PARTS_AUTO=on`, default off):
 *   * a role is created or its template saved (`routes/roles.ts`), which also
 *     covers an accepted Ask Hello draft: it reaches a role only through Save;
 *   * a per-candidate question set is written (`candidate-question-jobs.ts`):
 *     its rewritten questions are new texts, its fixed ones are the role's own;
 *   * a one-time backfill when the API runtime starts: every active role, and
 *     the default plan's questions.
 *
 * WHAT A FAILURE COSTS: nothing. No row for a question means the phone bot
 * treats it exactly as it did before this existed. Nothing here is on a
 * save's path: the route only adds a queue insert it does not wait for.
 *
 * IDEMPOTENT BY CONTENT: a text whose `(hash, version)` row exists is never
 * sent again, so a re-delivered job, a second save of the same template and the
 * backfill on every restart cost a database read and no provider call.
 */
import { createLogger } from './logger.js';
import { Queue } from './queue/index.js';
import { PgAdapter } from './queue/pg-adapter.js';
import { supabase } from './supabase.js';
import { env } from './env.js';
import { templateFingerprint } from './candidate-questions.js';
import { asCandidateTemplate } from './candidate-question-store.js';
import {
  DERIVE_BATCH_MAX,
  DERIVER_VERSION,
  deriveQuestionParts,
  questionTextHash,
  type DeriveDeps,
  type DerivedRow,
  type QuestionPart,
} from './question-parts.js';

const logger = createLogger('question-parts');

/** The queue this work lands on. */
export const QUESTION_PARTS_QUEUE = 'question.parts';
/** One retry, for a transient provider fault only (as candidate questions). */
export const QUESTION_PARTS_MAX_JOB_ATTEMPTS = 2;

/** The API switch. Off: no enqueue, no job work, no lookup at call start. */
export function questionPartsEnabled(): boolean {
  return (process.env.QUESTION_PARTS_AUTO ?? '').trim().toLowerCase() === 'on';
}

export type QuestionPartsJobPayload =
  | { kind: 'role'; roleId: string }
  | { kind: 'engagement'; engagementId: string }
  | { kind: 'backfill' };

export interface StoredPartsRow {
  status: 'ready' | 'single' | 'failed';
  parts: QuestionPart[] | null;
  /** When the row was (last) written; a `failed` row older than an hour is retried. */
  createdAt?: string | null;
  /**
   * K8: set only on a READY row of an older deriver version, served while the
   * current version has no row for the hash. Such a hash is still derived.
   */
  version?: string;
}

/** A `failed` row older than this is derived again (review V1). */
export const FAILED_RETRY_AFTER_MS = 60 * 60 * 1000;

export interface QuestionPartsStore {
  /** Rows of the CURRENT deriver version for these hashes; else an older READY row (K8). */
  readRows(hashes: readonly string[]): Promise<Map<string, StoredPartsRow>>;
  /**
   * Insert rows; an existing `(hash, version)` row is kept (first write wins).
   * A row marked `retry` replaces an existing FAILED row only (never a ready or
   * single one) and refreshes its time.
   */
  writeRows(rows: ReadonlyArray<{
    textHash: string;
    status: DerivedRow['status'];
    parts: QuestionPart[] | null;
    errorReason: string | null;
    model: string;
    retry?: boolean;
  }>): Promise<void>;
  /** The role's question texts in order, or null when the role does not resolve. */
  roleQuestionTexts(roleId: string): Promise<string[] | null>;
  /** A READY candidate set's question texts, or null. */
  engagementQuestionTexts(engagementId: string): Promise<string[] | null>;
  /** Every active role with its template fingerprint (the backfill's dedup key). */
  activeRoles(): Promise<Array<{ roleId: string; fingerprint: string }>>;
  /** The default plan's question texts, from the database's own function. */
  defaultPlanTexts(): Promise<string[]>;
}

export interface QuestionPartsHandlerDeps {
  store: QuestionPartsStore;
  /** Model name recorded on the row. Provenance only. */
  model: string;
  derive?: typeof deriveQuestionParts;
  deriveDeps?: DeriveDeps;
  /** Clock (tests). */
  nowMs?: () => number;
  /** Enqueue a follow-up job (the backfill fans out per role). */
  schedule?: (payload: QuestionPartsJobPayload, dedupKey: string) => Promise<void>;
}

export type QuestionPartsOutcome =
  | 'context_missing'
  | 'nothing_new'
  | 'derived'
  | 'backfill_scheduled';

/**
 * Derive every text that has no row yet, in batches of at most 20. A provider
 * fault on any batch is re-thrown (rows of earlier batches stay written, so the
 * retry only pays for the rest). Returns how many texts were sent.
 */
export async function deriveMissing(
  texts: readonly string[],
  deps: QuestionPartsHandlerDeps,
): Promise<number> {
  const byHash = new Map<string, string>();
  for (const text of texts) {
    if (typeof text !== 'string' || !text.trim()) continue;
    const hash = questionTextHash(text);
    if (!byHash.has(hash)) byHash.set(hash, text.trim());
  }
  if (byHash.size === 0) return 0;
  const existing = await deps.store.readRows([...byHash.keys()]);
  const now = (deps.nowMs ?? Date.now)();
  // Review V1: a FAILED row is not permanent. Older than an hour it is derived
  // again (a provider hiccup or a gate that was too strict that day), so a
  // chronically failing question costs at most one extra text per job per
  // hour. Ready and single rows are never sent again.
  // K8: an older version's row is served meanwhile but never counts as derived.
  const current = (hash: string): boolean => existing.has(hash) && !existing.get(hash)!.version;
  const stale = (hash: string): boolean => {
    const row = existing.get(hash);
    if (!row || row.version || row.status !== 'failed') return false;
    const at = row.createdAt ? Date.parse(row.createdAt) : NaN;
    return !Number.isFinite(at) || now - at > FAILED_RETRY_AFTER_MS;
  };
  const missing = [...byHash.entries()].filter(([hash]) => !current(hash) || stale(hash));
  const derive = deps.derive ?? deriveQuestionParts;
  let sent = 0;
  for (let start = 0; start < missing.length; start += DERIVE_BATCH_MAX) {
    const batch = missing.slice(start, start + DERIVE_BATCH_MAX);
    const rows = await derive(batch.map(([, text]) => text), deps.deriveDeps ?? {});
    sent += batch.length;
    await deps.store.writeRows(batch.map(([hash], i) => {
      const row = rows[i] ?? { status: 'failed' as const, reason: 'missing' };
      return {
        textHash: hash,
        status: row.status,
        parts: row.status === 'ready' ? row.parts : null,
        errorReason: row.status === 'failed' ? row.reason : null,
        model: deps.model,
        retry: current(hash),
      };
    }));
    const counts = { ready: 0, single: 0, failed: 0 };
    for (const row of rows) counts[row.status] += 1;
    // Counts only: never a question text, a label or an identifier.
    logger.info('unknown_event', {
      error_category: 'question_parts_derived',
      error_type: `ready_${counts.ready}_single_${counts.single}_failed_${counts.failed}`,
    });
  }
  return sent;
}

/** Run one job. Only a provider fault throws (the queue's retry can help it). */
export async function runQuestionPartsJob(
  payload: QuestionPartsJobPayload,
  deps: QuestionPartsHandlerDeps,
): Promise<QuestionPartsOutcome> {
  if (payload.kind === 'backfill') {
    const roles = await deps.store.activeRoles();
    for (const role of roles) {
      if (deps.schedule) {
        try {
          await deps.schedule({ kind: 'role', roleId: role.roleId }, roleDedupKey(role.roleId, role.fingerprint));
        } catch {
          // One role that could not be queued is picked up by its next save.
        }
      }
    }
    await deriveMissing(await deps.store.defaultPlanTexts(), deps);
    return 'backfill_scheduled';
  }
  const texts = payload.kind === 'role'
    ? await deps.store.roleQuestionTexts(payload.roleId)
    : await deps.store.engagementQuestionTexts(payload.engagementId);
  if (texts === null) return 'context_missing';
  const sent = await deriveMissing(texts, deps);
  return sent > 0 ? 'derived' : 'nothing_new';
}

// ── dedup keys ─────────────────────────────────────────────────────────

/**
 * Keyed on the TEMPLATE, not only the role: a save while an earlier job for
 * the same role is running must still get its own job (dedup blocks only a
 * non-terminal job with the same key).
 */
export function roleDedupKey(roleId: string, fingerprint: string): string {
  return `question-parts:role:${roleId}:${fingerprint}`;
}
export function engagementDedupKey(engagementId: string): string {
  return `question-parts:eng:${engagementId}`;
}
export const BACKFILL_DEDUP_KEY = `question-parts:backfill:${DERIVER_VERSION}`;

// ── the queue (lazy; a seam for tests) ─────────────────────────────────

interface Enqueuer {
  enqueue(name: string, payload: unknown, options: { dedupKey?: string; maxAttempts?: number }): Promise<unknown>;
}
let queueOverride: Enqueuer | null = null;
let defaultQueue: Enqueuer | null = null;

/** Tests only: route enqueues through a fake. `null` restores the real queue. */
export function setQuestionPartsQueueForTests(queue: Enqueuer | null): void {
  queueOverride = queue;
}

function queue(): Enqueuer {
  if (queueOverride) return queueOverride;
  defaultQueue ??= new Queue(new PgAdapter(supabase as never), { defaultMaxAttempts: QUESTION_PARTS_MAX_JOB_ATTEMPTS });
  return defaultQueue;
}

/** Enqueue one job. Throws on a queue failure; callers decide whether that matters. */
export async function scheduleQuestionParts(payload: QuestionPartsJobPayload, dedupKey: string): Promise<void> {
  await queue().enqueue(QUESTION_PARTS_QUEUE, payload, {
    dedupKey,
    maxAttempts: QUESTION_PARTS_MAX_JOB_ATTEMPTS,
  });
}

/**
 * The route's call after a role save. NEVER throws and is never awaited by the
 * route: a queue that is down must not fail, delay or change a save.
 */
export async function scheduleRoleQuestionParts(roleId: unknown, template: unknown): Promise<void> {
  try {
    if (!questionPartsEnabled() || typeof roleId !== 'string' || !roleId) return;
    const questions = asCandidateTemplate(template);
    if (questions.length === 0) return;
    await scheduleQuestionParts({ kind: 'role', roleId }, roleDedupKey(roleId, templateFingerprint(questions)));
  } catch {
    logger.warn('unknown_event', { error_category: 'question_parts_enqueue_failed', error_type: 'role' });
  }
}

/** After a candidate set is written. Never throws. */
export async function scheduleEngagementQuestionParts(engagementId: string): Promise<void> {
  try {
    if (!questionPartsEnabled()) return;
    await scheduleQuestionParts({ kind: 'engagement', engagementId }, engagementDedupKey(engagementId));
  } catch {
    logger.warn('unknown_event', { error_category: 'question_parts_enqueue_failed', error_type: 'engagement' });
  }
}

/** Once per API start, from the hosting runtime. Never throws. */
export async function scheduleQuestionPartsBackfill(): Promise<void> {
  try {
    if (!questionPartsEnabled()) return;
    await scheduleQuestionParts({ kind: 'backfill' }, BACKFILL_DEDUP_KEY);
  } catch {
    logger.warn('unknown_event', { error_category: 'question_parts_enqueue_failed', error_type: 'backfill' });
  }
}

/** The model a derivation row records. */
export function questionPartsModel(): string {
  return env.deepseekScoringModel;
}

/** A job payload read back from the queue, or null when it is not one. */
export function asQuestionPartsPayload(value: unknown): QuestionPartsJobPayload | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Record<string, unknown>;
  if (p.kind === 'backfill') return { kind: 'backfill' };
  if (p.kind === 'role' && typeof p.roleId === 'string' && p.roleId) return { kind: 'role', roleId: p.roleId };
  if (p.kind === 'engagement' && typeof p.engagementId === 'string' && p.engagementId) {
    return { kind: 'engagement', engagementId: p.engagementId };
  }
  return null;
}
