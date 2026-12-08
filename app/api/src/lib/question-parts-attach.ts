/**
 * Call start: hand the worker the stored parts of each plan question.
 *
 * Fix round 2 (G1): parts come from the in-process cache first
 * (`question-parts-cache.ts`); only hashes the cache does not hold are read,
 * in ONE bounded read capped at PLAN_PARTS_TIMEOUT_MS. When that read is
 * slower than the cap the response goes out without those parts (today's
 * behaviour for them) but the read is NOT abandoned: it finishes in the
 * background and fills the cache, so the next call start has them.
 *
 * A timeout, an error, a missing table, a row that is not `ready`, or parts
 * that no longer pass the gates all mean: no parts for that question. With
 * `QUESTION_PARTS_AUTO` off nothing is read, nothing is logged, and the
 * response is byte-identical.
 *
 * G2: one content-free line per attach, `question_parts_attach`, with the
 * outcome in `error_type` (attached, partial_timeout, timeout, error,
 * nothing_ready), the counts in `schema` as `q<plan>.h<cache hits>.r<rows
 * read>.a<attached>.b<hashes sent to a background refresh>` and the time in
 * `duration_sec`.
 *
 * R1: once the start-up warm has finished, a call start never waits on the
 * database at all (see `serveFromCache`). (The API logger admits
 * only allowlisted keys, so the counts ride the existing `schema` field
 * rather than new keys.)
 */
import { createLogger } from './logger.js';
import { DERIVER_VERSION, questionTextHash, validateQuestionParts, type QuestionPart } from './question-parts.js';
import { questionPartsEnabled, type QuestionPartsStore, type StoredPartsRow } from './question-parts-jobs.js';
import { createQuestionPartsStore } from './question-parts-store.js';
import {
  cachedRow, claimRefresh, knownNoRow, markWarmFinished, noteNoRow, peekRow, releaseRefresh, warmHasFinished,
  withPartsCache,
} from './question-parts-cache.js';

const logger = createLogger('question-parts');

/**
 * The cap on a cache MISS read at call start. The worker awaits consent-start
 * before it speaks the role line (phone.py `run_disclosure_gate`: the
 * consent/start RPC is awaited "FIRST so the verbatim server role_title is in
 * hand before we speak"), so a miss read adds to the pause after the
 * candidate's "yes". 600 ms is the most that pause may grow, and with the
 * cache warm from start-up a miss is the exception.
 */
export const PLAN_PARTS_TIMEOUT_MS = 600;

/** The plan entry's `parts` field, exactly as the worker reads it. */
export interface PlanQuestionParts {
  v: string;
  items: QuestionPart[];
}

export type AttachOutcome = 'attached' | 'partial_timeout' | 'timeout' | 'error' | 'nothing_ready';

export interface AttachReport {
  outcome: AttachOutcome;
  questions: number;
  cacheHits: number;
  rowsRead: number;
  attached: number;
  /** R1: hashes sent to a background refresh by this call start (never awaited). */
  background: number;
  durationMs: number;
}

let reportSink: ((report: AttachReport) => void) | null = null;
/** Tests only: see each attach report. */
export function setAttachReportSinkForTests(sink: ((report: AttachReport) => void) | null): void {
  reportSink = sink;
}

function emit(report: AttachReport): void {
  logger.info('unknown_event', {
    error_category: 'question_parts_attach',
    error_type: report.outcome,
    schema: `q${report.questions}.h${report.cacheHits}.r${report.rowsRead}.a${report.attached}.b${report.background}`,
    duration_sec: Math.round(report.durationMs) / 1000,
  });
  reportSink?.(report);
}

function partsOf(text: string, row: StoredPartsRow | undefined): PlanQuestionParts | null {
  if (!row || row.status !== 'ready') return null;
  // Re-validated: a row written by an older build or edited by hand never
  // reaches a live call unless today's gates accept it.
  const verdict = validateQuestionParts(text, row.parts);
  if (!verdict.ok || verdict.parts.length < 2) return null;
  // K8: an older version's row goes out under its own version (no hints).
  return { v: row.version ?? DERIVER_VERSION, items: verdict.parts };
}

/**
 * The parts to attach, or undefined (attach nothing). Never throws and never
 * waits longer than `timeoutMs`.
 */
export async function planQuestionParts(
  questions: ReadonlyArray<{ key: string; text: string }> | undefined,
  store?: QuestionPartsStore,
  timeoutMs: number = PLAN_PARTS_TIMEOUT_MS,
): Promise<Map<string, PlanQuestionParts> | undefined> {
  if (!questionPartsEnabled() || !questions || questions.length === 0) return undefined;
  if (warmHasFinished()) return serveFromCache(questions, store);
  const started = Date.now();
  const hashes = questions.map((q) => questionTextHash(q.text));
  const rows = new Map<string, StoredPartsRow>();
  const missing: string[] = [];
  for (const hash of hashes) {
    const hit = cachedRow(hash);
    if (hit) rows.set(hash, hit);
    else if (!missing.includes(hash)) missing.push(hash);
  }
  const cacheHits = rows.size;
  let outcome: AttachOutcome | null = null;
  let rowsRead = 0;
  if (missing.length > 0) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      // The read fills the cache whenever it finishes, even after the cap.
      const read = withPartsCache(store ?? createQuestionPartsStore()).readRows(missing);
      read.catch(() => {}); // a late failure is never unhandled
      const result = await Promise.race([
        read,
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
          if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
        }),
      ]);
      if (result === 'timeout') outcome = 'timeout';
      else {
        rowsRead = result.size;
        for (const [hash, row] of result) rows.set(hash, row);
      }
    } catch {
      outcome = 'error';
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  const out = new Map<string, PlanQuestionParts>();
  questions.forEach((q, i) => {
    const parts = partsOf(q.text, rows.get(hashes[i]));
    if (parts) out.set(q.key, parts);
  });
  if (outcome === 'timeout' && out.size > 0) outcome = 'partial_timeout';
  if (outcome === null) outcome = out.size > 0 ? 'attached' : 'nothing_ready';
  emit({
    outcome, questions: questions.length, cacheHits, rowsRead, attached: out.size, background: 0,
    durationMs: Date.now() - started,
  });
  return out.size > 0 ? out : undefined;
}

/**
 * R1 (stale-while-revalidate): once the start-up warm has finished, a call
 * start NEVER waits on the database. It serves only what the cache holds; a
 * hash with no cached row (unless "no row" is remembered from the last 60 s)
 * and an expired `failed` row (served as failed meanwhile) are refreshed in the
 * background, at most one refresh per hash, so the NEXT call start has them.
 */
function serveFromCache(
  questions: ReadonlyArray<{ key: string; text: string }>,
  store: QuestionPartsStore | undefined,
): Map<string, PlanQuestionParts> | undefined {
  const started = Date.now();
  const hashes = questions.map((q) => questionTextHash(q.text));
  const rows = new Map<string, StoredPartsRow>();
  const refresh: string[] = [];
  for (const hash of new Set(hashes)) {
    const cached = peekRow(hash);
    if (cached) {
      rows.set(hash, cached.row);
      if (cached.stale) refresh.push(hash);
    } else if (!knownNoRow(hash)) {
      refresh.push(hash);
    }
  }
  const background = refreshInBackground(refresh, store);
  const out = new Map<string, PlanQuestionParts>();
  questions.forEach((q, i) => {
    const parts = partsOf(q.text, rows.get(hashes[i]));
    if (parts) out.set(q.key, parts);
  });
  emit({
    outcome: out.size > 0 ? 'attached' : 'nothing_ready', questions: questions.length,
    cacheHits: rows.size, rowsRead: 0, attached: out.size, background,
    durationMs: Date.now() - started,
  });
  return out.size > 0 ? out : undefined;
}

/** Start ONE read for the hashes not already being refreshed; never awaited, never throws. */
function refreshInBackground(hashes: readonly string[], store: QuestionPartsStore | undefined): number {
  const claimed = hashes.filter((hash) => claimRefresh(hash));
  if (claimed.length === 0) return 0;
  void (async () => {
    try {
      const rows = await withPartsCache(store ?? createQuestionPartsStore()).readRows(claimed);
      noteNoRow(claimed.filter((hash) => !rows.has(hash)));
    } catch {
      // A failed refresh leaves the cache as it was; the next call start tries again.
    } finally {
      for (const hash of claimed) releaseRefresh(hash);
    }
  })();
  return claimed.length;
}

/** The whole warm is bounded; past this it stops waiting (never on a request path). */
export const WARM_TIMEOUT_MS = 20_000;

/**
 * G1: fill the cache at API start (switch on only), off the request path:
 * the rows of every active role's question texts and the default plan, read
 * through the store's existing readers. Never throws. One line,
 * `question_parts_cache_warm`, with the rows by status in `schema`
 * (`r<ready>.s<single>.f<failed>.m<texts with no row>`) and `duration_sec`.
 */
export async function warmQuestionPartsCache(store?: QuestionPartsStore): Promise<void> {
  if (!questionPartsEnabled()) return;
  const started = Date.now();
  const inner = store ?? createQuestionPartsStore();
  const work = (async () => {
    const texts: string[] = [];
    for (const role of await inner.activeRoles()) {
      texts.push(...((await inner.roleQuestionTexts(role.roleId)) ?? []));
    }
    texts.push(...(await inner.defaultPlanTexts()));
    const hashes = [...new Set(texts.map((t) => questionTextHash(t)))];
    const rows = await withPartsCache(inner).readRows(hashes);
    const counts = { ready: 0, single: 0, failed: 0 };
    for (const row of rows.values()) counts[row.status] += 1;
    return { ...counts, missing: hashes.length - rows.size };
  })();
  work.catch(() => {}); // a failure after the bound is never unhandled
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      work,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), WARM_TIMEOUT_MS);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
      }),
    ]);
    logger.info('unknown_event', {
      error_category: 'question_parts_cache_warm',
      error_type: result === 'timeout' ? 'timeout' : 'warmed',
      ...(result === 'timeout' ? {} : { schema: `r${result.ready}.s${result.single}.f${result.failed}.m${result.missing}` }),
      duration_sec: Math.round(Date.now() - started) / 1000,
    });
  } catch {
    logger.warn('unknown_event', {
      error_category: 'question_parts_cache_warm', error_type: 'error',
      duration_sec: Math.round(Date.now() - started) / 1000,
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    // R1: from now on a call start serves from the cache and never waits.
    markWarmFinished();
  }
}
