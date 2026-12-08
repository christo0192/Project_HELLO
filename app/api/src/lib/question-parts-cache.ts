/**
 * In-process cache of `question_parts` rows (fix round 2, G1), so a call start
 * does not depend on a timed database read.
 *
 * Keyed by `(text_hash, deriver_version)`:
 *   * `ready` and `single` rows never change for a hash and version (first
 *     write wins; V1 rewrites only FAILED rows): cached without expiry;
 *   * `failed` rows may be re-derived after an hour (V1): cached for at most
 *     FAILED_TTL_MS, then read again;
 *   * a missing row is never cached (it may be written any minute).
 *
 * Filled by every read and write that goes through `withPartsCache` (the call
 * start attach, the editor's read, the derivation job in this process) and by
 * the start-up warm. Bounded at MAX_ENTRIES, oldest evicted first: a role has
 * at most 100 questions and production has tens of roles plus 1 to 3 rewritten
 * questions per candidate set, so the working set is a few thousand texts at
 * most; an entry is under 2 KB, so the bound is under 10 MB.
 */
import { DERIVER_VERSION } from './question-parts.js';
import type { QuestionPartsStore, StoredPartsRow } from './question-parts-jobs.js';

export const MAX_ENTRIES = 5000;
export const FAILED_TTL_MS = 10 * 60 * 1000;
/** R1: "this hash has no row yet" is remembered this long (no read per call). */
export const NO_ROW_TTL_MS = 60 * 1000;

interface Entry { row: StoredPartsRow; at: number }

const entries = new Map<string, Entry>();
let clock: () => number = Date.now;
/** R1: hash -> until when "no row" is believed. */
const noRow = new Map<string, number>();
/** R1: hashes with a background refresh in flight (at most one each). */
const inflight = new Set<string>();
/** R1: the start-up warm has finished (success, its own timeout or error). */
let warmFinished = false;

const keyOf = (hash: string): string => `${hash}|${DERIVER_VERSION}`;

/** The cached row for a hash, or undefined (missing, or an expired failed row). */
export function cachedRow(hash: string): StoredPartsRow | undefined {
  const key = keyOf(hash);
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (entry.row.status === 'failed' && clock() - entry.at > FAILED_TTL_MS) {
    entries.delete(key);
    return undefined;
  }
  return entry.row;
}

/**
 * R1: the cached row for a hash WITHOUT dropping it: an expired `failed` row
 * is returned with `stale: true` (served as failed while it is refreshed).
 */
export function peekRow(hash: string): { row: StoredPartsRow; stale: boolean } | undefined {
  const entry = entries.get(keyOf(hash));
  if (!entry) return undefined;
  const age = clock() - entry.at;
  // K8: an older version's row is served, and re-read every minute until the
  // current version's row exists.
  const stale = (entry.row.status === 'failed' && age > FAILED_TTL_MS)
    || (entry.row.version !== undefined && age > NO_ROW_TTL_MS);
  return { row: entry.row, stale };
}

/** R1: remember that these hashes had no row (for NO_ROW_TTL_MS). */
export function noteNoRow(hashes: Iterable<string>): void {
  for (const hash of hashes) {
    noRow.delete(hash);
    noRow.set(hash, clock() + NO_ROW_TTL_MS);
  }
  while (noRow.size > MAX_ENTRIES) {
    const oldest = noRow.keys().next().value;
    if (oldest === undefined) break;
    noRow.delete(oldest);
  }
}

/** R1: true while "no row" is still believed for this hash. */
export function knownNoRow(hash: string): boolean {
  const until = noRow.get(hash);
  if (until === undefined) return false;
  if (clock() > until) {
    noRow.delete(hash);
    return false;
  }
  return true;
}

/** R1: claim the one background refresh of a hash; false when one is in flight. */
export function claimRefresh(hash: string): boolean {
  if (inflight.has(hash)) return false;
  inflight.add(hash);
  return true;
}

export function releaseRefresh(hash: string): void {
  inflight.delete(hash);
}

export function markWarmFinished(): void {
  warmFinished = true;
}

export function warmHasFinished(): boolean {
  return warmFinished;
}

/** Remember rows just read or written. Never throws. */
export function rememberRows(rows: ReadonlyMap<string, StoredPartsRow>): void {
  for (const [hash, row] of rows) {
    if (row.status !== 'ready' && row.status !== 'single' && row.status !== 'failed') continue;
    const key = keyOf(hash);
    entries.delete(key); // re-insert: newest last, so eviction drops the oldest
    entries.set(key, { row, at: clock() });
  }
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function cacheSize(): number {
  return entries.size;
}

/**
 * A store whose reads and writes fill the cache. Reads still go to the inner
 * store (callers decide what to serve from the cache); a write is remembered
 * as written.
 */
export function withPartsCache(inner: QuestionPartsStore): QuestionPartsStore {
  return {
    ...inner,
    async readRows(hashes) {
      const rows = await inner.readRows(hashes);
      rememberRows(rows);
      noRow.forEach((_, hash) => { if (rows.has(hash)) noRow.delete(hash); });
      return rows;
    },
    async writeRows(rows) {
      await inner.writeRows(rows);
      rememberRows(new Map(rows.map((r) => [r.textHash, { status: r.status, parts: r.parts }] as const)));
    },
  };
}

/** Tests only. */
export function resetQuestionPartsCacheForTests(now: (() => number) | null = null): void {
  entries.clear();
  noRow.clear();
  inflight.clear();
  warmFinished = false;
  clock = now ?? Date.now;
}
