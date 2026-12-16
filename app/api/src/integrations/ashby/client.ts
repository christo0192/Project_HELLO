/**
 * ashby/client.ts — typed, injectable Ashby API client foundation.
 *
 * OUTBOUND BOUNDARY. This client is NOT wired to any production route, queue,
 * or worker. It exists so a later tenant-probe/integration step has a hardened
 * transport with: fixed allowlisted HTTPS origin, HTTP Basic auth (API key as
 * username, empty password), envelope parsing (HTTP 200 + success:false is a
 * typed failure), bounded timeout + bounded retries with exponential backoff +
 * jitter honoring a bounded Retry-After, safe-class-only retries (mutations
 * fail closed under ambiguous failure), cursor pagination with page/item caps
 * and loop detection, and metadata-only logging.
 *
 * SECURITY: the API key, request/response bodies, candidate/contact data, file
 * handles/URLs, sync tokens, and feedback content are NEVER logged, returned in
 * errors, serialized, or placed in the URL/query. No caller-controlled arbitrary
 * request URL exists in production — the base origin is fixed/allowlisted and
 * paths come from a fixed operation registry. Injecting a test transport fully
 * replaces the network and is the only way to target a non-production endpoint.
 */

import { AshbyError, identifierCode, sanitizeCodes } from './errors.js';
import {
  ASHBY_OPERATIONS,
  ASHBY_APPLICATION_STATUSES,
  ASHBY_CANDIDATE_SEARCH_LIMIT,
  type AshbyOperation,
  type AshbyEnvelope,
  type AshbyResult,
  type AshbyCallOptions,
  type ApplicationListParams,
  type ApplicationHistoryParams,
  type ApplicationFeedbackListParams,
  type CandidateListNotesParams,
  type CandidateTagListParams,
  type InterviewStageListParams,
  type JobListParams,
  type FeedbackSubmitRequest,
  type FeedbackRequestCreateRequest,
  type OpaqueRecord,
  type PaginatedList,
} from './types.js';
import { loadAshbyDrainConfig } from './config.js';
import { queueDrainMode } from '../../lib/queue/runner.js';
import { currentAshbyLane, type AshbyRequestLane } from './request-lane.js';

// ── M045 S3: process-wide request limiter (design 1J.4) ────────────────────
//
// Drain mode lets the Ashby runner claim work back to back, and the progress
// worker, the reconcile and the operation pass call Ashby on their own. One
// token bucket per PROCESS paces every request any client sends, before each
// attempt (a retry included). It is active only under QUEUE_DRAIN_MODE=on and
// with ASHBY_MAX_RPS > 0; otherwise no client has one and requests go out
// exactly as before. A 429 and its Retry-After are handled by `request()`
// exactly as before: the limiter only spaces sends, it never replaces that.
//
// TWO LANES in the one bucket (request-lane.ts). Interactive waiters (request
// paths such as the public booking page, webhook signal jobs, reconcile,
// progress) are served before bulk waiters (import, ingestion, profile jobs).
// Bulk cannot starve: a bulk waiter goes after BULK_AFTER_INTERACTIVE_GRANTS
// interactive grants in a row while it waits, or once it has waited
// BULK_MAX_WAIT_MS. So an interactive call waits at most about two token
// intervals behind bulk (one in-progress bulk grant, then its own).

/** Interactive grants in a row after which a waiting bulk request goes next. */
export const BULK_AFTER_INTERACTIVE_GRANTS = 4;
/** A bulk request that has waited this long goes next, whatever is waiting. */
export const BULK_MAX_WAIT_MS = 2_000;

/** Spaces requests to at most `ratePerSec` a second, `burst` at once. */
export interface AshbyRateLimiter {
  /** Resolves when this caller may send. Never rejects. */
  acquire(lane?: AshbyRequestLane): Promise<void>;
}

export interface AshbyRateLimiterOptions {
  ratePerSec: number;
  /** Tokens available at once (default: one second's worth, at least 1). */
  burst?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Waiter { lane: AshbyRequestLane; since: number; resolve: () => void }

/** A token bucket with an interactive and a bulk queue of waiters. */
export function createAshbyRateLimiter(options: AshbyRateLimiterOptions): AshbyRateLimiter {
  const rate = Number.isFinite(options.ratePerSec) && options.ratePerSec > 0 ? options.ratePerSec : 1;
  const burst = typeof options.burst === 'number' && Number.isFinite(options.burst) && options.burst >= 1
    ? Math.floor(options.burst)
    : Math.max(1, Math.floor(rate));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  }));
  let tokens = burst;
  let last = now();
  const interactive: Waiter[] = [];
  const bulk: Waiter[] = [];
  let interactiveStreak = 0;
  let pumping = false;

  const refill = (): void => {
    const t = now();
    tokens = Math.min(burst, tokens + ((t - last) / 1_000) * rate);
    last = t;
  };

  /** Which waiter gets the next token. */
  const next = (): Waiter | undefined => {
    const b = bulk[0];
    const i = interactive[0];
    // No bulk waiter: the streak only counts grants made while bulk waits.
    if (!b) { interactiveStreak = 0; return interactive.shift(); }
    if (!i || interactiveStreak >= BULK_AFTER_INTERACTIVE_GRANTS || now() - b.since >= BULK_MAX_WAIT_MS) {
      interactiveStreak = 0;
      return bulk.shift();
    }
    interactiveStreak += 1;
    return interactive.shift();
  };

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (interactive.length + bulk.length > 0) {
        refill();
        if (tokens >= 1) {
          tokens -= 1;
          next()?.resolve();
          continue;
        }
        await sleep(Math.max(1, Math.ceil(((1 - tokens) / rate) * 1_000)));
      }
    } catch {
      // A limiter fault must never block a request: release everyone.
      for (const w of [...interactive.splice(0), ...bulk.splice(0)]) w.resolve();
    } finally {
      pumping = false;
    }
  }

  return {
    acquire(lane: AshbyRequestLane = 'interactive'): Promise<void> {
      try {
        refill();
        // Fast path: a token is free and nobody is queued ahead.
        if (interactive.length + bulk.length === 0 && tokens >= 1) {
          tokens -= 1;
          if (lane === 'interactive') interactiveStreak = 0;
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          (lane === 'bulk' ? bulk : interactive).push({ lane, since: now(), resolve });
          void pump();
        });
      } catch {
        return Promise.resolve();
      }
    },
  };
}

let processLimiter: AshbyRateLimiter | null | undefined;

/**
 * The process's shared limiter, decided once per process from the env:
 * null (no limiting) unless QUEUE_DRAIN_MODE=on and ASHBY_MAX_RPS > 0.
 */
export function processAshbyRateLimiter(source: NodeJS.ProcessEnv = process.env): AshbyRateLimiter | null {
  if (processLimiter !== undefined) return processLimiter;
  const maxRps = queueDrainMode(source) === 'on' ? loadAshbyDrainConfig(source).maxRps : 0;
  processLimiter = maxRps > 0 ? createAshbyRateLimiter({ ratePerSec: maxRps }) : null;
  return processLimiter;
}

/** Test seam: forget the process limiter so the next client re-reads the env. */
export function resetProcessAshbyRateLimiterForTests(): void {
  processLimiter = undefined;
}

/** The single allowlisted production origin for the Ashby API. */
export const ASHBY_API_BASE_URL = 'https://api.ashbyhq.com';

// ── Bounds ──────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_CAP = 6;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 10_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_REQUEST_BODY_BYTES = 256 * 1024;          // 256 KiB
export const MAX_ID_LEN = 256;
/**
 * Max accepted length of an opaque provider FILE HANDLE.
 *
 * A `fileHandle` is not an identifier: it is a provider-minted opaque token
 * whose length Ashby does not contract. Validating it with the generic id
 * bound (256) was a category error, and it is the exact reason the live
 * canary's 270-character resume handle was rejected pre-transport as
 * `invalid_request/id_too_long` — ingestion never reached the network.
 *
 * 512 is ONE cross-layer contract, shared by:
 *   - this constant,
 *   - `extractResumeHandle` (integrations/ashby/runtime-workers.ts),
 *   - `chk_ashby_application_links_resume_handle` (migration 0029).
 * Raising it here alone would let an over-long handle reach `createLink` and
 * turn a clean pre-transport refusal into a mid-import constraint violation,
 * so if a tenant ever produces a longer handle, all three move together.
 */
export const MAX_FILE_HANDLE_LEN = 512;
const DEFAULT_PAGE_CAP = 100;                        // Ashby forces full-sync ~100 pages
const DEFAULT_ITEM_CAP = 10_000;

// ── Injection seams ─────────────────────────────────────────────────────────

export interface AshbyTransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export interface AshbyTransportResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type AshbyTransport = (req: AshbyTransportRequest) => Promise<AshbyTransportResponse>;

/** Metadata-only log record. Contains NO bodies, ids, tokens, or credentials. */
export interface AshbyLogRecord {
  operation: string;
  attempt: number;
  outcome: 'success' | 'retry' | 'failure';
  category?: string;
  httpStatus?: number;
  durationMs: number;
  /**
   * The provider's first error code on a failure answer (a 200 `success: false`
   * or a permanent 4xx), passed through {@link loggableEndpointCode}: a short
   * identifier such as `incremental_sync_too_large`, or `unrecognized_code`.
   * Never a message, token, cursor or id. Absent when Ashby named no code.
   */
  errorType?: string;
}

/**
 * The error code a failure log line carries. Takes the FIRST already-sanitized
 * endpoint code and logs it only when it is a plain identifier; anything else
 * becomes `unrecognized_code`, so a provider that ever put a token-like value in
 * its error list could not get it into a log line. Undefined when there is none.
 */
export function loggableEndpointCode(codes: readonly string[]): string | undefined {
  const first = codes[0];
  if (typeof first !== 'string' || first.length === 0) return undefined;
  // The same rule as every stored or audited code (errors.ts `identifierCode`).
  return identifierCode(first);
}

export interface AshbyClientLogger {
  event(record: AshbyLogRecord): void;
}

/** Default logger: silent. Production wiring supplies a metadata-only sink. */
const NOOP_LOGGER: AshbyClientLogger = { event: () => {} };

export interface AshbyClientConfig {
  /** API key used as the HTTP Basic username (empty password). Never logged. */
  apiKey: string;
  /**
   * Base origin. Defaults to the allowlisted production origin. Any other value
   * is rejected UNLESS a test `transport` is injected (which replaces the
   * network entirely and never touches production).
   */
  baseUrl?: string;
  /** Test seam: fully replaces the network. Non-production-safe by design. */
  transport?: AshbyTransport;
  /** Metadata-only logger. Defaults to a silent no-op. */
  logger?: AshbyClientLogger;
  /** Jitter source in [0,1). Defaults to Math.random; inject for determinism. */
  random?: () => number;
  /** Sleep seam for backoff. Defaults to a real timer; inject to avoid waiting. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  maxRetryAfterMs?: number;
  maxResponseBytes?: number;
  /**
   * M045 S3. Request pacing. Omitted: the process-wide limiter (none unless
   * QUEUE_DRAIN_MODE=on and ASHBY_MAX_RPS > 0). `null`: never limited.
   */
  rateLimiter?: AshbyRateLimiter | null;
}

export interface RequestOptions {
  /**
   * Only meaningful for mutations: assert the caller has an idempotency /
   * read-before-write strategy, permitting retry of ambiguous transient
   * failures. Defaults to false (mutations fail closed).
   */
  idempotent?: boolean;
  /** Internal caller deadline used to shorten the per-request timeout. */
  deadlineAt?: number;
  /** See {@link AshbyCallOptions.failFastPastDeadline}. Only with `deadlineAt`. */
  failFastPastDeadline?: boolean;
}

function defaultTransport(req: AshbyTransportRequest): Promise<AshbyTransportResponse> {
  return fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: req.signal,
  }) as unknown as Promise<AshbyTransportResponse>;
}

function boundedInt(v: number | undefined, def: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) return def;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

/**
 * A helper's internal timing options as request options. Copies only the
 * deadline and the fail-fast flag; neither is ever part of the request body.
 */
function callTiming(options: { deadlineAt?: number; failFastPastDeadline?: boolean } = {}): RequestOptions {
  return { deadlineAt: options.deadlineAt, failFastPastDeadline: options.failFastPastDeadline === true };
}

/** Validate a caller-supplied id/handle string. Fail closed on anything unsafe. */
function validateId(operation: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AshbyError('invalid_request', { code: 'invalid_id', operation });
  }
  if (value.length > MAX_ID_LEN) {
    throw new AshbyError('invalid_request', { code: 'id_too_long', operation });
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) {
      throw new AshbyError('invalid_request', { code: 'id_control_char', operation });
    }
  }
  void field;
  return value;
}

/** Shortest (`a@b`) and longest (RFC 5321 path) address `candidate.search` is sent. */
const MIN_SEARCH_EMAIL_LEN = 3;
const MAX_SEARCH_EMAIL_LEN = 254;
/** Whitespace, C0/C1 controls (DEL included) and Unicode format characters. */
const SEARCH_EMAIL_FORBIDDEN_RE = /[\s\p{Cc}\p{Cf}]/u;

/**
 * Validate the address a `candidate.search` sends. Fail closed: a non-string,
 * a length outside 3..254, anything other than exactly one `@` with text on
 * both sides, or any whitespace, control or format character is refused
 * before a transport call. The caller sends an already normalised address;
 * this neither trims nor folds case. The error carries one fixed code and the
 * operation name only, never the value or a fragment of it.
 */
function validateSearchEmail(value: unknown): string {
  const refuse = (): never => {
    throw new AshbyError('invalid_request', { code: 'invalid_email', operation: 'candidate.search' });
  };
  if (typeof value !== 'string') return refuse();
  if (value.length < MIN_SEARCH_EMAIL_LEN || value.length > MAX_SEARCH_EMAIL_LEN) return refuse();
  if (SEARCH_EMAIL_FORBIDDEN_RE.test(value)) return refuse();
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1) return refuse();
  return value;
}

/**
 * Validate an opaque provider file handle. Same fail-closed shape as
 * {@link validateId} — non-string, empty, C0 control characters and DEL (NUL
 * included) are all rejected — but bounded by {@link MAX_FILE_HANDLE_LEN}
 * rather than the id bound. Deliberately separate so widening the handle
 * bound can never widen the bound on a real id.
 *
 * The handle itself never reaches a URL, query string, log line, error
 * message, or any `AshbyError` field: the errors below carry a stable code
 * and the operation name only.
 */
function validateFileHandle(operation: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AshbyError('invalid_request', { code: 'invalid_file_handle', operation });
  }
  if (value.length > MAX_FILE_HANDLE_LEN) {
    throw new AshbyError('invalid_request', { code: 'file_handle_too_long', operation });
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) {
      throw new AshbyError('invalid_request', { code: 'file_handle_control_char', operation });
    }
  }
  void field;
  return value;
}

/** A plain-object request body within the size bound; fail closed otherwise. */
function validateBody(operation: string, body: OpaqueRecord): string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AshbyError('invalid_request', { code: 'invalid_body', operation });
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(body);
  } catch {
    throw new AshbyError('invalid_request', { code: 'unserializable_body', operation });
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    throw new AshbyError('invalid_request', { code: 'body_too_large', operation });
  }
  return serialized;
}

/** Parse a bounded Retry-After header (delta-seconds only) into ms, or null. */
function parseRetryAfterMs(raw: string | null, capMs: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d{1,7}$/.test(trimmed)) return null; // only bounded delta-seconds; ignore HTTP-dates
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, capMs);
}

export class AshbyClient {
  private readonly authHeader: string;
  private readonly baseUrl: string;
  private readonly transport: AshbyTransport;
  private readonly logger: AshbyClientLogger;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxResponseBytes: number;
  private readonly rateLimiter: AshbyRateLimiter | null;

  constructor(config: AshbyClientConfig) {
    if (typeof config?.apiKey !== 'string' || config.apiKey.length === 0) {
      throw new AshbyError('invalid_request', { code: 'missing_api_key', operation: 'client_init' });
    }
    const injectedTransport = config.transport;
    const baseUrl = config.baseUrl ?? ASHBY_API_BASE_URL;
    // Production must use the fixed allowlisted origin. A non-allowlisted base
    // URL is only permitted alongside an injected transport (test seam).
    if (baseUrl !== ASHBY_API_BASE_URL && !injectedTransport) {
      throw new AshbyError('invalid_request', { code: 'base_url_not_allowlisted', operation: 'client_init' });
    }

    // HTTP Basic: API key as username, empty password. Computed once; the raw
    // key is never stored as a field and never logged.
    this.authHeader = 'Basic ' + Buffer.from(`${config.apiKey}:`, 'utf8').toString('base64');
    this.baseUrl = baseUrl;
    this.transport = injectedTransport ?? defaultTransport;
    this.logger = config.logger ?? NOOP_LOGGER;
    this.random = config.random ?? Math.random;
    const timers = config.sleep;
    this.sleep = timers ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = boundedInt(config.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
    this.maxAttempts = boundedInt(config.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1, MAX_ATTEMPTS_CAP);
    this.backoffBaseMs = boundedInt(config.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS, 1, 60_000);
    this.backoffMaxMs = boundedInt(config.backoffMaxMs, DEFAULT_BACKOFF_MAX_MS, this.backoffBaseMs, 120_000);
    this.maxRetryAfterMs = boundedInt(config.maxRetryAfterMs, DEFAULT_MAX_RETRY_AFTER_MS, 0, 120_000);
    this.maxResponseBytes = boundedInt(config.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 1024, 100 * 1024 * 1024);
    // A test transport never shares the process limiter unless handed one:
    // fixtures must not pace each other through a module-level bucket.
    this.rateLimiter = config.rateLimiter !== undefined
      ? config.rateLimiter
      : injectedTransport ? null : processAshbyRateLimiter();
  }

  // ── Core request with envelope parsing + bounded retry ────────────────────

  /**
   * Execute one Ashby operation. Reads retry safe classes (429, 5xx, network,
   * timeout) within the attempt cap; mutations do NOT retry ambiguous failures
   * unless `options.idempotent` is set. Returns the typed success result or
   * throws a sanitized {@link AshbyError}.
   */
  async request<T = unknown>(
    operation: AshbyOperation,
    body: OpaqueRecord,
    options: RequestOptions = {},
  ): Promise<AshbyResult<T>> {
    const spec = ASHBY_OPERATIONS[operation];
    if (!spec) throw new AshbyError('invalid_request', { code: 'unknown_operation', operation });
    const serializedBody = validateBody(operation, body);
    const url = this.baseUrl + spec.path; // fixed path; not caller-controlled
    const retryAmbiguous = !spec.mutation || options.idempotent === true;

    let lastError: AshbyError | null = null;

    const retryDelay = (delay: number) => options.deadlineAt === undefined
      ? delay : Math.max(0, Math.min(delay, options.deadlineAt - Date.now()));
    // Fail fast (opt-in): a retry wait that would reach the deadline is not
    // slept, so the caller learns what Ashby said (a 429, a 5xx) at once rather
    // than a bare timeout once the whole budget has been slept away.
    const deadlineAt = options.deadlineAt;
    const failFast = options.failFastPastDeadline === true && deadlineAt !== undefined;
    const waitOutlastsDeadline = (delay: number) => failFast && Date.now() + delay >= (deadlineAt as number);
    const exhausted = (last: AshbyError | null) => new AshbyError('retry_exhausted', {
      operation,
      attempt: last?.attempt ?? this.maxAttempts,
      httpStatus: last?.httpStatus ?? null,
      code: last?.category ?? 'retry_exhausted',
      retriable: false,
    });
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      // M045 S3: pace this attempt through the process limiter (when there is
      // one). Before `started`, so the logged duration stays the request's own
      // time; the deadline check just below still governs. Never throws.
      if (this.rateLimiter) await this.rateLimiter.acquire(currentAshbyLane());
      const started = Date.now();
      if (deadlineAt !== undefined && started >= deadlineAt) {
        // A sleep that overran the deadline: under fail-fast, keep the cause.
        if (failFast && lastError) throw exhausted(lastError);
        throw new AshbyError('timeout', { operation, attempt, retriable: true, code: 'deadline_exceeded' });
      }
      let response: AshbyTransportResponse;
      try {
        const remaining = options.deadlineAt === undefined ? this.timeoutMs : options.deadlineAt - Date.now();
        if (remaining <= 0) throw new AshbyError('timeout', { operation, attempt, retriable: false });
        response = await this.send(url, serializedBody, Math.min(this.timeoutMs, remaining));
      } catch (err) {
        const category = (err as { name?: string })?.name === 'AbortError' ? 'timeout' : 'network';
        lastError = new AshbyError(category, { operation, attempt, retriable: true });
        this.log(operation, attempt, 'retry', started, category);
        // A send-phase failure is ambiguous for mutations → fail closed.
        if (!retryAmbiguous) {
          this.log(operation, attempt, 'failure', started, category);
          throw new AshbyError(category, { operation, attempt, retriable: false });
        }
        if (attempt < this.maxAttempts) {
          const delay = this.backoffMs(attempt);
          if (waitOutlastsDeadline(delay)) break;
          await this.sleep(retryDelay(delay));
          continue;
        }
        break;
      }

      // Read the body with a byte cap.
      let raw: string;
      try {
        raw = await response.text();
      } catch {
        lastError = new AshbyError('network', { operation, attempt, httpStatus: response.status });
        this.log(operation, attempt, 'failure', started, 'network', response.status);
        throw lastError;
      }
      if (Buffer.byteLength(raw, 'utf8') > this.maxResponseBytes) {
        this.log(operation, attempt, 'failure', started, 'output_limit', response.status);
        throw new AshbyError('output_limit', { operation, attempt, httpStatus: response.status });
      }

      if (!response.ok) {
        const status = response.status;
        if (status === 429 || (status >= 500 && status <= 599)) {
          const category = status === 429 ? 'rate_limited' : 'http_server_error';
          lastError = new AshbyError(category, { operation, attempt, httpStatus: status, retriable: true });
          this.log(operation, attempt, 'retry', started, category, status);
          if (attempt < this.maxAttempts) {
            const retryAfter = status === 429
              ? parseRetryAfterMs(response.headers.get('retry-after'), this.maxRetryAfterMs)
              : null;
            const delay = retryAfter ?? this.backoffMs(attempt);
            if (waitOutlastsDeadline(delay)) break;
            await this.sleep(retryDelay(delay));
            continue;
          }
          break;
        }
        // Permanent 4xx (401/403/404/405/410/…): never retried. A JSON body's
        // safe error codes are kept, through the same sanitizer a 200
        // success:false uses, and every message is dropped. Ashby answers 403
        // both for a wrong or deactivated key and for a missing module; only
        // the second names `missing_endpoint_permission`, so the code is the one
        // way to tell them apart.
        const clientErrorCodes = endpointCodesFromBody(raw);
        this.log(operation, attempt, 'failure', started, 'http_client_error', status, loggableEndpointCode(clientErrorCodes));
        throw new AshbyError('http_client_error', {
          operation, attempt, httpStatus: status, retriable: false, endpointCodes: clientErrorCodes,
        });
      }

      // 2xx — parse and validate the envelope.
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        this.log(operation, attempt, 'failure', started, 'malformed_response', response.status);
        throw new AshbyError('malformed_response', { operation, attempt, httpStatus: response.status, code: 'invalid_json' });
      }
      if (parsed === null || typeof parsed !== 'object' || typeof (parsed as { success?: unknown }).success !== 'boolean') {
        this.log(operation, attempt, 'failure', started, 'malformed_response', response.status);
        throw new AshbyError('malformed_response', { operation, attempt, httpStatus: response.status, code: 'invalid_envelope' });
      }
      const envelope = parsed as AshbyEnvelope<T>;
      if (envelope.success === false) {
        const endpointCodes = extractEndpointCodes(envelope);
        this.log(operation, attempt, 'failure', started, 'logical_failure', response.status, loggableEndpointCode(endpointCodes));
        throw new AshbyError('logical_failure', { operation, attempt, httpStatus: response.status, retriable: false, endpointCodes });
      }

      this.log(operation, attempt, 'success', started, undefined, response.status);
      return {
        results: envelope.results as T,
        moreDataAvailable: envelope.moreDataAvailable === true,
        moreDataAvailablePresent: typeof envelope.moreDataAvailable === 'boolean',
        nextCursor: typeof envelope.nextCursor === 'string' ? envelope.nextCursor : undefined,
        syncToken: typeof envelope.syncToken === 'string' ? envelope.syncToken : undefined,
      };
    }

    // Exhausted the attempt budget on a transient class (or, under fail-fast,
    // the time budget: the next wait would have reached the deadline).
    throw exhausted(lastError);
  }

  private async send(url: string, body: string, timeoutMs: number): Promise<AshbyTransportResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.transport({
        url,
        method: 'POST',
        headers: {
          authorization: this.authHeader,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body,
        signal: controller.signal,
      });
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        async text() {
          try { return await response.text(); }
          finally { clearTimeout(timer); }
        },
      };
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
    // The deadline covers response-body consumption as well as headers.
    // Clearing it when fetch returns would let a stalled body hang history
    // admission indefinitely despite the shared reconciliation budget.
  }

  /** Exponential backoff with full jitter, bounded by backoffMaxMs. */
  private backoffMs(attempt: number): number {
    const exp = Math.min(this.backoffBaseMs * Math.pow(2, attempt - 1), this.backoffMaxMs);
    const jitter = 0.5 + this.random() * 0.5; // [0.5, 1.0)
    return Math.round(exp * jitter);
  }

  private log(
    operation: string,
    attempt: number,
    outcome: 'success' | 'retry' | 'failure',
    startedAt: number,
    category?: string,
    httpStatus?: number,
    errorType?: string,
  ): void {
    try {
      const record: AshbyLogRecord = { operation, attempt, outcome, category, httpStatus, durationMs: Math.max(0, Date.now() - startedAt) };
      // Only present when Ashby named a code, so every other record keeps its exact shape.
      if (errorType !== undefined) record.errorType = errorType;
      this.logger.event(record);
    } catch {
      // Logging must never break a request.
    }
  }

  // ── Typed endpoint helpers (verified fields named; rest via `extra`) ──────

  /** `options.deadlineAt` is internal (see {@link AshbyCallOptions}), never sent. */
  async applicationInfo<T = OpaqueRecord>(
    applicationId: string,
    extra?: OpaqueRecord,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    validateId('application.info', 'applicationId', applicationId);
    return this.request<T>('application.info', { applicationId, ...(extra ?? {}) }, callTiming(options));
  }

  /**
   * One page of `application.list`. `status` (M031) is checked against the
   * documented closed set before anything is sent, and written after `extra`
   * so `extra` cannot override it. `deadlineAt` is internal, never sent.
   */
  async applicationList<T = OpaqueRecord[]>(params: ApplicationListParams = {}): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = { ...(params.extra ?? {}) };
    if (params.cursor !== undefined) body.cursor = validateId('application.list', 'cursor', params.cursor);
    if (params.syncToken !== undefined) body.syncToken = validateId('application.list', 'syncToken', params.syncToken);
    if (params.limit !== undefined) {
      const limit = boundedInt(params.limit, 0, 1, 500);
      if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'application.list' });
      body.limit = limit;
    }
    if (params.jobId !== undefined) body.jobId = validateId('application.list', 'jobId', params.jobId);
    if (params.status !== undefined) {
      if (!(ASHBY_APPLICATION_STATUSES as readonly unknown[]).includes(params.status)) {
        throw new AshbyError('invalid_request', { code: 'invalid_status', operation: 'application.list' });
      }
      body.status = params.status;
    }
    return this.request<T>('application.list', body, callTiming(params));
  }

  /**
   * One page of the tenant's job directory. Sends no status filter of its own
   * (see {@link JobListParams}); the directory probe pages everything and
   * decides what to show from what it reads. `deadlineAt` is the probe's
   * budget for the whole walk, threaded exactly as `applicationListHistory`
   * threads its own — internal only, never part of the request body.
   */
  async jobList<T = OpaqueRecord[]>(params: JobListParams = {}): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = { ...(params.extra ?? {}) };
    if (params.cursor !== undefined) body.cursor = validateId('job.list', 'cursor', params.cursor);
    if (params.syncToken !== undefined) body.syncToken = validateId('job.list', 'syncToken', params.syncToken);
    if (params.limit !== undefined) {
      const limit = boundedInt(params.limit, 0, 1, 500);
      if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'job.list' });
      body.limit = limit;
    }
    return this.request<T>('job.list', body, { deadlineAt: params.deadlineAt });
  }

  /** Read the provider's per-application stage history. */
  async applicationListHistory<T = OpaqueRecord[]>(params: ApplicationHistoryParams): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = { applicationId: validateId('application.listHistory', 'applicationId', params.applicationId) };
    if (params.cursor !== undefined) body.cursor = validateId('application.listHistory', 'cursor', params.cursor);
    if (params.limit !== undefined) {
      const limit = boundedInt(params.limit, 0, 1, 500);
      if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'application.listHistory' });
      body.limit = limit;
    }
    return this.request<T>('application.listHistory', body, callTiming(params));
  }

  /**
   * `candidate.info` names the candidate identifier `id` on the wire (the API
   * rejects `candidateId` with `invalid_input`). The caller-facing argument
   * keeps the unambiguous `candidateId` name; `extra` is spread first so it can
   * carry optional documented fields (e.g. `externalMappingId`) but can never
   * override the validated `id`.
   */
  async candidateInfo<T = OpaqueRecord>(
    candidateId: string,
    extra?: OpaqueRecord,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const id = validateId('candidate.info', 'candidateId', candidateId);
    return this.request<T>('candidate.info', { ...(extra ?? {}), id }, callTiming(options));
  }

  /**
   * Candidates whose email matches (permission `candidatesRead`, M035). The
   * body is exactly `{ email, limit: ASHBY_CANDIDATE_SEARCH_LIMIT }`: the
   * endpoint is `additionalProperties: false` and takes only email, name and
   * limit, so there is no `extra` passthrough and no name is ever sent. There
   * is no phone search and no cursor. Whether Ashby matches the email exactly
   * or partially, and whether it ignores case, is not verified against a
   * tenant: the caller keeps only results whose own address equals the one it
   * typed. The address is validated before anything is sent and never reaches
   * the URL, a log record or an error. `options` is internal timing, never sent.
   */
  async candidateSearch<T = OpaqueRecord[]>(
    email: string,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const checked = validateSearchEmail(email);
    return this.request<T>('candidate.search', { email: checked, limit: ASHBY_CANDIDATE_SEARCH_LIMIT }, callTiming(options));
  }

  /**
   * Ask Hiku reads (M047, R69): candidates by NAME and / or EMAIL (permission `candidatesRead`). The body
   * is exactly `{ name?, email?, limit }` (the endpoint's three properties). A name is 1..100 characters
   * with no control or format character; the email goes through the same check as {@link candidateSearch}.
   * `limit` is 1..100. Neither value reaches a URL, a log record or an error.
   */
  async candidateSearchByNameOrEmail<T = OpaqueRecord[]>(
    params: { name?: string; email?: string; limit: number },
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = {};
    if (params.name !== undefined) {
      const name = params.name;
      if (typeof name !== 'string' || name.length < 1 || name.length > 100 || /[\p{Cc}\p{Cf}]/u.test(name)) {
        throw new AshbyError('invalid_request', { code: 'invalid_name', operation: 'candidate.search' });
      }
      body.name = name;
    }
    if (params.email !== undefined) body.email = validateSearchEmail(params.email);
    if (body.name === undefined && body.email === undefined) {
      throw new AshbyError('invalid_request', { code: 'missing_search_term', operation: 'candidate.search' });
    }
    const limit = boundedInt(params.limit, 0, 1, ASHBY_CANDIDATE_SEARCH_LIMIT);
    if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'candidate.search' });
    body.limit = limit;
    return this.request<T>('candidate.search', body, callTiming(options));
  }

  /**
   * One page of a candidate's notes (permission `candidatesRead`). Read by Ask Hiku (reads, and the
   * writer's duplicate check) and by the TA feedback worker (0205, ta-feedback-worker.ts). Body exactly
   * `{ candidateId, limit?, cursor? }`; Ashby caps an explicit limit at 100. Timing comes from `options`
   * (Ask Hiku) or from the params' internal `deadlineAt` / `failFastPastDeadline` (the worker), which are
   * never sent. Notes are staff free text: never logged.
   */
  async candidateListNotes<T = OpaqueRecord[]>(
    params: CandidateListNotesParams,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = { candidateId: validateId('candidate.listNotes', 'candidateId', params.candidateId) };
    if (params.limit !== undefined) {
      const limit = boundedInt(params.limit, 0, 1, 100);
      if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'candidate.listNotes' });
      body.limit = limit;
    }
    if (params.cursor !== undefined) body.cursor = validateId('candidate.listNotes', 'cursor', params.cursor);
    return this.request<T>('candidate.listNotes', body, callTiming({
      deadlineAt: options.deadlineAt ?? params.deadlineAt,
      failFastPastDeadline: options.failFastPastDeadline ?? params.failFastPastDeadline,
    }));
  }

  /**
   * Ask Hiku writes (R71, only after Confirm): one PLAIN-TEXT note on a candidate (permission `candidatesWrite`).
   * Body exactly `{ candidateId, note: { type: 'text/plain', value }, sendNotifications, isPrivate: false }`:
   * no HTML, never private (that needs another key permission), subscribers notified only when asked. A
   * mutation: never retried on an ambiguous failure (the caller reads back instead).
   */
  async candidateCreateNote<T = OpaqueRecord>(
    params: { candidateId: string; text: string; sendNotifications: boolean },
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const candidateId = validateId('candidate.createNote', 'candidateId', params.candidateId);
    const text = params.text;
    if (typeof text !== 'string' || text.length === 0 || text.length > 5_000 || /\u0000/.test(text)) {
      throw new AshbyError('invalid_request', { code: 'invalid_note', operation: 'candidate.createNote' });
    }
    return this.request<T>('candidate.createNote', {
      candidateId,
      note: { type: 'text/plain', value: text },
      sendNotifications: params.sendNotifications === true,
      isPrivate: false,
    }, callTiming(options));
  }

  /** Ask Hiku reads: one job (permission `jobsRead`). Body exactly `{ id }`. */
  async jobInfo<T = OpaqueRecord>(jobId: string, options: AshbyCallOptions = {}): Promise<AshbyResult<T>> {
    const id = validateId('job.info', 'id', jobId);
    return this.request<T>('job.info', { id }, callTiming(options));
  }

  /**
   * Ask Hiku reads: one application's interview schedules (permission `interviewsRead`). Body exactly
   * `{ applicationId, limit }`; the endpoint's maximum is 100.
   */
  async interviewScheduleList<T = OpaqueRecord[]>(
    params: { applicationId: string; limit: number },
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const applicationId = validateId('interviewSchedule.list', 'applicationId', params.applicationId);
    const limit = boundedInt(params.limit, 0, 1, 100);
    if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'interviewSchedule.list' });
    return this.request<T>('interviewSchedule.list', { applicationId, limit }, callTiming(options));
  }

  /**
   * Return file metadata/URL only. This client NEVER fetches the presigned URL;
   * SSRF-controlled downloads are a separate, later concern.
   *
   * The handle is validated with {@link validateFileHandle}, NOT the id
   * validator: an opaque provider token is not an id and must not carry the
   * id length bound.
   */
  async fileInfo<T = OpaqueRecord>(fileHandle: string, extra?: OpaqueRecord): Promise<AshbyResult<T>> {
    validateFileHandle('file.info', 'fileHandle', fileHandle);
    return this.request<T>('file.info', { fileHandle, ...(extra ?? {}) });
  }

  /** `options.deadlineAt` is internal (see {@link AshbyCallOptions}), never sent. */
  async jobInterviewPlanInfo<T = OpaqueRecord>(
    jobId: string,
    extra?: OpaqueRecord,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    validateId('jobInterviewPlan.info', 'jobId', jobId);
    return this.request<T>('jobInterviewPlan.info', { jobId, ...(extra ?? {}) }, callTiming(options));
  }

  /**
   * One interview plan's stages in plan order (permission `interviewsRead`).
   * The body is exactly `{ interviewPlanId }`: paging and other filters are not
   * verified against a tenant, so none is sent. Structure only — no
   * application or candidate data.
   */
  async interviewStageList<T = OpaqueRecord[]>(params: InterviewStageListParams): Promise<AshbyResult<T>> {
    const interviewPlanId = validateId('interviewStage.list', 'interviewPlanId', params?.interviewPlanId);
    return this.request<T>('interviewStage.list', { interviewPlanId }, callTiming(params));
  }

  /** One interview stage (permission `interviewsRead`). Body is exactly `{ interviewStageId }`. */
  async interviewStageInfo<T = OpaqueRecord>(
    interviewStageId: string,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const id = validateId('interviewStage.info', 'interviewStageId', interviewStageId);
    return this.request<T>('interviewStage.info', { interviewStageId: id }, callTiming(options));
  }

  /**
   * Read ONE feedback form's definition — its sections, fields, types and
   * scales. Structure only: the endpoint carries no submitted feedback. This is
   * what lets the scorecard auto-binder match a role's metrics to the tenant's
   * form fields by title at write time, instead of a hand-maintained id table.
   */
  async feedbackFormDefinitionInfo<T = OpaqueRecord>(
    feedbackFormDefinitionId: string,
    extra?: OpaqueRecord,
  ): Promise<AshbyResult<T>> {
    validateId('feedbackFormDefinition.info', 'feedbackFormDefinitionId', feedbackFormDefinitionId);
    // The validated id is written LAST so an `extra` carrying the same key
    // cannot slip an unvalidated id past the check above.
    return this.request<T>('feedbackFormDefinition.info', { ...(extra ?? {}), feedbackFormDefinitionId });
  }

  /** `options` is internal timing (Ask Hiku reads pass a deadline), never sent. */
  async applicationFeedbackList<T = OpaqueRecord>(applicationId: string, extra?: OpaqueRecord, options: AshbyCallOptions = {}): Promise<AshbyResult<T>> {
    validateId('applicationFeedback.list', 'applicationId', applicationId);
    return this.request<T>('applicationFeedback.list', { applicationId, ...(extra ?? {}) }, callTiming(options));
  }

  /**
   * One page of an application's submitted feedback (permission `candidatesRead`), for the TA
   * feedback worker (0205). A NEW method: `applicationFeedbackList` above stays exactly as the R1 Meet
   * path uses it. The body is exactly `{ applicationId, limit?, cursor? }`. The answer carries staff
   * free text: the caller never logs it, and neither does this client.
   */
  async applicationFeedbackListPage<T = OpaqueRecord[]>(params: ApplicationFeedbackListParams): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = { applicationId: validateId('applicationFeedback.list', 'applicationId', params.applicationId) };
    if (params.cursor !== undefined) body.cursor = validateId('applicationFeedback.list', 'cursor', params.cursor);
    if (params.limit !== undefined) {
      const limit = boundedInt(params.limit, 0, 1, 100);
      if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'applicationFeedback.list' });
      body.limit = limit;
    }
    return this.request<T>('applicationFeedback.list', body, callTiming(params));
  }

  async applicationFeedbackRequestCreate<T = OpaqueRecord>(req: FeedbackRequestCreateRequest): Promise<AshbyResult<T>> {
    validateId('applicationFeedbackRequest.create', 'applicationId', req.applicationId);
    const body: OpaqueRecord = { applicationId: req.applicationId, ...(req.extra ?? {}) };
    if (req.userId !== undefined) body.userId = validateId('applicationFeedbackRequest.create', 'userId', req.userId);
    if (req.interviewId !== undefined) body.interviewId = validateId('applicationFeedbackRequest.create', 'interviewId', req.interviewId);
    // Mutation: not retried on ambiguous failure by default.
    return this.request<T>('applicationFeedbackRequest.create', body);
  }

  async applicationFeedbackSubmit<T = OpaqueRecord>(req: FeedbackSubmitRequest): Promise<AshbyResult<T>> {
    validateId('applicationFeedback.submit', 'applicationId', req.applicationId);
    validateId('applicationFeedback.submit', 'formDefinitionId', req.formDefinitionId);
    if (req.feedbackForm === null || typeof req.feedbackForm !== 'object' || Array.isArray(req.feedbackForm)) {
      throw new AshbyError('invalid_request', { code: 'invalid_feedback_form', operation: 'applicationFeedback.submit' });
    }
    const body: OpaqueRecord = {
      applicationId: req.applicationId,
      formDefinitionId: req.formDefinitionId,
      feedbackForm: req.feedbackForm,
      ...(req.extra ?? {}),
    };
    if (req.userId !== undefined) body.userId = validateId('applicationFeedback.submit', 'userId', req.userId);
    if (req.interviewEventId !== undefined) body.interviewEventId = validateId('applicationFeedback.submit', 'interviewEventId', req.interviewEventId);
    // Mutation: not retried on ambiguous failure by default.
    return this.request<T>('applicationFeedback.submit', body);
  }

  async applicationChangeStage<T = OpaqueRecord>(applicationId: string, interviewStageId: string, extra?: OpaqueRecord): Promise<AshbyResult<T>> {
    validateId('application.changeStage', 'applicationId', applicationId);
    validateId('application.changeStage', 'interviewStageId', interviewStageId);
    // Mutation: not retried on ambiguous failure by default.
    return this.request<T>('application.changeStage', { applicationId, interviewStageId, ...(extra ?? {}) });
  }

  /**
   * One page of the tenant's candidate tags. `includeArchived: false` is sent
   * explicitly because Ashby documents no default for it. The endpoint's limit
   * is 100, not the 500 the other list helpers allow. `deadlineAt` is internal
   * and never part of the body.
   */
  async candidateTagList<T = OpaqueRecord[]>(params: CandidateTagListParams = {}): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = { includeArchived: false };
    if (params.cursor !== undefined) body.cursor = validateId('candidateTag.list', 'cursor', params.cursor);
    if (params.limit !== undefined) {
      const limit = boundedInt(params.limit, 0, 1, 100);
      if (limit === 0) throw new AshbyError('invalid_request', { code: 'invalid_limit', operation: 'candidateTag.list' });
      body.limit = limit;
    }
    return this.request<T>('candidateTag.list', body, { deadlineAt: params.deadlineAt });
  }

  /**
   * Add one tag to a candidate. The body is EXACTLY `{candidateId, tagId}`: the
   * endpoint sets additionalProperties false, so there is no `extra`.
   *
   * `idempotent: true` is safe only because both callers, the Christy verdict-tag
   * lane and the R1 Meet 'Lexy R1: Booked' lane (M035 S11), read candidate.info
   * and write the difference. Ashby documents no behaviour for a repeat, so a
   * retried add after a lost response can only meet a tag the lane wanted there
   * anyway.
   */
  async candidateAddTag<T = OpaqueRecord>(
    candidateId: string,
    tagId: string,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = {
      candidateId: validateId('candidate.addTag', 'candidateId', candidateId),
      tagId: validateId('candidate.addTag', 'tagId', tagId),
    };
    return this.request<T>('candidate.addTag', body, { idempotent: true, ...callTiming(options) });
  }

  /** Remove one tag from a candidate. Same body and retry reasoning as {@link candidateAddTag}. */
  async candidateRemoveTag<T = OpaqueRecord>(
    candidateId: string,
    tagId: string,
    options: AshbyCallOptions = {},
  ): Promise<AshbyResult<T>> {
    const body: OpaqueRecord = {
      candidateId: validateId('candidate.removeTag', 'candidateId', candidateId),
      tagId: validateId('candidate.removeTag', 'tagId', tagId),
    };
    return this.request<T>('candidate.removeTag', body, { idempotent: true, ...callTiming(options) });
  }

  // ── Cursor pagination helper (page/item caps + loop detection) ────────────

  /**
   * Iterate `application.list` pages until exhausted or a cap is hit. Detects a
   * repeated cursor (loop) and fails closed. The opaque sync token from the
   * final page is surfaced (never logged) so a caller can persist it.
   */
  async listAllApplications<T = OpaqueRecord>(
    params: ApplicationListParams = {},
    caps: { maxPages?: number; maxItems?: number } = {},
  ): Promise<PaginatedList<T>> {
    const maxPages = boundedInt(caps.maxPages, DEFAULT_PAGE_CAP, 1, 1000);
    const maxItems = boundedInt(caps.maxItems, DEFAULT_ITEM_CAP, 1, 1_000_000);
    const items: T[] = [];
    const seenCursors = new Set<string>();
    let cursor = params.cursor;
    let syncToken: string | undefined = params.syncToken;
    let pagesFetched = 0;

    for (;;) {
      if (pagesFetched >= maxPages) {
        throw new AshbyError('invalid_request', { code: 'page_cap_exceeded', operation: 'application.list' });
      }
      const page = await this.applicationList<T[]>({ ...params, cursor, syncToken });
      pagesFetched += 1;

      const pageItems = Array.isArray(page.results) ? page.results : [];
      for (const it of pageItems) {
        items.push(it as T);
        if (items.length > maxItems) {
          throw new AshbyError('invalid_request', { code: 'item_cap_exceeded', operation: 'application.list' });
        }
      }
      if (page.syncToken !== undefined) syncToken = page.syncToken;

      if (!page.moreDataAvailable || !page.nextCursor) break;
      if (seenCursors.has(page.nextCursor)) {
        throw new AshbyError('invalid_request', { code: 'cursor_loop_detected', operation: 'application.list' });
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    return { items, pagesFetched, syncToken };
  }
}

/**
 * Extract bounded, sanitized endpoint error codes from a failure envelope.
 * Only `code`/`errorCode` string fields that match the safe-identifier pattern
 * survive — messages and any other data are dropped.
 */
function extractEndpointCodes(envelope: AshbyEnvelope<unknown>): string[] {
  const raw: unknown[] = [];
  const errs = (envelope as { errors?: unknown }).errors;
  if (Array.isArray(errs)) {
    for (const e of errs) {
      if (e && typeof e === 'object') {
        const code = (e as Record<string, unknown>).code ?? (e as Record<string, unknown>).errorCode;
        if (typeof code === 'string') raw.push(code);
      } else if (typeof e === 'string') {
        raw.push(e);
      }
    }
  }
  const info = (envelope as { errorInfo?: unknown }).errorInfo;
  if (info && typeof info === 'object') {
    const code = (info as Record<string, unknown>).code ?? (info as Record<string, unknown>).errorCode;
    if (typeof code === 'string') raw.push(code);
  }
  return sanitizeCodes(raw);
}

/**
 * The sanitized endpoint codes of a non-2xx body, or none. Ashby does not
 * promise JSON on an error status (it may answer plain text), so anything that
 * is not a JSON object yields an empty list and never an error of its own.
 */
function endpointCodesFromBody(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  return extractEndpointCodes(parsed as AshbyEnvelope<unknown>);
}

/** Construct a client from config (mirrors the factory style used elsewhere). */
export function createAshbyClient(config: AshbyClientConfig): AshbyClient {
  return new AshbyClient(config);
}
