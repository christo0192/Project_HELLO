/**
 * recall/client.ts — typed, injectable Recall.ai REST client for R1-over-Meet bots.
 *
 * OUTBOUND BOUNDARY, DARK. Nothing imports this module at runtime yet (S01 ships libraries only);
 * S07 constructs it from `getR1MeetConfig()` once the Meet flag is on. It reads NO environment.
 *
 * What it guarantees:
 * - The origin is a validated `https://<one-label>.recall.ai` (default: our Tokyo region, D-M034-4),
 *   checked in the constructor even when a test transport is injected. Paths are fixed per
 *   operation; a bot id is checked to be a lowercase UUID before it is put into a path.
 * - `Authorization: Token <key>` is built once and kept in an ES private field, so it never shows up
 *   in `Object.keys`, a spread, `JSON.stringify` or an error.
 * - ONE attempt per call, no internal retry and no sleep (S01 plan R6). A retryable outcome throws a
 *   `RecallError` with `retriable: true` and a bounded `retryAfterMs` (Retry-After delta-seconds
 *   clamped to 1 s..300 s, else 409 5 s, 429 30 s, 507 30 s, 5xx 10 s, network/timeout 5 s); the
 *   durable queue reschedules.
 * - `createBot` REQUIRES an Idempotency-Key. Recall caches the response of a keyed POST under key +
 *   method + path for an hour, so a create retried after a network failure or timeout returns the
 *   same bot. The cache also holds 400 and 500 errors (PR #433 review F1): a keyed POST answered with
 *   a cacheable error throws with `rotateIdempotencyKey: true`, and the caller must retry under a NEW
 *   key. Kept for the same key: 429, 507, a 409 whose body says the key "is being processed"
 *   (`conflict/idempotency_in_progress`) and the 502/503/504 gateway errors, which Recall says to
 *   retry with the same key. The key is optional on the other mutations and never sent on a GET
 *   (Recall's WAF rejects a GET that carries a body, so a GET carries none).
 * - Pre-transport validation refuses, with ZERO network calls: a non-canonical meeting URL, any
 *   output-media kind other than `webpage` (never a LiveKit hand-off: that would give Recall our SFU
 *   secret, critic C6), a non-https or credentialed page URL, an unknown variant, a malformed
 *   `join_at`, a non-webhook or non-https realtime endpoint, and a body over 64 KiB.
 * - Deadline (default 15 s, clamp 1..60 s) covers the response body too; the body is capped at
 *   2 MiB by default, by a declared Content-Length and, when the transport exposes the body stream
 *   (fetch does), WHILE reading, so a chunked body without a length is never buffered past the cap.
 * - Logging is metadata only: `{operation, outcome, category, httpStatus, durationMs}`. The key,
 *   URLs, bot ids, meeting URLs, bodies and bridge tickets are never logged or put into an error.
 */

import { normalizeGoogleMeetUrl } from '../google-meet/url.js';
import { RecallError, type RecallErrorCategory } from './errors.js';
import {
  RECALL_DEFAULT_BASE_URL,
  RECALL_IDEMPOTENCY_KEY_RE,
  isRecallApiKeyShaped,
  isRecallBotId,
  normalizeRecallBaseUrl,
} from './settings.js';
import {
  RECALL_GOOGLE_MEET_VARIANTS,
  type RecallBot,
  type RecallBotMedia,
  type RecallBotRecording,
  type RecallBotStatusChange,
  type RecallCreateBotRequest,
  type RecallOperation,
  type RecallVideoSeparate,
  type RecallVideoSeparatePart,
} from './types.js';

// ── Bounds ──────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MIN_RESPONSE_BYTES = 1024;
const MAX_RESPONSE_BYTES_CAP = 16 * 1024 * 1024;
/** Largest request body the client will send. */
export const RECALL_MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** Longest output-media page URL accepted (it carries a bridge ticket in S07). */
export const RECALL_MAX_PAGE_URL_LENGTH = 2048;
const MAX_REALTIME_ENDPOINTS = 4;

/** Retry-After (delta-seconds) is clamped into this window. */
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 300_000;

/** Retry hints used when Recall sends no usable Retry-After. */
export const RECALL_DEFAULT_RETRY_AFTER_MS = Object.freeze({
  conflict: 5_000,
  rate_limited: 30_000,
  capacity_exhausted: 30_000,
  http_server_error: 10_000,
  network: 5_000,
  timeout: 5_000,
});

/** Bounds of the parsed Bot (S01 plan R18). */
export const RECALL_BOT_MAX_STATUS_CHANGES = 50;
export const RECALL_BOT_MAX_METADATA_ENTRIES = 16;
const MAX_METADATA_KEY_LENGTH = 64;
const MAX_METADATA_VALUE_LENGTH = 256;

/**
 * Vendor error codes Recall documents (errors reference). A 4xx body naming one of these keeps it as
 * the error code; any other value is dropped, so a response can never smuggle text into an error.
 */
export const RECALL_KNOWN_ERROR_CODES: readonly string[] = Object.freeze([
  'request_blocked',
  'update_bot_failed',
  'cannot_command_completed_bot',
  'cannot_command_unstarted_bot',
  'teams_blacklisted_tenant',
]);

const STATUS_CODE_RE = /^[a-z0-9_.:-]{1,64}$/;
const METADATA_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const FIELD_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const BOT_PATH = '/api/v1/bot/';
const VIDEO_SEPARATE_PATH = '/api/v1/video_separate/';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most parts the per-participant list is read for (a 25-minute call has a handful). */
export const RECALL_VIDEO_SEPARATE_MAX_PARTS = 500;
/** A Meet participant id as Recall reports it (a small non-negative integer). */
const MAX_PARTICIPANT_ID = 2_147_483_647;

// ── Injection seams ─────────────────────────────────────────────────────────

export interface RecallTransportRequest {
  url: string;
  method: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  /** Absent on GET and on a POST that takes no body. */
  body?: string;
  signal: AbortSignal;
}

export interface RecallTransportResponse {
  status: number;
  headers: { get(name: string): string | null };
  /**
   * The body as a byte stream (fetch's `Response.body`). When present it is read instead of
   * `text()`, and the byte cap is enforced while reading.
   */
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type RecallTransport = (req: RecallTransportRequest) => Promise<RecallTransportResponse>;

/** Metadata-only log record: no key, URL, id, meeting URL, body or ticket. */
export interface RecallLogRecord {
  operation: RecallOperation;
  outcome: 'success' | 'failure';
  category?: RecallErrorCategory;
  httpStatus?: number;
  durationMs: number;
}

export interface RecallClientLogger {
  event(record: RecallLogRecord): void;
}

const NOOP_LOGGER: RecallClientLogger = { event: () => {} };

export interface RecallClientConfig {
  /** Recall API key (16..256 printable ASCII). Never logged, never stored as a public field. */
  apiKey: string;
  /** Regional origin, validated by `normalizeRecallBaseUrl`. Default: `RECALL_DEFAULT_BASE_URL`. */
  baseUrl?: string;
  /** Test seam: fully replaces the network. The base URL is validated regardless. */
  transport?: RecallTransport;
  /** Metadata-only logger; default silent. */
  logger?: RecallClientLogger;
  /** Per-call deadline in ms, covering headers and body. Default 15 000, clamped to 1..60 000. */
  timeoutMs?: number;
  /** Response byte cap. Default 2 MiB, clamped to 1 KiB..16 MiB. */
  maxResponseBytes?: number;
}

/** `createBot` requires an Idempotency-Key. */
export interface RecallCreateBotOptions {
  idempotencyKey: string;
}

/** Optional Idempotency-Key for the other mutations. */
export interface RecallMutationOptions {
  idempotencyKey?: string;
}

export interface RecallStartOutputMediaInput {
  /** Our https bridge page; in S07 it carries a ticket in its fragment. Never logged. */
  cameraWebpageUrl: string;
}

function defaultTransport(req: RecallTransportRequest): Promise<RecallTransportResponse> {
  const init: RequestInit = {
    method: req.method,
    headers: req.headers,
    signal: req.signal,
    // Never follow a redirect: a 3xx surfaces as `malformed_response/unexpected_status`, so the
    // Authorization header is never replayed to another location.
    redirect: 'manual',
  };
  if (req.body !== undefined) init.body = req.body;
  return fetch(req.url, init);
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function invalid(operation: RecallOperation | 'client_init', code: string): RecallError {
  return new RecallError('invalid_request', { code, operation });
}

/**
 * Strict ISO 8601 date-time with a `Z` or `±hh:mm` offset and a real calendar date (Date.parse
 * alone would accept 30 February).
 */
export function isRecallIsoDateTime(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 64) return false;
  const match = ISO_DATE_TIME_RE.exec(raw);
  if (!match) return false;
  const [, y, mo, d, h, mi, s, , oh, om] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return false;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return false;
  if (oh !== undefined && (Number(oh) > 23 || Number(om) > 59)) return false;
  return Number.isFinite(Date.parse(raw));
}

/** An https URL without credentials, printable ASCII, at most 2048 characters. */
function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > RECALL_MAX_PAGE_URL_LENGTH) return false;
  if (!PRINTABLE_ASCII.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '';
}

/**
 * The integrity watcher's websocket endpoint (M044 S03): `wss:`, a host, no credentials, no query or
 * fragment, printable ASCII, at most 2048 characters.
 */
function isSafeWssUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > RECALL_MAX_PAGE_URL_LENGTH) return false;
  if (!PRINTABLE_ASCII.test(raw) || raw.includes('?') || raw.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'wss:' && url.hostname !== '' && url.username === '' && url.password === '';
}

function validateBotId(operation: RecallOperation, id: unknown): string {
  if (!isRecallBotId(id)) throw invalid(operation, 'bot_id');
  return id;
}

function validateIdempotencyKey(operation: RecallOperation, key: unknown, required: boolean): string | undefined {
  if (key === undefined && !required) return undefined;
  if (typeof key !== 'string' || !RECALL_IDEMPOTENCY_KEY_RE.test(key)) throw invalid(operation, 'idempotency_key');
  return key;
}

function serializeBody(operation: RecallOperation, body: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(body);
  } catch {
    throw invalid(operation, 'invalid_body');
  }
  if (typeof serialized !== 'string') throw invalid(operation, 'invalid_body');
  if (Buffer.byteLength(serialized, 'utf8') > RECALL_MAX_REQUEST_BODY_BYTES) throw invalid(operation, 'body_too_large');
  return serialized;
}

/** `{camera:{kind:'webpage',config:{url}}}` and nothing else (S01 plan R8). */
function validateOutputMedia(operation: RecallOperation, outputMedia: unknown): void {
  if (!isPlainObject(outputMedia) || !hasExactKeys(outputMedia, ['camera'])) throw invalid(operation, 'output_media_kind');
  const camera = outputMedia.camera;
  if (!isPlainObject(camera) || !hasExactKeys(camera, ['kind', 'config']) || camera.kind !== 'webpage') {
    throw invalid(operation, 'output_media_kind');
  }
  const config = camera.config;
  if (!isPlainObject(config) || !hasExactKeys(config, ['url'])) throw invalid(operation, 'output_media_kind');
  if (!isSafeHttpsUrl(config.url)) throw invalid(operation, 'output_media_url');
}

function validateRecordingConfig(operation: RecallOperation, recordingConfig: unknown): void {
  if (recordingConfig === undefined || recordingConfig === null) return;
  if (!isPlainObject(recordingConfig)) throw invalid(operation, 'invalid_body');
  const endpoints = recordingConfig.realtime_endpoints;
  if (endpoints === undefined) return;
  if (!Array.isArray(endpoints) || endpoints.length > MAX_REALTIME_ENDPOINTS) throw invalid(operation, 'realtime_endpoint');
  for (const endpoint of endpoints) {
    if (!isPlainObject(endpoint)) throw invalid(operation, 'realtime_endpoint');
    // Our webhook (https), or the integrity watcher's websocket (wss, M044 S03): nothing else.
    const safe = endpoint.type === 'webhook'
      ? isSafeHttpsUrl(endpoint.url)
      : endpoint.type === 'websocket' && isSafeWssUrl(endpoint.url);
    if (!safe) throw invalid(operation, 'realtime_endpoint');
  }
}

function validateCreateBotBody(operation: RecallOperation, body: unknown): string {
  if (!isPlainObject(body)) throw invalid(operation, 'invalid_body');
  const meetingUrl = body.meeting_url;
  if (typeof meetingUrl !== 'string' || normalizeGoogleMeetUrl(meetingUrl) !== meetingUrl) {
    throw invalid(operation, 'meeting_url');
  }
  if (body.join_at !== undefined && !isRecallIsoDateTime(body.join_at)) throw invalid(operation, 'join_at');
  if (body.variant !== undefined) {
    const variant = body.variant;
    if (
      !isPlainObject(variant) ||
      !hasExactKeys(variant, ['google_meet']) ||
      !(RECALL_GOOGLE_MEET_VARIANTS as readonly unknown[]).includes(variant.google_meet)
    ) {
      throw invalid(operation, 'variant');
    }
  }
  if (body.output_media !== undefined) validateOutputMedia(operation, body.output_media);
  validateRecordingConfig(operation, body.recording_config);
  return serializeBody(operation, body);
}

/** Retry-After as delta-seconds, clamped to [1 s, 300 s]; an HTTP-date or junk uses the fallback. */
function retryAfterMs(raw: string | null, fallbackMs: number): number {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{1,9}$/.test(trimmed)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Number(trimmed) * 1000));
    }
  }
  return fallbackMs;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Top-level keys of a 400 body (field names, never values). */
function fieldCodesFrom(parsed: unknown): string[] {
  if (!isPlainObject(parsed)) return [];
  return Object.keys(parsed).filter((key) => FIELD_KEY_RE.test(key));
}

/** A documented vendor error code from a 4xx body, or undefined. */
function knownVendorCode(parsed: unknown): string | undefined {
  if (!isPlainObject(parsed) || typeof parsed.code !== 'string') return undefined;
  return RECALL_KNOWN_ERROR_CODES.includes(parsed.code) ? parsed.code : undefined;
}

function safeHeader(response: RecallTransportResponse, name: string): string | null {
  try {
    const value = response.headers.get(name);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** How Recall's 409 "the same key is still in flight" body starts (reference_idempotency). */
const IDEMPOTENCY_IN_PROGRESS_PREFIX = 'another request with this idempotency-key is being processed';

/** Statuses Recall does not cache under an Idempotency-Key, or says to retry with the same key. */
const SAME_KEY_RETRY_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504, 507]);

/**
 * A 409 body (plain text, or a JSON `detail` / `message` / `error`) that says the same key is still
 * being processed. Only a boolean leaves this function: the body is never echoed.
 */
function isIdempotencyInProgress(raw: string, parsed: unknown): boolean {
  const says = (text: unknown) =>
    typeof text === 'string' && text.trimStart().slice(0, 128).toLowerCase().startsWith(IDEMPOTENCY_IN_PROGRESS_PREFIX);
  if (says(raw)) return true;
  return isPlainObject(parsed) && (says(parsed.detail) || says(parsed.message) || says(parsed.error));
}

/**
 * Whether Recall has (or may have) cached this error response under the request's key (review F1):
 * only a keyed POST (Recall's idempotency covers PUT/POST/PATCH; this client sends no PUT or PATCH),
 * only a 4xx/5xx, and not one of the statuses Recall keeps retryable under the same key. A 401/403
 * is probably answered before the cache, but rotating is harmless there: a 4xx created nothing.
 */
function isCachedUnderKey(prepared: PreparedRequest, status: number, inProgress: boolean): boolean {
  if (prepared.idempotencyKey === undefined || prepared.method !== 'POST') return false;
  if (status < 400 || status > 599 || SAME_KEY_RETRY_STATUSES.has(status)) return false;
  return !(status === 409 && inProgress);
}

/** Map a non-2xx status to the sanitized taxonomy (single attempt; the caller decides to retry). */
function statusError(
  operation: RecallOperation,
  prepared: PreparedRequest,
  response: RecallTransportResponse,
  raw: string,
): RecallError {
  const status = response.status;
  const retryAfterHeader = safeHeader(response, 'retry-after');
  const parsed = status >= 400 && status <= 499 ? parseJson(raw) : undefined;
  const vendorCode = knownVendorCode(parsed);
  const inProgress = status === 409 && isIdempotencyInProgress(raw, parsed);
  const rotateIdempotencyKey = isCachedUnderKey(prepared, status, inProgress);
  const fixed = (category: RecallErrorCategory, code?: string) =>
    new RecallError(category, {
      operation,
      httpStatus: status,
      code: code ?? vendorCode,
      retriable: false,
      rotateIdempotencyKey,
    });
  const retriable = (category: keyof typeof RECALL_DEFAULT_RETRY_AFTER_MS & RecallErrorCategory, code?: string) =>
    new RecallError(category, {
      operation,
      httpStatus: status,
      code: code ?? vendorCode,
      retriable: true,
      retryAfterMs: retryAfterMs(retryAfterHeader, RECALL_DEFAULT_RETRY_AFTER_MS[category]),
      rotateIdempotencyKey,
    });

  switch (status) {
    case 400:
      return new RecallError('bad_request', {
        operation,
        httpStatus: status,
        code: vendorCode,
        retriable: false,
        fieldCodes: fieldCodesFrom(parsed),
        rotateIdempotencyKey,
      });
    case 401:
      return fixed('unauthorized');
    case 402:
      return fixed('payment_required');
    case 403:
      return fixed('forbidden');
    case 404:
      return fixed('not_found');
    case 405:
      // Recall answers 405 to DELETE once a scheduled bot has been sent to its call.
      return fixed('not_allowed', operation === 'bot.delete_scheduled' ? 'bot_already_dispatched' : undefined);
    case 409:
      return retriable('conflict', inProgress ? 'idempotency_in_progress' : undefined);
    case 429:
      return retriable('rate_limited');
    case 507:
      return retriable('capacity_exhausted');
    default:
      break;
  }
  if (status >= 400 && status <= 499) return fixed('http_client_error');
  if (status >= 500 && status <= 599) return retriable('http_server_error');
  return new RecallError('malformed_response', { operation, httpStatus: status, code: 'unexpected_status' });
}

function abortError(): Error {
  const error = new Error('recall_timeout');
  error.name = 'AbortError';
  return error;
}

/** `readBody`'s answer when the body went past the byte cap. */
const OVER_LIMIT = Symbol('recall_output_limit');

function isByteStream(value: unknown): value is ReadableStream<Uint8Array> {
  return typeof value === 'object' && value !== null && typeof (value as { getReader?: unknown }).getReader === 'function';
}

function cancelQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.cancel().catch(() => {});
  } catch {
    // A reader that cannot be cancelled is dropped; the request controller aborts the fetch.
  }
}

/**
 * The response body as UTF-8 (a leading byte-order mark dropped, as `Response.text()` does), or
 * `OVER_LIMIT`. With a body stream the cap is enforced WHILE reading (review F6): the stream is
 * cancelled as soon as the running byte count passes `maxBytes`, so a chunked body that declares no
 * length is never buffered past the cap. Without one, `text()` is read and then measured. A chunk
 * that is not bytes, or a failing stream, throws (mapped to `network` by the caller).
 */
async function readBody(response: RecallTransportResponse, maxBytes: number): Promise<string | typeof OVER_LIMIT> {
  const stream = (response as { body?: unknown }).body;
  if (isByteStream(stream)) {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        cancelQuietly(reader);
        throw new Error('recall_body_not_bytes');
      }
      total += value.byteLength;
      if (total > maxBytes) {
        cancelQuietly(reader);
        return OVER_LIMIT;
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
  }
  const raw = await response.text();
  if (typeof raw !== 'string') return '';
  return Buffer.byteLength(raw, 'utf8') > maxBytes ? OVER_LIMIT : raw;
}

// ── Parsed Bot ──────────────────────────────────────────────────────────────

function parseStatusChange(raw: unknown): RecallBotStatusChange | null {
  if (!isPlainObject(raw)) return null;
  const code = raw.code;
  if (typeof code !== 'string' || !STATUS_CODE_RE.test(code)) return null;
  const createdAt = raw.created_at;
  if (!isRecallIsoDateTime(createdAt)) return null;
  const subCode = typeof raw.sub_code === 'string' && STATUS_CODE_RE.test(raw.sub_code) ? raw.sub_code : null;
  return Object.freeze({ code, subCode, createdAt });
}

function parseMetadata(raw: unknown): Readonly<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (entries.length >= RECALL_BOT_MAX_METADATA_ENTRIES) break;
      if (key.length > MAX_METADATA_KEY_LENGTH || !METADATA_KEY_RE.test(key)) continue;
      if (typeof value !== 'string' || value.length > MAX_METADATA_VALUE_LENGTH) continue;
      entries.push([key, value]);
    }
  }
  // fromEntries defines own data properties, so a `__proto__` key stays a plain entry.
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * The closed Bot shape (S01 plan R18), or null when `json` is not a Bot. Keeps `id` (lowercase
 * UUID, required), `join_at` (strict ISO or null), the last 50 well-formed status changes (code and
 * sub-code must be safe identifiers; Recall's free-text `message` is dropped) and up to 16 string
 * metadata entries. Everything else, including `meeting_url`, `recordings`, `recording_config` and
 * `output_media`, is ignored. Exported so S04 can reuse it on webhook payloads.
 */
/**
 * The bot's first recording's mixed video (see `RecallBotMedia`), or null when the answer is not a
 * bot. Strict and closed: only `id`, `recordings[0].started_at` and
 * `recordings[0].media_shortcuts.video_mixed.{status.code, data.download_url}` are read.
 */
export function parseRecallBotMedia(json: unknown): RecallBotMedia | null {
  if (!isPlainObject(json)) return null;
  const id = json.id;
  if (!isRecallBotId(id)) return null;
  const recordings = Array.isArray(json.recordings) ? json.recordings : [];
  const first = recordings.length > 0 && isPlainObject(recordings[0]) ? recordings[0] : null;
  const startedRaw = first?.started_at;
  const recordingStartedAt = typeof startedRaw === 'string' && startedRaw.length <= 40 && Number.isFinite(Date.parse(startedRaw))
    ? new Date(Date.parse(startedRaw)).toISOString() : null;
  const recordingStatusObj = first !== null && isPlainObject(first.status) ? first.status : null;
  const recordingStatus = typeof recordingStatusObj?.code === 'string' && /^[a-z_]{1,40}$/i.test(recordingStatusObj.code)
    ? recordingStatusObj.code.toLowerCase() : null;
  const shortcuts = first !== null && isPlainObject(first.media_shortcuts) ? first.media_shortcuts : null;
  const video = shortcuts !== null && isPlainObject(shortcuts.video_mixed) ? shortcuts.video_mixed : null;
  let mixedVideo: RecallBotMedia['mixedVideo'] = null;
  if (video !== null) {
    const statusObj = isPlainObject(video.status) ? video.status : null;
    const code = typeof statusObj?.code === 'string' && /^[a-z_]{1,40}$/i.test(statusObj.code) ? statusObj.code.toLowerCase() : null;
    const data = isPlainObject(video.data) ? video.data : null;
    const url = data?.download_url;
    mixedVideo = Object.freeze({ status: code, downloadUrl: typeof url === 'string' && isSafeHttpsUrl(url) && url.length <= 4096 ? url : null });
  }
  return Object.freeze({ id: id.toLowerCase(), recordingCount: recordings.length, recordingStartedAt, recordingStatus, mixedVideo });
}

/**
 * M044 A4: the bot's first recording id (`RecallBotRecording`), or null when the answer is not a bot.
 * Strict and closed: only `id` and `recordings[0].id` are read.
 */
export function parseRecallBotRecording(json: unknown): RecallBotRecording | null {
  if (!isPlainObject(json)) return null;
  const id = json.id;
  if (!isRecallBotId(id)) return null;
  const recordings = Array.isArray(json.recordings) ? json.recordings : [];
  const first = recordings.length > 0 && isPlainObject(recordings[0]) ? recordings[0] : null;
  const raw = first?.id;
  return Object.freeze({ id: id.toLowerCase(), recordingId: typeof raw === 'string' && UUID_RE.test(raw) ? raw.toLowerCase() : null });
}

/**
 * M044 A4: the first per-participant video artifact of a `GET /api/v1/video_separate/` page
 * (`RecallVideoSeparate`), or null when the answer is not such a page. Only `results[0].status.code`,
 * `results[0].data.download_url` and `results[0].format` are read.
 */
export function parseRecallVideoSeparateList(json: unknown): RecallVideoSeparate | null {
  if (!isPlainObject(json) || !Array.isArray(json.results)) return null;
  const results = json.results;
  const first = results.length > 0 && isPlainObject(results[0]) ? results[0] : null;
  if (first === null) return Object.freeze({ count: results.length, status: null, downloadUrl: null, format: null });
  const statusObj = isPlainObject(first.status) ? first.status : null;
  const status = typeof statusObj?.code === 'string' && /^[a-z_]{1,40}$/i.test(statusObj.code) ? statusObj.code.toLowerCase() : null;
  const data = isPlainObject(first.data) ? first.data : null;
  const url = data?.download_url;
  const format = first.format === 'mp4' || first.format === 'h264' ? first.format : null;
  return Object.freeze({
    count: results.length,
    status,
    downloadUrl: typeof url === 'string' && isSafeHttpsUrl(url) && url.length <= 4096 ? url : null,
    format,
  });
}

/**
 * M044 A4: Recall's "separate video parts" JSON (the document behind a video_separate artifact's
 * `download_url`): an array of `{ id, participant: { id, name, is_host, platform, extra_data, email },
 * start_timestamp: { absolute, relative }, duration, type, download_url }`. Closed and FAIL-CLOSED:
 * every part must be well formed (a participant id, `webcam` or `screenshare`, an absolute start, a
 * duration and an https link) or the whole document is refused (null), because a dropped part could
 * hide a person who was on camera. Names, emails, platform and extra data are never read. At most
 * RECALL_VIDEO_SEPARATE_MAX_PARTS parts.
 */
export function parseRecallVideoSeparateParts(json: unknown): readonly RecallVideoSeparatePart[] | null {
  if (!Array.isArray(json) || json.length > RECALL_VIDEO_SEPARATE_MAX_PARTS) return null;
  const parts: RecallVideoSeparatePart[] = [];
  for (const entry of json) {
    if (!isPlainObject(entry) || !isPlainObject(entry.participant) || !isPlainObject(entry.start_timestamp)) return null;
    const participantId = entry.participant.id;
    if (typeof participantId !== 'number' || !Number.isSafeInteger(participantId) || participantId < 0 || participantId > MAX_PARTICIPANT_ID) return null;
    const isHost = entry.participant.is_host;
    const type = entry.type;
    if (type !== 'webcam' && type !== 'screenshare') return null;
    const absolute = entry.start_timestamp.absolute;
    const startAbsMs = typeof absolute === 'string' && absolute.length <= 40 ? Date.parse(absolute) : Number.NaN;
    if (!Number.isFinite(startAbsMs) || startAbsMs <= 0) return null;
    const duration = entry.duration;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 || duration > 86_400) return null;
    const url = entry.download_url;
    if (typeof url !== 'string' || !isSafeHttpsUrl(url) || url.length > 4096) return null;
    parts.push(Object.freeze({
      participantId,
      isHost: typeof isHost === 'boolean' ? isHost : null,
      type,
      startAbsMs,
      durationMs: Math.round(duration * 1000),
      url,
    }));
  }
  return Object.freeze(parts);
}

/**
 * M044 A5: the watcher stream a bot's own recording config carries (`RecallBot.watcherStream`), or
 * undefined when the answer has no `recording_config.realtime_endpoints` list.
 */
function parseWatcherStream(config: unknown): { readonly stream: boolean; readonly video: boolean } | undefined {
  if (!isPlainObject(config) || !Array.isArray(config.realtime_endpoints)) return undefined;
  const socket = config.realtime_endpoints.find((endpoint) => isPlainObject(endpoint) && endpoint.type === 'websocket');
  if (socket === undefined) return Object.freeze({ stream: false, video: false });
  const events = isPlainObject(socket) && Array.isArray(socket.events) ? socket.events : [];
  return Object.freeze({ stream: true, video: events.includes('video_separate_h264.data') });
}

export function parseRecallBot(json: unknown): RecallBot | null {
  if (!isPlainObject(json)) return null;
  const id = json.id;
  if (!isRecallBotId(id)) return null;
  const rawChanges = json.status_changes;
  if (!Array.isArray(rawChanges)) return null;
  const kept: RecallBotStatusChange[] = [];
  for (const entry of rawChanges) {
    const change = parseStatusChange(entry);
    if (change) kept.push(change);
  }
  const statusChanges = Object.freeze(kept.slice(-RECALL_BOT_MAX_STATUS_CHANGES));
  const latest = statusChanges.length > 0 ? statusChanges[statusChanges.length - 1] : null;
  const watcherStream = parseWatcherStream(json.recording_config);
  return Object.freeze({
    id,
    joinAt: isRecallIsoDateTime(json.join_at) ? json.join_at : null,
    statusChanges,
    latestStatus: latest ? latest.code : null,
    metadata: parseMetadata(json.metadata),
    ...(watcherStream === undefined ? {} : { watcherStream }),
  });
}

// ── Client ──────────────────────────────────────────────────────────────────

interface PreparedRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: string;
  idempotencyKey?: string;
}

export class RecallClient {
  readonly #authorization: string;
  readonly #baseUrl: string;
  readonly #transport: RecallTransport;
  readonly #logger: RecallClientLogger;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;

  constructor(config: RecallClientConfig) {
    if (!isRecallApiKeyShaped(config?.apiKey)) throw invalid('client_init', 'api_key');
    const baseUrl = normalizeRecallBaseUrl(config.baseUrl ?? RECALL_DEFAULT_BASE_URL);
    if (baseUrl === null) throw invalid('client_init', 'base_url');
    if (config.transport !== undefined && typeof config.transport !== 'function') {
      throw invalid('client_init', 'transport');
    }
    this.#authorization = `Token ${config.apiKey}`;
    this.#baseUrl = baseUrl;
    this.#transport = config.transport ?? defaultTransport;
    this.#logger = config.logger ?? NOOP_LOGGER;
    this.#timeoutMs = boundedInt(config.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
    this.#maxResponseBytes = boundedInt(
      config.maxResponseBytes,
      DEFAULT_MAX_RESPONSE_BYTES,
      MIN_RESPONSE_BYTES,
      MAX_RESPONSE_BYTES_CAP,
    );
  }

  /** `POST /api/v1/bot/` with a REQUIRED Idempotency-Key. Returns the parsed Bot. */
  async createBot(body: RecallCreateBotRequest, opts: RecallCreateBotOptions): Promise<RecallBot> {
    const operation: RecallOperation = 'bot.create';
    return this.#botCall(operation, () => {
      const idempotencyKey = validateIdempotencyKey(operation, opts?.idempotencyKey, true);
      return { method: 'POST', path: BOT_PATH, body: validateCreateBotBody(operation, body), idempotencyKey };
    });
  }

  /** `GET /api/v1/bot/{id}/`. */
  async getBot(id: string): Promise<RecallBot> {
    const operation: RecallOperation = 'bot.get';
    return this.#botCall(operation, () => ({ method: 'GET', path: `${BOT_PATH}${validateBotId(operation, id)}/` }));
  }

  /**
   * `GET /api/v1/bot/{id}/`, read for its FIRST recording's mixed video only (R1 Meet video): its
   * status code and its pre-signed download URL (`parseRecallBotMedia`).
   */
  async getBotMedia(id: string): Promise<RecallBotMedia> {
    const operation: RecallOperation = 'bot.get_media';
    return (await this.#call(operation, true, () => ({ method: 'GET', path: `${BOT_PATH}${validateBotId(operation, id)}/` }),
      parseRecallBotMedia)) as unknown as RecallBotMedia;
  }

  /**
   * `POST /api/v1/bot/{id}/delete_media/` (no body): delete every recording media of the bot at
   * Recall. Irreversible. Recall answers 400 while a recording is still in progress and 409 while a
   * delete is already running (callers read `httpStatus`).
   */
  async deleteBotMedia(id: string): Promise<void> {
    const operation: RecallOperation = 'bot.delete_media';
    await this.#call(operation, false, () => ({ method: 'POST', path: `${BOT_PATH}${validateBotId(operation, id)}/delete_media/` }));
  }

  /**
   * M044 A4: `GET /api/v1/bot/{id}/`, read for its FIRST recording's id only (`parseRecallBotRecording`).
   */
  async getBotRecording(id: string): Promise<RecallBotRecording> {
    const operation: RecallOperation = 'bot.get_recording';
    return (await this.#call(operation, true, () => ({ method: 'GET', path: `${BOT_PATH}${validateBotId(operation, id)}/` }),
      parseRecallBotRecording)) as unknown as RecallBotRecording;
  }

  /**
   * M044 A4: `GET /api/v1/video_separate/?recording_id=<id>`: the recording's per-participant video
   * artifact (`parseRecallVideoSeparateList`). The recording id must be a UUID.
   */
  async listVideoSeparate(recordingId: string): Promise<RecallVideoSeparate> {
    const operation: RecallOperation = 'video_separate.list';
    return (await this.#call(operation, true, () => {
      if (typeof recordingId !== 'string' || !UUID_RE.test(recordingId)) throw invalid(operation, 'recording_id');
      return { method: 'GET', path: `${VIDEO_SEPARATE_PATH}?recording_id=${recordingId.toLowerCase()}` };
    }, parseRecallVideoSeparateList)) as unknown as RecallVideoSeparate;
  }

  /**
   * M044 A4: `POST /api/v1/bot/{id}/pin_participant/` with `{"id": <participant id>}`: pin one
   * participant's video (Recall: it applies to the live `video_separate_h264` stream). Used only behind
   * R1_MEET_PIN_CANDIDATE, which stays off until Recall confirms its effect on Meet in writing.
   */
  async pinParticipant(id: string, participantId: number): Promise<void> {
    const operation: RecallOperation = 'bot.pin_participant';
    await this.#call(operation, false, () => {
      if (typeof participantId !== 'number' || !Number.isSafeInteger(participantId) || participantId < 0 || participantId > MAX_PARTICIPANT_ID) {
        throw invalid(operation, 'participant_id');
      }
      const path = `${BOT_PATH}${validateBotId(operation, id)}/pin_participant/`;
      return { method: 'POST', path, body: serializeBody(operation, { id: participantId }) };
    });
  }

  /**
   * `DELETE /api/v1/bot/{id}/`: unschedule a bot that has not been dispatched. Once it has been
   * sent to its call Recall answers 405, surfaced as `not_allowed/bot_already_dispatched` (use
   * `leaveCall` then).
   */
  async deleteScheduledBot(id: string): Promise<void> {
    const operation: RecallOperation = 'bot.delete_scheduled';
    await this.#call(operation, false, () => ({
      method: 'DELETE',
      path: `${BOT_PATH}${validateBotId(operation, id)}/`,
    }));
  }

  /** `POST /api/v1/bot/{id}/leave_call/` (no body). Irreversible. Returns the parsed Bot. */
  async leaveCall(id: string, opts: RecallMutationOptions = {}): Promise<RecallBot> {
    const operation: RecallOperation = 'bot.leave_call';
    return this.#botCall(operation, () => {
      const path = `${BOT_PATH}${validateBotId(operation, id)}/leave_call/`;
      return { method: 'POST', path, idempotencyKey: validateIdempotencyKey(operation, opts?.idempotencyKey, false) };
    });
  }

  /** `POST /api/v1/bot/{id}/output_media/` with our web page as the bot's camera. */
  async startOutputMedia(
    id: string,
    input: RecallStartOutputMediaInput,
    opts: RecallMutationOptions = {},
  ): Promise<void> {
    const operation: RecallOperation = 'bot.output_media.start';
    await this.#call(operation, false, () => {
      const path = `${BOT_PATH}${validateBotId(operation, id)}/output_media/`;
      const url = input?.cameraWebpageUrl;
      if (!isSafeHttpsUrl(url)) throw invalid(operation, 'output_media_url');
      const body = serializeBody(operation, { camera: { kind: 'webpage', config: { url } } });
      return { method: 'POST', path, body, idempotencyKey: validateIdempotencyKey(operation, opts?.idempotencyKey, false) };
    });
  }

  /** `DELETE /api/v1/bot/{id}/output_media/` with body `{"camera":true}`. */
  async stopOutputMedia(id: string, opts: RecallMutationOptions = {}): Promise<void> {
    const operation: RecallOperation = 'bot.output_media.stop';
    await this.#call(operation, false, () => {
      const path = `${BOT_PATH}${validateBotId(operation, id)}/output_media/`;
      const body = serializeBody(operation, { camera: true });
      return { method: 'DELETE', path, body, idempotencyKey: validateIdempotencyKey(operation, opts?.idempotencyKey, false) };
    });
  }

  async #botCall(operation: RecallOperation, prepare: () => PreparedRequest): Promise<RecallBot> {
    return (await this.#call(operation, true, prepare)) as RecallBot;
  }

  /** Validate, send ONCE, map. Returns the parsed Bot when `expectBot`, else undefined. */
  async #call(
    operation: RecallOperation,
    expectBot: boolean,
    prepare: () => PreparedRequest,
    parseOther?: (json: unknown) => unknown,
  ): Promise<RecallBot | undefined> {
    const started = Date.now();
    let prepared: PreparedRequest;
    try {
      prepared = prepare();
    } catch (error) {
      const refusal = error instanceof RecallError ? error : invalid(operation, 'invalid_request');
      this.#log(operation, 'failure', started, refusal.category);
      throw refusal;
    }
    try {
      const result = await this.#send(operation, prepared, expectBot, parseOther);
      this.#log(operation, 'success', started, undefined, result.status);
      return result.bot;
    } catch (error) {
      // #send only throws RecallError; anything else is a bug and is reported as a network failure
      // without its (possibly sensitive) message.
      const failure =
        error instanceof RecallError
          ? error
          : new RecallError('network', { operation, retriable: true, retryAfterMs: RECALL_DEFAULT_RETRY_AFTER_MS.network });
      this.#log(operation, 'failure', started, failure.category, failure.httpStatus ?? undefined);
      throw failure;
    }
  }

  async #send(
    operation: RecallOperation,
    prepared: PreparedRequest,
    expectBot: boolean,
    parseOther?: (json: unknown) => unknown,
  ): Promise<{ status: number; bot: RecallBot | undefined }> {
    const headers: Record<string, string> = { authorization: this.#authorization, accept: 'application/json' };
    if (prepared.body !== undefined) headers['content-type'] = 'application/json';
    if (prepared.idempotencyKey !== undefined) headers['idempotency-key'] = prepared.idempotencyKey;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Raced against the transport and the body read, so a transport that ignores the abort signal
    // still cannot hold the caller past the deadline.
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(abortError());
      }, this.#timeoutMs);
    });
    deadline.catch(() => {});

    const transportFailure = (): RecallError => {
      const category = controller.signal.aborted ? 'timeout' : 'network';
      return new RecallError(category, {
        operation,
        retriable: true,
        retryAfterMs: RECALL_DEFAULT_RETRY_AFTER_MS[category],
      });
    };

    try {
      let response: RecallTransportResponse;
      try {
        const request: RecallTransportRequest = {
          url: this.#baseUrl + prepared.path,
          method: prepared.method,
          headers,
          signal: controller.signal,
        };
        if (prepared.body !== undefined) request.body = prepared.body;
        response = await Promise.race([this.#transport(request), deadline]);
      } catch {
        throw transportFailure();
      }
      const status = typeof response?.status === 'number' ? response.status : 0;

      const declared = safeHeader(response, 'content-length');
      if (declared !== null && /^\d{1,15}$/.test(declared.trim()) && Number(declared.trim()) > this.#maxResponseBytes) {
        controller.abort();
        throw new RecallError('output_limit', { operation, httpStatus: status });
      }
      let body: string | typeof OVER_LIMIT;
      try {
        body = await Promise.race([readBody(response, this.#maxResponseBytes), deadline]);
      } catch {
        throw transportFailure();
      }
      if (body === OVER_LIMIT) {
        controller.abort();
        throw new RecallError('output_limit', { operation, httpStatus: status });
      }
      const raw = body;

      if (status < 200 || status > 299) throw statusError(operation, prepared, response, raw);
      if (!expectBot) return { status, bot: undefined };

      const parsed = parseJson(raw);
      if (parsed === undefined) {
        throw new RecallError('malformed_response', { operation, httpStatus: status, code: 'invalid_json' });
      }
      if (parseOther !== undefined) {
        const other = parseOther(parsed);
        if (other === null) throw new RecallError('malformed_response', { operation, httpStatus: status, code: 'invalid_bot' });
        return { status, bot: other as RecallBot };
      }
      const bot = parseRecallBot(parsed);
      if (bot === null) {
        throw new RecallError('malformed_response', { operation, httpStatus: status, code: 'invalid_bot' });
      }
      return { status, bot };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #log(
    operation: RecallOperation,
    outcome: 'success' | 'failure',
    startedAt: number,
    category?: RecallErrorCategory,
    httpStatus?: number,
  ): void {
    const record: RecallLogRecord = { operation, outcome, durationMs: Math.max(0, Date.now() - startedAt) };
    if (category !== undefined) record.category = category;
    if (httpStatus !== undefined) record.httpStatus = httpStatus;
    try {
      this.#logger.event(record);
    } catch {
      // Logging must never break a request.
    }
  }
}

/** Factory, mirroring `createAshbyClient`. */
export function createRecallClient(config: RecallClientConfig): RecallClient {
  return new RecallClient(config);
}
