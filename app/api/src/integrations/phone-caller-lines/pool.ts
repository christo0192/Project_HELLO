/**
 * phone-caller-lines/pool.ts — which of our caller lines a dial leaves from,
 * and the stamp that records when a dial really started (M064 WP-A).
 *
 * ── WHY THIS LIVES OUTSIDE `livekit-phone-dial/` ──────────────────────
 * The dialer directory is pinned by `phone-dial-structural.test.ts`: a fixed
 * file list, no timer, no logger, and a short list of phone-bearing names it
 * may never use. The pool needs a cache clock and the stamp needs a bounded
 * race against a timer, so both live here and the dialer reaches them only
 * through two OPTIONAL deps (`callerLines`, `dialStamp`) and a type-only
 * import. Absent deps keep the dial exactly as it was.
 *
 * ── THE TWO PIECES ────────────────────────────────────────────────────
 *   * The POOL reads the ACTIVE caller lines (`list_phone_caller_lines`, rows
 *     `{ id, livekit_trunk_id, number_sha256 }`) and picks one per candidate by
 *     rendezvous hashing over the candidate's number DIGEST, so each candidate
 *     always sees the same line while the set of lines is unchanged, and
 *     removing a line moves only the candidates who had it. No row and no
 *     value here can hold a phone number: the line is an id and a trunk id,
 *     the candidate is a sha256 digest.
 *   * The STAMP calls `stamp_phone_attempt_dial` once per dial, bounded to
 *     `STAMP_TIMEOUT_MS`. It never throws and never changes the dial: every
 *     outcome other than `stamped` is reported once through `onAnswer` as a
 *     fixed code, and the dial carries on.
 *
 * Fail closed on the pool: with no good read (or one older than `staleMs`)
 * `pick` returns null and the dialer refuses `no_caller_line`, so a call never
 * leaves from a number that is not registered as an active line.
 *
 * Both calls are BOUNDED. The pool read carries `AbortSignal.timeout` and is
 * raced against a timer of `POOL_READ_TIMEOUT_MS` (a timed-out read is a failed
 * read), so one hung request cannot hold every dial at Gate 1c; the stamp is
 * bounded the same way by `STAMP_TIMEOUT_MS`.
 *
 * Imports nothing from `lib/phone-screening/*` nor `livekit-phone-dial/*`, and
 * holds no logger: the runtime passes `onAnswer`, which logs.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface PhoneCallerLinePick {
  readonly lineId: string;
  readonly trunkId: string;
}

export interface PhoneCallerLinePool {
  /** null = no active line, or the read failed: the dial refuses `no_caller_line`. */
  pick(numberDigest: string): Promise<PhoneCallerLinePick | null>;
}

export interface PhoneDialStamp {
  /** Resolves within STAMP_TIMEOUT_MS whatever happens; never throws; never changes the dial. */
  stamp(input: { attemptId: string; leaseToken: string; lineId: string | null; now: Date }): Promise<void>;
}

/** The longest a dial waits on its stamp before Gate 5 (design §2.2, AC-A8). */
export const STAMP_TIMEOUT_MS = 1500;

/** How long the pool keeps serving the last good rows after reads start failing (10 min). */
export const POOL_STALE_MS = 600_000;

/**
 * The longest one `list_phone_caller_lines` read may take. Every pick waiting
 * on that read waits at most this long; a read that does not answer in time
 * counts as a failed read.
 */
export const POOL_READ_TIMEOUT_MS = 3000;

/** Default cache life of a good read. */
const POOL_TTL_MS = 30_000;

/** The trunk-id class of `chk_phone_caller_lines_trunk` (0250). */
const TRUNK_ID = /^[A-Za-z0-9_]{1,128}$/;

/** The answer codes the stamp reports (prefixed `phone_dial_stamp_`). */
type StampCode = 'timeout' | 'error' | 'fenced' | 'invalid';

/**
 * Rendezvous (highest random weight) pick. For each line the score is the
 * sha256 hex of `${numberDigest}:${line.id}`; the highest score wins (string
 * compare of two 64-hex values is numeric order), and equal scores go to the
 * smaller id. Lines whose trunk id fails the trunk class are skipped. No usable
 * line → null. Pure and deterministic.
 */
export function rendezvousPick(
  numberDigest: string,
  lines: readonly { id: string; trunkId: string }[],
): PhoneCallerLinePick | null {
  let best: { id: string; trunkId: string; score: string } | null = null;
  for (const line of lines) {
    if (typeof line?.id !== 'string' || typeof line.trunkId !== 'string') continue;
    if (!TRUNK_ID.test(line.trunkId)) continue;
    const score = createHash('sha256').update(`${numberDigest}:${line.id}`, 'utf8').digest('hex');
    if (
      best === null
      || score > best.score
      || (score === best.score && line.id < best.id)
    ) {
      best = { id: line.id, trunkId: line.trunkId, score };
    }
  }
  return best === null ? null : { lineId: best.id, trunkId: best.trunkId };
}

/** A non-negative finite option, or the default. */
function msOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Project the RPC answer into lines, or null when the answer cannot be read
 * (not an array, or a row without a string id and trunk id). A malformed
 * answer is treated exactly like an RPC error: it is not a good read.
 */
function parseLines(data: unknown): { id: string; trunkId: string }[] | null {
  if (!Array.isArray(data)) return null;
  const lines: { id: string; trunkId: string }[] = [];
  for (const row of data as unknown[]) {
    if (row === null || typeof row !== 'object') return null;
    const { id, livekit_trunk_id: trunkId } = row as Record<string, unknown>;
    if (typeof id !== 'string' || id === '' || typeof trunkId !== 'string') return null;
    lines.push({ id, trunkId });
  }
  return lines;
}

/**
 * The caller-line pool. Reads `list_phone_caller_lines` at most once per
 * `ttlMs` (default 30 s). Each read is BOUNDED: it carries
 * `AbortSignal.timeout(readTimeoutMs)` (when the request offers
 * `abortSignal`) and is raced against a timer of `readTimeoutMs` (default
 * `POOL_READ_TIMEOUT_MS`), cleared when the request settles first.
 *
 * A failed, malformed or timed-out read keeps serving the LAST GOOD rows while
 * that good read is at most `staleMs` old (default `POOL_STALE_MS`); a failed
 * read is not repeated until `ttlMs` after that failed attempt. With no good
 * read ever, or one older than `staleMs`, `pick` returns null. A good read of
 * zero rows is a good read: `pick` returns null at once. Ages are measured on
 * `opts.clock`.
 *
 * A request that answers AFTER its time limit may still store its rows, aged
 * from when its own attempt started, but only if no newer good read has been
 * stored since; a late answer never replaces fresher rows.
 */
export function createPhoneCallerLinePool(
  client: SupabaseClient,
  opts: { ttlMs?: number; staleMs?: number; readTimeoutMs?: number; clock?: () => number } = {},
): PhoneCallerLinePool {
  const ttlMs = msOption(opts.ttlMs, POOL_TTL_MS);
  const staleMs = msOption(opts.staleMs, POOL_STALE_MS);
  const readTimeoutMs = msOption(opts.readTimeoutMs, POOL_READ_TIMEOUT_MS);
  const clock = opts.clock ?? Date.now;

  let lastGood: { lines: readonly { id: string; trunkId: string }[]; readAtMs: number } | null = null;
  let lastAttemptMs: number | null = null;
  let inFlight: Promise<void> | null = null;

  /**
   * Store a good answer, unless a NEWER good read is already stored (a late
   * answer from a timed-out attempt must not replace fresher rows).
   */
  const store = (answer: unknown, atMs: number): void => {
    const { data, error } = (answer ?? {}) as { data?: unknown; error?: unknown };
    if (error) return;
    const lines = parseLines(data);
    if (lines === null) return;
    const current = lastGood as { readAtMs: number } | null;
    if (current !== null && current.readAtMs > atMs) return;
    lastGood = { lines, readAtMs: atMs };
  };

  /**
   * One bounded read. Resolves (never rejects) when the request settles or
   * when `readTimeoutMs` passes, whichever is first; the timer is cleared when
   * the request settles first. A thrown, rejected or timed-out read stores
   * nothing, so the last good rows keep being served.
   */
  const read = (atMs: number): Promise<void> => new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(done, readTimeoutMs);
    try {
      const request = client.rpc('list_phone_caller_lines', {}) as unknown as
        PromiseLike<{ data: unknown; error: unknown }> & {
          abortSignal?: (signal: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>;
        };
      const bounded = typeof request?.abortSignal === 'function'
        ? request.abortSignal(AbortSignal.timeout(readTimeoutMs))
        : request;
      Promise.resolve(bounded).then(
        (answer) => {
          try {
            store(answer, atMs);
          } catch {
            /* an unreadable answer is a failed read */
          }
          done();
        },
        () => done(),
      );
    } catch {
      /* a thrown read is a failed read: keep the last good rows */
      done();
    }
  });

  return {
    async pick(numberDigest: string): Promise<PhoneCallerLinePick | null> {
      try {
        const nowMs = clock();
        if (inFlight !== null) {
          await inFlight;
        } else if (lastAttemptMs === null || nowMs - lastAttemptMs >= ttlMs) {
          lastAttemptMs = nowMs;
          inFlight = read(nowMs).finally(() => {
            inFlight = null;
          });
          await inFlight;
        }
        const good = lastGood as { lines: readonly { id: string; trunkId: string }[]; readAtMs: number } | null;
        if (good === null) return null;
        if (nowMs - good.readAtMs > staleMs) return null;
        return rendezvousPick(numberDigest, good.lines);
      } catch {
        // A broken clock or anything unforeseen: fail closed, never throw.
        return null;
      }
    },
  };
}

/**
 * The dial stamp. One `stamp_phone_attempt_dial` call, bounded twice: the
 * request carries `AbortSignal.timeout(timeoutMs)` and is raced against a timer
 * of `timeoutMs` (default `STAMP_TIMEOUT_MS`), cleared when the RPC settles
 * first. On timeout, error or any answer other than `'stamped'` it resolves and
 * calls `onAnswer('phone_dial_stamp_<code>')`, code ∈ {timeout, error, fenced,
 * invalid} (an unknown answer string counts as `invalid`). It never throws.
 */
export function createPhoneDialStamp(
  client: SupabaseClient,
  opts: { timeoutMs?: number; onAnswer?: (code: string) => void } = {},
): PhoneDialStamp {
  const timeoutMs = msOption(opts.timeoutMs, STAMP_TIMEOUT_MS);
  const onAnswer = opts.onAnswer;

  return {
    stamp(input): Promise<void> {
      return new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (code: StampCode | null): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (code !== null && onAnswer !== undefined) {
            try {
              onAnswer(`phone_dial_stamp_${code}`);
            } catch {
              /* a throwing sink must never change the dial */
            }
          }
          resolve();
        };

        timer = setTimeout(() => finish('timeout'), timeoutMs);

        try {
          const request = client.rpc('stamp_phone_attempt_dial', {
            p_attempt_id: input.attemptId,
            p_lease_token: input.leaseToken,
            p_line_id: input.lineId,
            p_now: input.now.toISOString(),
          }) as unknown as PromiseLike<{ data: unknown; error: unknown }> & {
            abortSignal?: (signal: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>;
          };
          const bounded = typeof request?.abortSignal === 'function'
            ? request.abortSignal(AbortSignal.timeout(timeoutMs))
            : request;
          Promise.resolve(bounded).then(
            (answer) => {
              const { data, error } = (answer ?? {}) as { data?: unknown; error?: unknown };
              if (error) finish('error');
              else if (data === 'stamped') finish(null);
              else if (data === 'fenced') finish('fenced');
              else finish('invalid');
            },
            () => finish('error'),
          );
        } catch {
          finish('error');
        }
      });
    },
  };
}
