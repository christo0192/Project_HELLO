/**
 * ashby/ta-feedback-worker.ts: copies what the TA wrote about each candidate our bot scored (0205),
 * for bot calibration.
 *
 * WHAT A PASS DOES. The `ashby-ta-feedback` loop (runtime-workers.ts), behind
 * ASHBY_TA_FEEDBACK_ENABLED (off by default: the KILL SWITCH), runs {@link runTaFeedbackPass}:
 *
 *  1. Skips the pass while a bulk upload's import, profile or ingestion queue
 *     ({@link TA_BUSY_QUEUES}) has work waiting or running, the scanner is short of CPU, or the progress
 *     worker's last pass in the past 5 minutes was rate limited: this worker can wait, imports and the
 *     progress worker cannot (CHALLENGE M5, review S3). The pause is capped: after
 *     {@link MAX_BUSY_SKIPS} skipped passes in a row on one machine, a pass of one link runs.
 *  2. `claim_ashby_ta_feedback_due` (0205) seeds sync rows for newly covered links while fewer than
 *     ASHBY_TA_FEEDBACK_MAX_LINKS exist (0 = no cap: the canary is a TOTAL, M4), then claims a small
 *     batch of due rows under a lease token.
 *  3. Per link, at most one Ashby call per `minCallIntervalMs` (2 s by default: one call a second for
 *     the fleet even with two API machines, whose passes pace apart; review S4), its own pacing; under
 *     QUEUE_DRAIN_MODE=on every call also waits in the limiter's BULK lane, behind interactive work like
 *     the bulk import jobs (M5, review S2): `applicationFeedback.list`, every page (100 a page, 10 pages
 *     at most), then `candidate.listNotes` of the link's Ashby candidate, once per Ashby candidate per pass.
 *     A repeated or missing cursor or the page cap is `list_unreadable`: that list is not complete, and
 *     nothing it would have marked gone is marked.
 *  4. `record_ashby_ta_feedback` writes the link in one transaction while the lease holds, and copies
 *     the progress values the claim saw on every outcome (M3).
 *  5. `record_ashby_ta_feedback_run`: one run row when the pass claimed, seeded or failed something.
 *
 * FAILURES never stop the pass. A refused permission is `missing_endpoint_permission` (retried daily);
 * an application Ashby no longer has is `application_not_found`; a merged-away candidate's notes are
 * `candidate_not_found` and the stored notes are kept (S13). A 429 records `rate_limited` on its row,
 * hands the rest of the batch back for 5 minutes and ends the pass. A row the pass deadline cut short
 * is handed back unread.
 *
 * READ-ONLY toward Ashby by construction ({@link TA_FEEDBACK_READ_OPERATIONS},
 * {@link assertTaFeedbackReadOnly}): no submit, tag or stage call is reachable from here.
 *
 * PRIVACY. Feedback answers and notes are staff free text about candidates: parsed by name
 * (ta-feedback-parse.ts), written only through the 0205 functions, never logged. The pass result and
 * the run row are counts and codes only.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { classifyAccessError } from './access-check.js';
import type { AshbyTaFeedbackConfig } from './config.js';
import { isAshbyError } from './errors.js';
import { SCANNER_PRESSURE_REASONS, SCANNER_QUEUE } from './progress-worker.js';
import { runInAshbyLane } from './request-lane.js';
import { HELLO_CHRISTY_SCORECARD_BINDING } from './scorecard.js';
import {
  parseFeedbackEntry,
  parseNote,
  type TaFeedbackContext,
  type TaFeedbackRow,
  type TaNoteRow,
} from './ta-feedback-parse.js';
import {
  ASHBY_OPERATIONS,
  type AshbyOperation,
  type AshbyResult,
  type ApplicationFeedbackListParams,
  type CandidateListNotesParams,
} from './types.js';

// ── Read-only allowlist ─────────────────────────────────────────────────────

/** The ONLY Ashby operations the worker may perform. Both are `mutation: false`. */
export const TA_FEEDBACK_READ_OPERATIONS = ['applicationFeedback.list', 'candidate.listNotes'] as const;
export type TaFeedbackOperation = (typeof TA_FEEDBACK_READ_OPERATIONS)[number];

/** Fail closed unless the operation is an allowlisted READ in the registry. */
export function assertTaFeedbackReadOnly(operation: string): asserts operation is TaFeedbackOperation {
  if (!(TA_FEEDBACK_READ_OPERATIONS as readonly string[]).includes(operation)) {
    throw new Error('ashby_ta_feedback_operation_not_allowed');
  }
  const spec = ASHBY_OPERATIONS[operation as AshbyOperation];
  if (!spec || spec.mutation) throw new Error('ashby_ta_feedback_operation_not_allowed');
}

// ── Bounds ──────────────────────────────────────────────────────────────────

export const PAGE_LIMIT = 100;
export const MAX_PAGES = 10;
/** One call's own budget, retries and any Retry-After wait included; never more than half the pass. */
export const CALL_BUDGET_MS = 20_000;
/** A row is not started with less than this left of the pass. */
export const MIN_ROW_BUDGET_MS = 3_000;
/** After a rate limit, the rest of the batch waits this long. */
export const RATE_LIMIT_HOLD_MS = 5 * 60_000;
/** Passes one machine skips in a row for busy imports before a pass of one link runs anyway. */
export const MAX_BUSY_SKIPS = 10;
/** The progress worker's rate limit counts as "busy" for this long after its pass. */
export const PROGRESS_RATE_LIMIT_WINDOW_MS = 5 * 60_000;
/**
 * The queues of a bulk upload (runtime-workers.ts ASHBY_BULK_QUEUES, named here to avoid an import
 * cycle; a test pins the two lists equal): a pass waits while any has a job waiting or running.
 */
export const TA_BUSY_QUEUES = ['ashby.import', 'ashby.ingestion', 'ashby.profile'] as const;
/** Counted on a run row next to its failures, never a failure: rows handed back unread. */
export const RUN_DEFERRED_KEY = 'deferred';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Status or stage moved within this window: read every 6 hours. */
export const RECENT_MOVE_MS = 3 * DAY_MS;
/** Archived or hired within this window: read every 72 hours (notes often follow an archive). */
export const RECENT_FINISH_MS = 30 * DAY_MS;
export const CADENCE = {
  recentMove: 6 * HOUR_MS,
  active: 24 * HOUR_MS,
  recentFinish: 72 * HOUR_MS,
  old: 30 * DAY_MS,
} as const;
const ERROR_BACKOFF_BASE_MS = HOUR_MS;
const ERROR_BACKOFF_MAX_MS = DAY_MS;

const CODE_RE = /^[a-z0-9_.:-]{1,64}$/;

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function msOf(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function count(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

function text(raw: unknown): string | null {
  return typeof raw === 'string' ? raw : null;
}

// ── Cadence and backoff ─────────────────────────────────────────────────────

export interface CadenceInput {
  status: string | null;
  stageEnteredAt: string | null;
  ashbyUpdatedAt: string | null;
  archivedAt: string | null;
}

/**
 * When a link is read next after a good read: moved in the last 3 days, 6 h; Active, Lead or not yet
 * known, 24 h; Archived or Hired within 30 days, 72 h (notes often follow an archive); older, 30 days.
 */
export function nextCheckDelayMs(input: CadenceInput, nowMs: number): number {
  const moves = [msOf(input.stageEnteredAt), msOf(input.ashbyUpdatedAt), msOf(input.archivedAt)]
    .filter((v): v is number => v !== null);
  const lastMove = moves.length > 0 ? Math.max(...moves) : null;
  if (lastMove !== null && nowMs - lastMove <= RECENT_MOVE_MS) return CADENCE.recentMove;
  if (input.status === 'Archived' || input.status === 'Hired') {
    const finished = msOf(input.archivedAt) ?? lastMove;
    return finished !== null && nowMs - finished <= RECENT_FINISH_MS ? CADENCE.recentFinish : CADENCE.old;
  }
  return CADENCE.active;
}

/** Backoff after a failed read: a refusal waits a day; anything else 1 h doubling to a day. */
export function errorBackoffMs(code: string, attempts: number): number {
  if (code === 'missing_endpoint_permission' || code === 'forbidden' || code === 'unauthorized') return ERROR_BACKOFF_MAX_MS;
  if (code === 'rate_limited') return RATE_LIMIT_HOLD_MS;
  const n = Math.max(1, Math.min(Math.trunc(attempts) || 1, 20));
  return Math.min(ERROR_BACKOFF_BASE_MS * 2 ** (n - 1), ERROR_BACKOFF_MAX_MS);
}

// ── The store seam ──────────────────────────────────────────────────────────

export interface ClaimedTaLink {
  linkId: string;
  /** Exactly as the claim answered. */
  leaseToken: string;
  attempts: number;
  applicationId: string;
  externalCandidateId: string | null;
  candidateId: string | null;
  /** The progress values the claim saw: copied back on every outcome (M3). */
  seen: { status: string | null; stageId: string | null; ashbyUpdatedAt: string | null };
  stageEnteredAt: string | null;
  archivedAt: string | null;
}

export interface TaFeedbackClaim {
  seeded: number;
  syncRows: number;
  claimed: ClaimedTaLink[];
}

type Seen = { status: string | null; stage_id: string | null; ashby_updated_at: string | null };

export type TaFeedbackRecord =
  | {
      outcome: 'ok';
      next_check_at: string;
      seen: Seen;
      /** Null: not read completely this time (the stored rows stand). */
      feedback: TaFeedbackRow[] | null;
      notes: TaNoteRow[] | null;
      /** A partial failure (one of the two lists), or null. */
      error_code: string | null;
      private_notes: 'store' | 'skip';
    }
  | { outcome: 'error'; error_code: string; next_check_at: string; seen: Seen }
  | { outcome: 'deferred'; next_check_at: string; seen: Seen };

export type TaRecordAnswer =
  | { status: 'ok'; changed: number }
  | { status: 'lease_lost' }
  | { status: 'not_found' }
  | { status: 'not_covered' }
  | { status: 'refused'; code: string };

/** `ingestion_busy`: any of {@link TA_BUSY_QUEUES} has a job waiting or running. */
export type TaBusyReason = 'ingestion_busy' | 'scanner_busy' | 'progress_rate_limited';

export interface TaFeedbackRunInput {
  startedAt: string;
  finishedAt: string;
  claimed: number;
  seeded: number;
  checked: number;
  changed: number;
  errors: Record<string, number>;
}

/** Counts only: no link, application, candidate or person id, no text. */
export interface TaFeedbackHealth {
  coveredLinks: number;
  syncRows: number;
  notCoveredRows: number;
  read: number;
  neverRead: number;
  dueNow: number;
  leased: number;
  feedbackIncomplete: number;
  notesIncomplete: number;
  errorsByCode: Array<{ code: string; count: number }>;
  feedbackByKind: Array<{ authorKind: string; formKind: string; count: number }>;
  feedbackGone: number;
  notesByKind: { ta: number; system: number; bot: number };
  notesPrivate: number;
  notesPrivateWithText: number;
  notesGone: number;
  /** Christy-form cards beyond the link's succeeded scorecard writes: possible human use of the bot form. */
  christyFormCardsBeyondBotWrites: number;
  runs24h: number;
  lastRun: {
    startedAt: string | null;
    finishedAt: string | null;
    claimed: number;
    seeded: number;
    checked: number;
    changed: number;
    errors: Array<{ code: string; count: number }>;
  } | null;
}

export interface TaFeedbackStore {
  /** Why the pass should wait for a bulk upload's jobs, the scanner or the progress worker, or null. */
  busy(nowIso: string): Promise<TaBusyReason | null>;
  /** Every mapping's feedback form id (the Christy forms besides the binding constant). */
  mappingFormIds(): Promise<string[]>;
  claimDue(input: { limit: number; leaseSeconds: number; maxLinks: number; nowIso: string }): Promise<TaFeedbackClaim>;
  record(linkId: string, leaseToken: string, nowIso: string, record: TaFeedbackRecord): Promise<TaRecordAnswer>;
  recordRun(run: TaFeedbackRunInput): Promise<void>;
  /** Nulls the stored text of every private note (the D1 switch set to skip). */
  clearPrivateText(): Promise<number>;
  health(nowIso: string): Promise<TaFeedbackHealth>;
}

/** The reads a pass makes. Satisfied by AshbyClient; injected for tests. */
export interface TaFeedbackReader {
  applicationFeedbackListPage<T = unknown[]>(params: ApplicationFeedbackListParams): Promise<AshbyResult<T>>;
  candidateListNotes<T = unknown[]>(params: CandidateListNotesParams): Promise<AshbyResult<T>>;
}

// ── Failures ────────────────────────────────────────────────────────────────

class PassDeadlineError extends Error {
  constructor() { super('ashby_ta_feedback_pass_deadline'); }
}

class ListReadError extends Error {
  constructor(public readonly code: string) { super(code); }
}

type ReadFailure =
  | { kind: 'error'; code: string }
  | { kind: 'rate_limited' }
  | { kind: 'deadline' };

const GONE_ENDPOINT_CODES = new Set(['application_not_found', 'candidate_not_found', 'not_found']);
const TIME_CLASS_CODES = new Set(['timeout', 'server_error', 'network']);

function isTimeClass(err: unknown): boolean {
  const verdict = classifyAccessError(err);
  return verdict.state === 'error' && verdict.error !== null && TIME_CLASS_CODES.has(verdict.error);
}

function classifyFailure(err: unknown, op: TaFeedbackOperation): ReadFailure {
  if (err instanceof PassDeadlineError) return { kind: 'deadline' };
  if (err instanceof ListReadError) return { kind: 'error', code: err.code };
  const verdict = classifyAccessError(err);
  if (verdict.state === 'missing_permission') return { kind: 'error', code: 'missing_endpoint_permission' };
  const gone = verdict.error === 'not_found'
    || (isAshbyError(err) && err.category === 'logical_failure' && err.endpointCodes.some((c) => GONE_ENDPOINT_CODES.has(c.toLowerCase())));
  if (gone) return { kind: 'error', code: op === 'candidate.listNotes' ? 'candidate_not_found' : 'application_not_found' };
  if (verdict.error === 'rate_limited') return { kind: 'rate_limited' };
  const code = typeof verdict.error === 'string' && CODE_RE.test(verdict.error) ? verdict.error : 'read_error';
  return { kind: 'error', code };
}

// ── One pass ────────────────────────────────────────────────────────────────

export interface TaFeedbackPassDeps {
  reader: TaFeedbackReader;
  store: TaFeedbackStore;
  config: AshbyTaFeedbackConfig;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Passes this machine skipped in a row while busy, just before this one (the loop keeps it). */
  busySkips?: number;
  /** Per-process state the loop keeps: whether the private-text clear already ran (skip mode). */
  state?: { privateTextCleared: boolean };
}

export interface TaFeedbackPassResult {
  skipped: 'disabled' | TaBusyReason | null;
  trickle: boolean;
  seeded: number;
  claimed: number;
  checked: number;
  changed: number;
  deferred: number;
  errors: Record<string, number>;
  calls: number;
  rateLimited: boolean;
  deadlineHit: boolean;
  drain: boolean;
}

function emptyResult(skipped: TaFeedbackPassResult['skipped']): TaFeedbackPassResult {
  return {
    skipped, trickle: false, seeded: 0, claimed: 0, checked: 0, changed: 0, deferred: 0, errors: {}, calls: 0,
    rateLimited: false, deadlineHit: false, drain: false,
  };
}

export function callBudgetMs(config: Pick<AshbyTaFeedbackConfig, 'passDeadlineMs'>): number {
  return Math.min(CALL_BUDGET_MS, Math.floor(config.passDeadlineMs / 2));
}

/** The lease a claim takes: longer than a whole pass, so a link is never read twice at once. */
export function leaseSecondsFor(config: Pick<AshbyTaFeedbackConfig, 'passDeadlineMs'>): number {
  return Math.min(3_600, Math.max(30, Math.ceil(config.passDeadlineMs / 1_000) + 60));
}

type NotesRead = { ok: true; notes: TaNoteRow[]; complete: boolean } | { ok: false; failure: ReadFailure };

/**
 * Run one pass. Throws only when HIKU's own tables cannot be read or written (the scheduler counts a
 * tick error); every Ashby failure is recorded on its row and counted by code.
 */
export async function runTaFeedbackPass(deps: TaFeedbackPassDeps): Promise<TaFeedbackPassResult> {
  const { reader, store, config } = deps;
  if (!config.enabled) return emptyResult('disabled');
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let batchSize = config.batchSize;
  let trickle = false;
  const busy = await store.busy(new Date(now()).toISOString());
  if (busy !== null) {
    if (Math.max(0, Math.trunc(deps.busySkips ?? 0) || 0) < MAX_BUSY_SKIPS) return emptyResult(busy);
    batchSize = 1;
    trickle = true;
  }

  // D1 switched to skip: the stored private text goes once per process, before any read.
  if (config.privateNotes === 'skip' && deps.state && !deps.state.privateTextCleared) {
    await store.clearPrivateText();
    deps.state.privateTextCleared = true;
  }

  const startedAt = now();
  const deadlineAt = startedAt + config.passDeadlineMs;
  const budget = callBudgetMs(config);
  const ctx: TaFeedbackContext = {
    christyFormIds: new Set(
      [HELLO_CHRISTY_SCORECARD_BINDING.formDefinitionId, ...(await store.mappingFormIds())]
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
    r1FormId: config.r1FormId,
    dexUserId: config.dexUserId,
  };
  const claim = await store.claimDue({
    limit: batchSize, leaseSeconds: leaseSecondsFor(config), maxLinks: config.maxLinks, nowIso: new Date(startedAt).toISOString(),
  });
  const result = emptyResult(null);
  result.trickle = trickle;
  result.seeded = claim.seeded;
  result.claimed = claim.claimed.length;
  const tally = (code: string): void => { result.errors[code] = (result.errors[code] ?? 0) + 1; };

  // Own pacing: at most one call per minCallIntervalMs across the pass; each call has its own budget.
  let lastCallAt = Number.NEGATIVE_INFINITY;
  type Timing = { deadlineAt: number; failFastPastDeadline: true };
  async function call<T>(op: TaFeedbackOperation, run: (timing: Timing) => Promise<T>): Promise<T> {
    assertTaFeedbackReadOnly(op);
    const wait = lastCallAt + config.minCallIntervalMs - now();
    if (wait > 0) await sleep(Math.min(wait, Math.max(0, deadlineAt - now())));
    const startAt = now();
    if (startAt >= deadlineAt) throw new PassDeadlineError();
    const callDeadline = Math.min(deadlineAt, startAt + budget);
    const passBound = callDeadline === deadlineAt;
    lastCallAt = startAt;
    result.calls += 1;
    try {
      // The bulk lane (M5, review S2): under QUEUE_DRAIN_MODE=on the shared limiter serves interactive
      // waiters (booking lookups, webhooks, the progress worker) first; outside drain mode a no-op.
      return await runInAshbyLane('bulk', () => run({ deadlineAt: callDeadline, failFastPastDeadline: true }));
    } catch (err) {
      if (passBound && now() >= deadlineAt && isTimeClass(err)) throw new PassDeadlineError();
      throw err;
    }
  }

  async function readAll(op: TaFeedbackOperation, page: (cursor: string | undefined, timing: Timing) => Promise<AshbyResult<unknown>>): Promise<unknown[]> {
    const items: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let n = 0; n < MAX_PAGES; n += 1) {
      const res = await call(op, (timing) => page(cursor, timing));
      if (!Array.isArray(res.results)) throw new ListReadError('list_unreadable');
      items.push(...res.results);
      if (!res.moreDataAvailable) return items;
      const next = res.nextCursor;
      if (typeof next !== 'string' || next.length === 0 || cursors.has(next)) throw new ListReadError('list_unreadable');
      cursors.add(next);
      cursor = next;
    }
    throw new ListReadError('list_unreadable');
  }

  // Notes are per Ashby candidate: read once per pass, stored per HIKU candidate by each link's record.
  const notesCache = new Map<string, NotesRead>();
  async function readNotes(externalCandidateId: string): Promise<NotesRead> {
    const cached = notesCache.get(externalCandidateId);
    if (cached) return cached;
    let out: NotesRead;
    try {
      const raw = await readAll('candidate.listNotes', (cursor, timing) =>
        reader.candidateListNotes({ candidateId: externalCandidateId, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}), ...timing }));
      const notes = raw.map((r) => parseNote(r, ctx));
      const kept = dedupe(notes.filter((n): n is TaNoteRow => n !== null), (n) => n.ashby_note_id);
      out = { ok: true, notes: kept, complete: kept.length === notes.length };
    } catch (err) {
      out = { ok: false, failure: classifyFailure(err, 'candidate.listNotes') };
    }
    // A deadline or rate limit is the pass's, not the candidate's: never cached.
    if (out.ok || out.failure.kind === 'error') notesCache.set(externalCandidateId, out);
    return out;
  }

  async function readOne(row: ClaimedTaLink): Promise<TaFeedbackRecord | 'deferred' | 'rate_limited'> {
    const seen: Seen = { status: row.seen.status, stage_id: row.seen.stageId, ashby_updated_at: row.seen.ashbyUpdatedAt };
    const leftAtStart = deadlineAt - now();
    const failed = (code: string): TaFeedbackRecord => ({
      outcome: 'error', error_code: code, next_check_at: new Date(now() + errorBackoffMs(code, row.attempts)).toISOString(), seen,
    });

    let feedback: TaFeedbackRow[] | null = null;
    let feedbackFailure: string | null = null;
    try {
      const raw = await readAll('applicationFeedback.list', (cursor, timing) =>
        reader.applicationFeedbackListPage({ applicationId: row.applicationId, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}), ...timing }));
      const parsed = raw.map((r) => parseFeedbackEntry(r, ctx));
      const kept = dedupe(parsed.filter((f): f is TaFeedbackRow => f !== null), (f) => f.ashby_feedback_id);
      // An entry with no usable id: the list is not complete, so nothing is marked gone.
      if (kept.length === parsed.length) feedback = kept;
      else feedbackFailure = 'list_unreadable';
    } catch (err) {
      const f = classifyFailure(err, 'applicationFeedback.list');
      if (f.kind === 'deadline') return leftAtStart > budget ? failed('timeout') : 'deferred';
      if (f.kind === 'rate_limited') return 'rate_limited';
      feedbackFailure = f.code;
    }

    let notes: TaNoteRow[] | null = null;
    let notesFailure: string | null = null;
    if (config.notes && row.externalCandidateId !== null && feedbackFailure !== 'application_not_found') {
      const n = await readNotes(row.externalCandidateId);
      if (n.ok) {
        if (n.complete) notes = n.notes;
        else notesFailure = 'list_unreadable';
      } else if (n.failure.kind === 'deadline') {
        // Feedback was read: keep it, notes next time.
        notesFailure = 'deadline';
      } else if (n.failure.kind === 'rate_limited') {
        return 'rate_limited';
      } else {
        notesFailure = n.failure.code;
      }
    }

    const code = feedbackFailure ?? (notesFailure === 'deadline' ? null : notesFailure);
    if (feedback === null && notes === null && feedbackFailure !== null) return failed(feedbackFailure);
    const nextMs = code !== null
      ? errorBackoffMs(code, row.attempts)
      : notesFailure === 'deadline'
        ? 0
        : nextCheckDelayMs({ status: row.seen.status, stageEnteredAt: row.stageEnteredAt, ashbyUpdatedAt: row.seen.ashbyUpdatedAt, archivedAt: row.archivedAt }, now());
    return {
      outcome: 'ok',
      next_check_at: new Date(now() + nextMs).toISOString(),
      seen,
      feedback,
      notes,
      error_code: code,
      private_notes: config.privateNotes,
    };
  }

  function seenOf(row: ClaimedTaLink): Seen {
    return { status: row.seen.status, stage_id: row.seen.stageId, ashby_updated_at: row.seen.ashbyUpdatedAt };
  }

  async function handBack(rows: ClaimedTaLink[], holdMs: number): Promise<void> {
    const at = new Date(now() + holdMs).toISOString();
    for (const row of rows) {
      try {
        const answer = await store.record(row.linkId, row.leaseToken, new Date(now()).toISOString(), { outcome: 'deferred', next_check_at: at, seen: seenOf(row) });
        if (answer.status === 'ok') result.deferred += 1;
      } catch {
        // The lease runs out on its own; the row is due again then.
      }
    }
  }

  async function write(row: ClaimedTaLink, record: TaFeedbackRecord): Promise<void> {
    const errorRecord = (code: string): TaFeedbackRecord => ({
      outcome: 'error', error_code: code, next_check_at: new Date(now() + errorBackoffMs(code, row.attempts)).toISOString(), seen: seenOf(row),
    });
    let answer: TaRecordAnswer;
    try {
      answer = await store.record(row.linkId, row.leaseToken, new Date(now()).toISOString(), record);
    } catch {
      tally('record_error');
      await store.record(row.linkId, row.leaseToken, new Date(now()).toISOString(), errorRecord('record_error')).catch(() => undefined);
      return;
    }
    if (answer.status === 'lease_lost') { tally('lease_lost'); return; }
    if (answer.status === 'not_found') { tally('sync_not_found'); return; }
    if (answer.status === 'not_covered') { tally('not_covered'); return; }
    if (answer.status === 'refused') {
      tally('record_refused');
      await store.record(row.linkId, row.leaseToken, new Date(now()).toISOString(), errorRecord('record_refused')).catch(() => undefined);
      return;
    }
    result.checked += 1;
    result.changed += answer.changed > 0 ? 1 : 0;
    const code = record.outcome === 'deferred' ? null : record.error_code;
    if (code) tally(code);
  }

  const rows = claim.claimed;
  for (let i = 0; i < rows.length; i += 1) {
    if (now() + MIN_ROW_BUDGET_MS >= deadlineAt) {
      result.deadlineHit = true;
      await handBack(rows.slice(i), 0);
      break;
    }
    let outcome: Awaited<ReturnType<typeof readOne>>;
    try {
      outcome = await readOne(rows[i]);
    } catch {
      outcome = {
        outcome: 'error', error_code: 'internal_error',
        next_check_at: new Date(now() + errorBackoffMs('internal_error', rows[i].attempts)).toISOString(), seen: seenOf(rows[i]),
      };
    }
    if (outcome === 'deferred') {
      result.deadlineHit = true;
      await handBack(rows.slice(i), 0);
      break;
    }
    if (outcome === 'rate_limited') {
      result.rateLimited = true;
      await write(rows[i], { outcome: 'error', error_code: 'rate_limited', next_check_at: new Date(now() + RATE_LIMIT_HOLD_MS).toISOString(), seen: seenOf(rows[i]) });
      await handBack(rows.slice(i + 1), RATE_LIMIT_HOLD_MS);
      break;
    }
    await write(rows[i], outcome);
  }

  const runCounts: Record<string, number> = { ...result.errors };
  if (result.deferred > 0) runCounts[RUN_DEFERRED_KEY] = result.deferred;
  // Idle passes write nothing (S6).
  if (result.claimed > 0 || result.seeded > 0 || Object.keys(runCounts).length > 0) {
    await store.recordRun({
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(Math.max(now(), startedAt)).toISOString(),
      claimed: result.claimed,
      seeded: result.seeded,
      checked: result.checked,
      changed: Math.min(result.changed, result.checked),
      errors: runCounts,
    });
  }
  result.drain = !trickle && result.claimed >= batchSize && !result.rateLimited && !result.deadlineHit;
  return result;
}

function dedupe<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

// ── HIKU's side ────────────────────────────────────────────────────────────

/** Failures by code, sanitized: only safe codes, counts, largest first. */
export function codeCounts(raw: unknown): Array<{ code: string; count: number }> {
  const rec = asRecord(raw);
  if (!rec) return [];
  return Object.entries(rec)
    .filter(([code]) => CODE_RE.test(code))
    .map(([code, n]) => ({ code, count: count(n) }))
    .filter((e) => e.count > 0)
    .sort((a, b) => b.count - a.count || (a.code < b.code ? -1 : 1))
    .slice(0, 50);
}

function isoOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function claimedRow(raw: unknown): ClaimedTaLink | null {
  const rec = asRecord(raw);
  const linkId = text(rec?.link_id);
  const leaseToken = text(rec?.lease_token);
  const applicationId = text(rec?.application_id);
  if (!rec || !linkId || !leaseToken || !applicationId) return null;
  return {
    linkId,
    leaseToken,
    attempts: count(rec.attempts),
    applicationId,
    externalCandidateId: text(rec.external_candidate_id),
    candidateId: text(rec.candidate_id),
    seen: { status: text(rec.status), stageId: text(rec.stage_id), ashbyUpdatedAt: text(rec.ashby_updated_at) },
    stageEnteredAt: text(rec.stage_entered_at),
    archivedAt: text(rec.archived_at),
  };
}

const RECORD_STATUSES = new Set(['ok', 'lease_lost', 'not_found', 'not_covered']);

export function parseHealth(data: unknown): TaFeedbackHealth {
  const res = asRecord(data) ?? {};
  const notesByKind = asRecord(res.notes_by_kind) ?? {};
  const last = asRecord(res.last_run);
  return {
    coveredLinks: count(res.covered_links),
    syncRows: count(res.sync_rows),
    notCoveredRows: count(res.not_covered_rows),
    read: count(res.read),
    neverRead: count(res.never_read),
    dueNow: count(res.due_now),
    leased: count(res.leased),
    feedbackIncomplete: count(res.feedback_incomplete),
    notesIncomplete: count(res.notes_incomplete),
    errorsByCode: codeCounts(res.errors_by_code),
    feedbackByKind: (Array.isArray(res.feedback_by_kind) ? res.feedback_by_kind : [])
      .map((k) => asRecord(k))
      .filter((k): k is Record<string, unknown> => k !== null)
      .filter((k) => ['ta', 'bot_christy', 'bot_r1'].includes(String(k.author_kind)) && ['christy', 'r1', 'other'].includes(String(k.form_kind)))
      .map((k) => ({ authorKind: String(k.author_kind), formKind: String(k.form_kind), count: count(k.count) })),
    feedbackGone: count(res.feedback_gone),
    notesByKind: { ta: count(notesByKind.ta), system: count(notesByKind.system), bot: count(notesByKind.bot) },
    notesPrivate: count(res.notes_private),
    notesPrivateWithText: count(res.notes_private_with_text),
    notesGone: count(res.notes_gone),
    christyFormCardsBeyondBotWrites: count(res.christy_form_cards_beyond_bot_writes),
    runs24h: count(res.runs_24h),
    lastRun: last
      ? {
          startedAt: isoOrNull(last.started_at),
          finishedAt: isoOrNull(last.finished_at),
          claimed: count(last.claimed),
          seeded: count(last.seeded),
          checked: count(last.checked),
          changed: count(last.changed),
          errors: codeCounts(last.errors_by_code),
        }
      : null,
  };
}

/**
 * The service-role store. Every write goes through a 0205 function. Reads: the bulk upload queues and
 * the progress worker's last run (busy), the mappings' feedback form ids.
 */
export function createTaFeedbackStore(client: SupabaseClient): TaFeedbackStore {
  return {
    async busy(nowIso) {
      const { count: waiting, error } = await client
        .from('job_queue')
        .select('*', { count: 'exact', head: true })
        .in('name', [...TA_BUSY_QUEUES])
        .in('status', ['pending', 'active']);
      if (error) throw new Error('ashby_ta_feedback_busy_read_error');
      if (typeof waiting === 'number' && waiting > 0) return 'ingestion_busy';
      const { count: pressure, error: pressureError } = await client
        .from('job_queue')
        .select('*', { count: 'exact', head: true })
        .eq('name', SCANNER_QUEUE)
        .eq('status', 'delayed')
        .in('defer_reason', [...SCANNER_PRESSURE_REASONS]);
      if (pressureError) throw new Error('ashby_ta_feedback_busy_read_error');
      if (typeof pressure === 'number' && pressure > 0) return 'scanner_busy';
      const since = new Date(Date.parse(nowIso) - PROGRESS_RATE_LIMIT_WINDOW_MS).toISOString();
      const { data, error: runError } = await client
        .from('ashby_progress_runs')
        .select('errors_by_code')
        .gte('finished_at', since)
        .order('finished_at', { ascending: false })
        .limit(1);
      if (runError) throw new Error('ashby_ta_feedback_busy_read_error');
      const errors = asRecord((data as Array<Record<string, unknown>> | null)?.[0]?.errors_by_code);
      return errors && count(errors.rate_limited) > 0 ? 'progress_rate_limited' : null;
    },

    async mappingFormIds() {
      const { data, error } = await client
        .from('ashby_job_mappings')
        .select('feedback_form_id')
        .not('feedback_form_id', 'is', null)
        .limit(1000);
      if (error) throw new Error('ashby_ta_feedback_forms_read_error');
      return [...new Set((data as Array<Record<string, unknown>> | null ?? [])
        .map((r) => r.feedback_form_id)
        .filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(id)))];
    },

    async claimDue({ limit, leaseSeconds, maxLinks, nowIso }) {
      const { data, error } = await client.rpc('claim_ashby_ta_feedback_due', {
        p_limit: limit, p_lease_seconds: leaseSeconds, p_max_links: maxLinks, p_now: nowIso,
      });
      if (error) throw new Error('ashby_ta_feedback_claim_error');
      const res = asRecord(data) ?? {};
      const claimed = Array.isArray(res.claimed) ? res.claimed.map(claimedRow).filter((r): r is ClaimedTaLink => r !== null) : [];
      return { seeded: count(res.seeded), syncRows: count(res.sync_rows), claimed };
    },

    async record(linkId, leaseToken, nowIso, record) {
      const { data, error } = await client.rpc('record_ashby_ta_feedback', {
        p_link_id: linkId, p_lease_token: leaseToken, p_now: nowIso, p_result: record,
      });
      if (error) throw new Error('ashby_ta_feedback_record_error');
      const res = asRecord(data) ?? {};
      const status = typeof res.status === 'string' ? res.status : 'unknown';
      if (status === 'ok') return { status: 'ok', changed: count(res.changed) };
      if (RECORD_STATUSES.has(status)) return { status } as TaRecordAnswer;
      return { status: 'refused', code: CODE_RE.test(status) ? status : 'unknown' };
    },

    async recordRun(run) {
      const { data, error } = await client.rpc('record_ashby_ta_feedback_run', {
        p_started_at: run.startedAt,
        p_finished_at: run.finishedAt,
        p_claimed: run.claimed,
        p_seeded: run.seeded,
        p_checked: run.checked,
        p_changed: run.changed,
        p_errors: run.errors,
      });
      if (error) throw new Error('ashby_ta_feedback_run_error');
      if (asRecord(data)?.status !== 'ok') throw new Error('ashby_ta_feedback_run_refused');
    },

    async clearPrivateText() {
      const { data, error } = await client.rpc('ashby_ta_notes_clear_private_text', {});
      if (error) throw new Error('ashby_ta_feedback_clear_error');
      return count(data);
    },

    async health(nowIso) {
      const { data, error } = await client.rpc('ashby_ta_feedback_health', { p_now: nowIso });
      if (error) throw new Error('ashby_ta_feedback_health_error');
      return parseHealth(data);
    },
  };
}
