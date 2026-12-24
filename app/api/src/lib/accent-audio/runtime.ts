/**
 * lib/accent-audio/runtime.ts — the "accent listening agent": a background pass that sends the consented phone
 * recordings of TA-pending candidates to the private accent scorer and stores one result per candidate (M060,
 * migration 0245). Logger name `accent-listening-agent`.
 *
 * SWITCH. ACCENT_AUDIO_ENABLED (config.ts), read at build and on every tick. Off, or the scorer URL or token
 * missing or malformed: `createAccentAudioRuntime` returns null: no scheduler, no timer, no database call.
 *
 * PACING. One loop on the shared scheduler (it ticks every 15 to 60 s); the runtime throttles itself:
 *   - no pass in the first 2 minutes after it was built; one pass at a time per process;
 *   - a pass starts no new candidate once 150 s have passed since it started (the one in flight finishes);
 *   - when the pass sent at least one request to the scorer AND ended with candidates left (the input read said
 *     `truncated`, the 150 s budget stopped it, or the scorer answered busy) the next pass may start 15 s after it
 *     ended (backlog mode, no stop/start churn of the scorer machine); otherwise (including a pass that sent
 *     nothing: every candidate held, not due or skipped) the next pass starts 10 minutes after this one started;
 *   - skipped while the resume scanner defers jobs for lack of CPU, using the Ashby progress worker's own read,
 *     at most MAX_SCANNER_SKIPS (5) times in a row (as M058);
 *   - its own circuit breaker: 5 scorer failures in a row pause every pass for 15 minutes. A failure is a transport
 *     fault, a non-200 answer, a sign fault or a stream that ended without a valid result line. ANY valid result line
 *     (also `failed` with download_failed, decode_failed, too_large, too_long or mono_or_empty: the scorer answered)
 *     is a success and resets the count. `busy` (429, one job at a time on the scorer) is neither: it ends the pass
 *     and the next tick tries again.
 *
 * ONE PASS.
 *   1. candidate_accent_audio_inputs(model version, 20, keys to skip): the due TA-pending candidates of all jobs,
 *      newest first, leaving out the keys this process skips (below), so they take no place in the window.
 *   2. For each, in order: claim it (compare-and-set on its CURRENT recordings, 10 minutes: ACCENT_CLAIM_TTL_SECONDS
 *      covers signing, one scorer request and the store); mint a signed read link for exactly each returned object
 *      key from the recordings bucket (the whole signing step at most 30 s), TTL RECORDING_DOWNLOAD_TTL_SEC; every
 *      link's origin must be SUPABASE_URL's and its path must start with /storage/v1/object/sign/<bucket>/; POST
 *      them to the scorer (one request at a time); store the result (the store re-checks every gate: `changed` when
 *      the recordings changed meanwhile, `refused` when a fence appeared; both are counted, neither is a failure).
 *   3. STORED (they use up the candidate's tries: 3 per set of recordings): every result line (ok, too_short,
 *      unusable, failed with the scorer's code); and any end of a request the scorer had ACCEPTED (answered 200)
 *      without a valid result line: silence or the 270 s limit (`failed` / `timeout`), a stream that ended, broke
 *      or carried a bad line (`failed` / `internal`).
 *      NOT STORED (the claim just lapses): busy, a stop, our own faults (a link that could not be minted or that
 *      failed our origin check) and the failures before the scorer accepted the job (connection, 401, 400, other
 *      statuses, no first line within 90 s). These count toward the breaker, and a per-process counter keeps the
 *      same recordings key from being tried more than 3 times without a stored result (ACCENT_UNSTORED_TRIES). A
 *      store answered `refused` (the claim lapsed or a fence appeared) or `changed` is an unstored try too; only
 *      `stored` and `gone` clear the key's count. A key's entry is forgotten 60 minutes after its last unstored try
 *      (ACCENT_UNSTORED_TTL_MS), so a skipped key is retried an hour later; skipped keys are sent to the input read
 *      as keys to skip (at most 1000, ACCENT_SKIP_KEYS_MAX: one text array and an in-memory comparison per
 *      TA-pending candidate in the SQL).
 *   4. Every signing and database call is bounded (ACCENT_CALL_TIMEOUT_MS, 20 s, and the stop): a hung call can
 *      neither hold a pass in flight nor outlast shutdown. A hung sign is our own fault (above); a hung database
 *      call stops the pass like a failed one.
 *   5. Counts only in the log: never an id, a URL, a key or a score.
 *
 * THE MACHINE. The API machine has shared CPU: the pass does no audio work, only I/O. It never calls the scorer's
 * /healthz (that would wake the machine for nothing). Machine mints of signed links are not written to the audit
 * table in v1 (counts-only logs).
 *
 * STOP. `stop()` aborts the in-flight scorer request and returns within a few seconds (shutdown grace is 30 s);
 * the claim of that candidate lapses.
 *
 * WHAT IT NEVER DOES. Write anything but candidate_accent_scores (through the 0245 functions), call Ashby, or
 * change a status, stage, verdict, scorecard or any other candidate data.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLoopScheduler, type LoopSchedulerHandle } from '../scheduler.js';
import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import { env } from '../env.js';
import { createProgressStore, MAX_SCANNER_SKIPS } from '../../integrations/ashby/progress-worker.js';
import { logCounts } from '../ta-priority/runtime.js';
import { isAccentAudioEnabled, loadAccentAudioConfig, type AccentAudioConfig } from './config.js';
import { AccentScorerClient, type AccentScorer, type ScoreOutcome, type ScorerFailure } from './client.js';
import { ACCENT_MODEL_VERSION } from './reader.js';
import {
  ACCENT_CALL_TIMEOUT_MS,
  ACCENT_CLAIM_TTL_SECONDS,
  ACCENT_INPUT_LIMIT,
  ACCENT_SIGN_BUDGET_MS,
  ACCENT_SKIP_KEYS_MAX,
  AccentCallTimeout,
  AccentRpcError,
  claimAccentCandidate,
  loadAccentInputs,
  storeAccentResult,
  type AccentInputs,
  type AccentRpcClient,
  type AccentStoreWrite,
  type ClaimAnswer,
  type StoreCode,
  withTimeout,
} from './rpc.js';

/** No pass in the first two minutes after the runtime is built (clear of boot). */
export const ACCENT_FIRST_PASS_DELAY_MS = 120_000;
/** At rest: the least time between the starts of two passes on one machine. */
export const ACCENT_REST_GAP_MS = 600_000;
/** In backlog mode: the least time between the end of a pass and the start of the next. */
export const ACCENT_BACKLOG_GAP_MS = 15_000;
/** A pass starts no new candidate after this long. */
export const ACCENT_PASS_BUDGET_MS = 150_000;
/** Scorer failures in a row that open the breaker, and how long it stays open. */
export const ACCENT_BREAKER_FAILURES = 5;
export const ACCENT_BREAKER_PAUSE_MS = 900_000;
/** The scheduler's base interval while resting, and while a backlog waits (the self-throttle holds the cadence). */
export const ACCENT_INTERVAL_MS = 60_000;
export const ACCENT_BACKLOG_INTERVAL_MS = 15_000;
/** Tries of one recordings key per process that may end with nothing stored before the key is skipped. */
export const ACCENT_UNSTORED_TRIES = 3;
/** The most keys that counter remembers (the oldest is forgotten first). */
export const ACCENT_UNSTORED_KEYS = 1000;
/** A key's entry in that counter is forgotten this long after its last unstored try. */
export const ACCENT_UNSTORED_TTL_MS = 3_600_000;

const logger = createLogger('accent-listening-agent');

type Logger = Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>;

/** Mints one signed read link for an object key, or null when storage refuses. */
export type SignRecording = (objectKey: string) => Promise<string | null>;

export interface AccentAudioRuntimeOptions {
  client?: AccentRpcClient;
  scorer?: AccentScorer;
  config?: AccentAudioConfig;
  /** Read at every tick (default: the environment). */
  enabled?: () => boolean;
  /** The scanner-pressure read (default: the Ashby progress worker's). */
  scannerBusy?: () => Promise<boolean>;
  sign?: SignRecording;
  /** The origin every signed link must have (default: SUPABASE_URL's). */
  storageOrigin?: string;
  /** The recordings bucket (default: RECORDINGS_BUCKET, `recordings_v2`). */
  bucket?: string;
  modelVersion?: string;
  inputLimit?: number;
  /** The bound on every signing and database call (default ACCENT_CALL_TIMEOUT_MS, 20 s). */
  callTimeoutMs?: number;
  /** The bound on the whole signing step of one candidate (default ACCENT_SIGN_BUDGET_MS, 30 s). */
  signBudgetMs?: number;
  now?: () => number;
  logger?: Logger;
  scheduler?: {
    setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
    clearTimer?: (handle: unknown) => void;
    random?: () => number;
    now?: () => number;
  };
}

export type AccentTickSkip = 'disabled' | 'stopping' | 'warming_up' | 'too_soon' | 'in_flight' | 'breaker_open' | 'scanner_busy';

export interface AccentPassCounts {
  inputs: number;
  claimed: number;
  held: number;
  not_due: number;
  refused: number;
  /** The store found the recordings changed (or the candidate opted out or left TA pending) meanwhile. */
  changed: number;
  gone: number;
  /** Skipped before the claim: this key already ended ACCENT_UNSTORED_TRIES times with nothing stored. */
  skipped_repeat: number;
  /** Requests sent to the scorer (busy answers included). */
  sent: number;
  ok: number;
  too_short: number;
  unusable: number;
  failed: number;
  stored: number;
  busy: number;
  scorer_failures: number;
  not_allowed_url: number;
  sign_failed: number;
  left: number;
}

export interface AccentPassOutcome {
  /** Why no pass ran, or null when one ran. */
  skipped: AccentTickSkip | null;
  /** The stage that stopped the pass early, or null. */
  failed: 'inputs' | 'claim' | 'store' | 'unexpected' | null;
  /** The next pass may start soon (something was sent, and a truncated read, a budget stop or a busy scorer). */
  backlog: boolean;
  /** Why the pass stopped starting candidates, or null when it went through its list. */
  stopped: 'budget' | 'busy' | 'breaker' | 'aborted' | null;
  counts: AccentPassCounts;
}

export interface AccentAudioRuntimeHandle {
  scheduler: LoopSchedulerHandle;
  /** One scheduler tick: throttle, guards, then a pass. True when the pass stored something. */
  tick(): Promise<boolean>;
  /** The same as tick, with the outcome (tests). */
  tickOutcome(): Promise<AccentPassOutcome>;
  stop(): Promise<void>;
}

const emptyCounts = (): AccentPassCounts => ({
  inputs: 0, claimed: 0, held: 0, not_due: 0, refused: 0, changed: 0, gone: 0, skipped_repeat: 0, sent: 0, ok: 0, too_short: 0,
  unusable: 0, failed: 0, stored: 0, busy: 0, scorer_failures: 0, not_allowed_url: 0, sign_failed: 0, left: 0,
});

/** True when a signed link is on the storage origin and under the bucket's signed-object path. */
export function isAllowedSignedUrl(url: string, storageOrigin: string, bucket: string): boolean {
  try {
    const u = new URL(url);
    const expected = new URL(storageOrigin);
    if (u.origin !== expected.origin) return false;
    if (u.username || u.password) return false;
    return u.pathname.startsWith(`/storage/v1/object/sign/${bucket}/`);
  } catch {
    return false;
  }
}

/**
 * The stored code of a failure the scorer had accepted (answered 200): silence or the wall limit is `timeout`, any
 * other end without a valid result line `internal`. Null: not stored (before the 200, no first line, or a stop).
 */
export function storedFailureCode(failure: ScorerFailure, accepted: boolean): StoreCode | null {
  if (!accepted || failure === 'aborted' || failure === 'first_line_timeout') return null;
  return failure === 'silence' || failure === 'wall_timeout' ? 'timeout' : 'internal';
}

function defaultSigner(bucket: string, ttlSec: number): SignRecording {
  return async (objectKey) => {
    try {
      const { data, error } = await (supabase as unknown as SupabaseClient).storage.from(bucket).createSignedUrl(objectKey, ttlSec);
      if (error || !data?.signedUrl) return null;
      return data.signedUrl;
    } catch {
      return null;
    }
  };
}

export function createAccentAudioRuntime(options: AccentAudioRuntimeOptions = {}): AccentAudioRuntimeHandle | null {
  const enabled = options.enabled ?? (() => isAccentAudioEnabled());
  if (!enabled()) return null;
  const log = options.logger ?? logger;
  const config = options.config ?? loadAccentAudioConfig();
  if (!config.ok) {
    // A fixed code only, never the value.
    log.warn('unknown_event', { error_category: 'accent_audio_not_started', error_type: config.problem });
    return null;
  }

  const now = options.now ?? Date.now;
  const client = options.client ?? (supabase as unknown as AccentRpcClient);
  const scorer = options.scorer ?? new AccentScorerClient({ url: config.scorerUrl, token: config.token });
  const bucket = options.bucket ?? env.recordingsBucket;
  const storageOrigin = options.storageOrigin ?? env.supabaseUrl;
  const sign = options.sign ?? defaultSigner(bucket, env.recordingDownloadTtlSec);
  const modelVersion = options.modelVersion ?? ACCENT_MODEL_VERSION;
  const inputLimit = options.inputLimit ?? ACCENT_INPUT_LIMIT;
  const callTimeoutMs = options.callTimeoutMs ?? ACCENT_CALL_TIMEOUT_MS;
  const signBudgetMs = options.signBudgetMs ?? ACCENT_SIGN_BUDGET_MS;
  const progressStore = options.scannerBusy ? null : createProgressStore(supabase as unknown as SupabaseClient);
  const scannerBusy = options.scannerBusy ?? (() => (progressStore as NonNullable<typeof progressStore>).scannerBusy());

  const createdAt = now();
  let nextPassAt: number | null = null;
  let backlog = false;
  let inFlight: Promise<AccentPassOutcome> | null = null;
  let controller: AbortController | null = null;
  let stopping = false;
  let scannerSkips = 0;
  let failuresInRow = 0;
  let breakerOpenUntil = 0;
  // Per recordings key: tries in this process that ended with nothing stored, and when the last one did.
  // Insertion order = age of the last try. An entry is forgotten ACCENT_UNSTORED_TTL_MS after its last try.
  const unstored = new Map<string, { count: number; at: number }>();
  const unstoredCount = (key: string): number => {
    const e = unstored.get(key);
    if (!e) return 0;
    if (now() - e.at >= ACCENT_UNSTORED_TTL_MS) { unstored.delete(key); return 0; }
    return e.count;
  };
  const unstoredTry = (key: string): void => {
    const count = unstoredCount(key) + 1;
    unstored.delete(key);
    unstored.set(key, { count, at: now() });
    while (unstored.size > ACCENT_UNSTORED_KEYS) unstored.delete(unstored.keys().next().value as string);
  };
  /** The keys the input read should leave out: ACCENT_UNSTORED_TRIES unstored tries, not yet forgotten. */
  const skipKeys = (): string[] => {
    const out: string[] = [];
    for (const key of [...unstored.keys()]) {
      if (unstoredCount(key) >= ACCENT_UNSTORED_TRIES) out.push(key);
    }
    return out.slice(-ACCENT_SKIP_KEYS_MAX);
  };

  const outcome = (o: Partial<AccentPassOutcome>): AccentPassOutcome => ({
    skipped: null, failed: null, backlog: false, stopped: null, counts: emptyCounts(), ...o,
  });

  const scorerFailed = (): void => {
    failuresInRow += 1;
    if (failuresInRow >= ACCENT_BREAKER_FAILURES) {
      failuresInRow = 0;
      breakerOpenUntil = now() + ACCENT_BREAKER_PAUSE_MS;
      logCounts(log, 'accent_breaker_open', [['failures', ACCENT_BREAKER_FAILURES], ['pause_s', ACCENT_BREAKER_PAUSE_MS / 1000]]);
    }
  };

  const runPass = async (signal: AbortSignal): Promise<AccentPassOutcome> => {
    const started = now();
    const counts = emptyCounts();
    const aborted = (err: unknown) => err instanceof AccentCallTimeout && err.why === 'aborted';
    let inputs: AccentInputs;
    const skip = skipKeys();
    const skipCount = skip.length;
    try {
      inputs = await withTimeout(loadAccentInputs(client, modelVersion, inputLimit, skip), callTimeoutMs, signal);
    } catch (err) {
      if (aborted(err)) return outcome({ stopped: 'aborted', counts });
      log.warn('db_error', { error_category: 'accent_pass_failed', error_type: err instanceof AccentCallTimeout ? 'inputs_timeout' : 'inputs' });
      return outcome({ failed: 'inputs', counts });
    }
    counts.inputs = inputs.rows.length;

    let stopped: AccentPassOutcome['stopped'] = null;
    let failed: AccentPassOutcome['failed'] = null;

    /** True when the pass may go on; false when the store failed (stage `store`) or the pass was stopped. */
    const store = async (write: Omit<AccentStoreWrite, 'model_version'>): Promise<boolean> => {
      try {
        const answer = await withTimeout(storeAccentResult(client, { ...write, model_version: modelVersion }), callTimeoutMs, signal);
        if (answer === 'stored') counts.stored += 1;
        else counts[answer] += 1;
        // Stored (or the candidate is gone): the database decides about this key now, the counter forgets it.
        // Refused (the claim lapsed or a fence appeared) or changed: nothing was stored, an unstored try.
        if (answer === 'stored' || answer === 'gone') unstored.delete(write.recordings_key);
        else unstoredTry(write.recordings_key);
        return true;
      } catch (err) {
        if (aborted(err)) { stopped = 'aborted'; return false; }
        log.warn('db_error', { error_category: 'accent_pass_failed', error_type: err instanceof AccentCallTimeout ? 'store_timeout' : 'store' });
        failed = 'store';
        return false;
      }
    };
    /** A failure that leaves nothing stored: the breaker and the per-key counter. */
    const unstoredFailure = (key: string): void => {
      counts.scorer_failures += 1;
      scorerFailed();
      unstoredTry(key);
    };

    let index = 0;
    for (; index < inputs.rows.length; index += 1) {
      const row = inputs.rows[index]!;
      if (signal.aborted || stopping) { stopped = 'aborted'; break; }
      if (now() - started >= ACCENT_PASS_BUDGET_MS) { stopped = 'budget'; break; }
      if (breakerOpenUntil > now()) { stopped = 'breaker'; break; }
      // The read leaves skipped keys out; this is the backstop for one skipped while the read was in flight.
      if (unstoredCount(row.recordings_key) >= ACCENT_UNSTORED_TRIES) {
        counts.skipped_repeat += 1;
        continue;
      }

      let claim: ClaimAnswer;
      try {
        claim = await withTimeout(
          claimAccentCandidate(client, row.candidate_id, modelVersion, row.recordings_key, ACCENT_CLAIM_TTL_SECONDS),
          callTimeoutMs, signal);
      } catch (err) {
        if (aborted(err)) { stopped = 'aborted'; break; }
        const stage = err instanceof AccentRpcError ? err.stage : err instanceof AccentCallTimeout ? 'claim_timeout' : 'claim';
        log.warn('db_error', { error_category: 'accent_pass_failed', error_type: stage });
        failed = 'claim';
        break;
      }
      if (claim !== 'claimed') {
        counts[claim] += 1;
        continue;
      }
      counts.claimed += 1;

      // Signed links for exactly the returned object keys, each checked against the storage origin and path.
      // A link we could not mint, or one that fails our own check, is OUR fault: never stored, the claim lapses.
      // The whole step is bounded (signBudgetMs, 30 s in total; each call also by callTimeoutMs).
      const urls: string[] = [];
      let late = false; // set when the step ran out of time: a sign still running then adds nothing
      const signAll = async (): Promise<'sign_failed' | 'not_allowed_url' | null> => {
        for (const rec of row.recordings) {
          if (late || signal.aborted || stopping) return null;
          const url = await withTimeout(sign(rec.object_key), callTimeoutMs, signal).catch((err: unknown) => {
            if (aborted(err)) throw err;
            return null;
          });
          if (url === null) return 'sign_failed';
          if (!isAllowedSignedUrl(url, storageOrigin, bucket)) return 'not_allowed_url';
          if (!late) urls.push(url);
        }
        return null;
      };
      let linkProblem: 'sign_failed' | 'not_allowed_url' | null;
      try {
        linkProblem = await withTimeout(signAll(), signBudgetMs, signal);
      } catch (err) {
        late = true;
        if (aborted(err)) { stopped = 'aborted'; break; }
        linkProblem = 'sign_failed';
      }
      if (signal.aborted || stopping) { stopped = 'aborted'; break; }
      if (linkProblem) {
        counts[linkProblem] += 1;
        unstoredFailure(row.recordings_key);
        if (breakerOpenUntil > now()) { stopped = 'breaker'; index += 1; break; }
        continue;
      }

      let answer: ScoreOutcome;
      counts.sent += 1;
      try {
        answer = await scorer.score(row.recordings_key, urls, signal);
      } catch {
        answer = { kind: 'failure', failure: 'connection', accepted: false };
      }
      if (answer.kind === 'busy') {
        counts.busy += 1;
        stopped = 'busy';
        index += 1;
        break;
      }
      if (answer.kind === 'failure') {
        if (answer.failure === 'aborted' || signal.aborted || stopping) { stopped = 'aborted'; break; }
        const code = storedFailureCode(answer.failure, answer.accepted);
        if (code === null) {
          unstoredFailure(row.recordings_key);
        } else {
          // The scorer took the job and ended without a result: a stored failure (3 tries per recordings).
          counts.failed += 1;
          counts.scorer_failures += 1;
          scorerFailed();
          if (!(await store({
            candidate_id: row.candidate_id, recordings_key: row.recordings_key, status: 'failed', score: null,
            speech_seconds: null, calls: null, code,
          }))) break;
        }
        if (breakerOpenUntil > now()) { stopped = 'breaker'; index += 1; break; }
        continue;
      }
      const r = answer.result;
      counts[r.status] += 1;
      // A valid result line of any status (also `failed`, e.g. download_failed): the scorer answered.
      failuresInRow = 0;
      const ok = await store({
        candidate_id: row.candidate_id, recordings_key: row.recordings_key, status: r.status,
        score: r.status === 'ok' ? r.score : null, speech_seconds: r.speechSeconds, calls: r.calls, code: r.code,
      });
      if (!ok) break;
      if (breakerOpenUntil > now()) { stopped = 'breaker'; index += 1; break; }
    }
    counts.left = Math.max(0, inputs.rows.length - index);

    // Backlog pacing only when this pass sent something: a pass that sent nothing (all held, not due or skipped)
    // rests, or a stuck window would be re-read every 15 s.
    const more = counts.sent > 0 && (inputs.truncated || stopped === 'budget' || stopped === 'busy');
    logCounts(log, 'accent_pass', [
      ['inputs', counts.inputs], ['truncated', inputs.truncated ? 1 : 0], ['claimed', counts.claimed],
      ['held', counts.held], ['not_due', counts.not_due], ['refused', counts.refused], ['changed', counts.changed],
      ['gone', counts.gone], ['skipped_repeat', counts.skipped_repeat], ['skip_keys', skipCount], ['sent', counts.sent],
      ['left', counts.left],
      ['duration_ms', now() - started],
    ]);
    logCounts(log, 'accent_pass_results', [
      ['ok', counts.ok], ['too_short', counts.too_short], ['unusable', counts.unusable], ['failed', counts.failed],
      ['stored', counts.stored], ['busy', counts.busy], ['scorer_failures', counts.scorer_failures],
      ['not_allowed_url', counts.not_allowed_url], ['sign_failed', counts.sign_failed],
    ]);
    return outcome({ failed, stopped, backlog: more && !failed, counts });
  };

  const tickOutcome = async (): Promise<AccentPassOutcome> => {
    if (stopping) return outcome({ skipped: 'stopping' });
    if (!enabled()) return outcome({ skipped: 'disabled' });
    const t = now();
    if (t - createdAt < ACCENT_FIRST_PASS_DELAY_MS) return outcome({ skipped: 'warming_up' });
    if (inFlight) return outcome({ skipped: 'in_flight' });
    if (breakerOpenUntil > t) return outcome({ skipped: 'breaker_open' });
    if (nextPassAt !== null && t < nextPassAt) return outcome({ skipped: 'too_soon' });

    let busy = false;
    try {
      busy = await scannerBusy();
    } catch {
      busy = false; // The guard is best effort: a failed read never blocks the pass.
    }
    if (busy && scannerSkips < MAX_SCANNER_SKIPS) {
      scannerSkips += 1;
      logCounts(log, 'accent_pass_skipped', [['scanner_busy', scannerSkips]]);
      return outcome({ skipped: 'scanner_busy' });
    }
    scannerSkips = 0;
    if (stopping) return outcome({ skipped: 'stopping' });

    const startedAt = now();
    const passController = new AbortController();
    controller = passController;
    const pass = runPass(passController.signal).catch(() => {
      log.warn('db_error', { error_category: 'accent_pass_failed', error_type: 'unexpected' });
      return outcome({ failed: 'unexpected' });
    });
    inFlight = pass;
    try {
      const result = await pass;
      backlog = result.backlog;
      nextPassAt = backlog ? now() + ACCENT_BACKLOG_GAP_MS : startedAt + ACCENT_REST_GAP_MS;
      return result;
    } finally {
      inFlight = null;
      controller = null;
    }
  };

  const tick = async (): Promise<boolean> => (await tickOutcome()).counts.stored > 0;

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'accent_audio',
    loops: [{
      name: 'accent-listening-pass',
      intervalMs: ACCENT_INTERVAL_MS,
      intervalMsFor: () => (backlog ? ACCENT_BACKLOG_INTERVAL_MS : ACCENT_INTERVAL_MS),
      tick,
    }],
  });

  return {
    scheduler,
    tick,
    tickOutcome,
    async stop(): Promise<void> {
      stopping = true;
      // Abort first: the scheduler's stop waits for the tick in flight, which then ends at once.
      controller?.abort();
      await scheduler.stop();
      if (inFlight) await inFlight;
    },
  };
}
