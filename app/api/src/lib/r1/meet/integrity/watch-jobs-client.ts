/**
 * The API's client for the integrity watcher's JOB routes (M044 A4; contracts 4.4, 4.5 and 4.6):
 *
 *   POST /v1/compose              start a candidate-only composite (multi-person calls)
 *   GET  /v1/compose/<job_id>     its status and, when done, the file's facts and the part etags
 *   POST /v1/postcall             start the after-call pass (R1_MEET_INTEGRITY_POSTCALL)
 *   GET  /v1/postcall/<job_id>    its status, coverage and the measured file offset
 *   POST /v1/capture/delete       drop the temporary capture of a booking (idempotent)
 *   GET  /v1/capture/<booking>    whether THIS machine holds the booking's capture (contracts 1.5 R23)
 *
 * Base `R1_WATCH_URL` (https only; unset = every call answers `unconfigured`), bearer
 * `R1_WATCH_INBOUND_SECRET` (32+ characters, else `unconfigured`), and an optional
 * `fly-force-instance-id: <machine>` to reach one machine: a machine id is sent only when it is a plain
 * Fly id and, when `R1_WATCH_MACHINE_IDS` is set, one of its ids (otherwise it is dropped and Fly's
 * proxy picks a machine).
 *
 * The wake and ready routes (contracts 4.2) live in `watch-client.ts` (task A3). The few lines that
 * build the base URL and the headers are duplicated here on purpose (marked DUPLICATED) so the two
 * files can be merged into one without either depending on the other.
 *
 * SECRET-CLASS. The bearer, every presigned URL in a request (audio, video, part PUTs, Recall part
 * links) and the multipart upload id never leave this module except in the request body: nothing is
 * logged here, and errors are closed words only (never a URL, a body or an id). Redirects are never
 * followed (`redirect: 'manual'`; a 3xx is the closed error `redirect`). Answers are read up to 64 KiB
 * and validated strictly; anything else is `malformed`.
 */

export const R1_WATCH_SECRET_MIN_LENGTH = 32;
export const R1_WATCH_JOB_TIMEOUT_MS = 10_000;
export const R1_WATCH_MAX_ANSWER_BYTES = 64 * 1024;

/** The closed failure words of a watcher call. */
export type R1WatchJobError =
  | 'unconfigured'
  | 'unreachable'
  | 'timeout'
  | 'redirect'
  | 'not_found'
  | 'http_4xx'
  | 'http_5xx'
  | 'malformed';

export type R1WatchAnswer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: R1WatchJobError };

export type R1WatchJobStatus = 'queued' | 'running' | 'done' | 'failed';

/** One Recall per-participant part handed to the watcher (contracts 4.5 `fallback_parts`). */
export interface R1WatchPart {
  readonly participant_id: number;
  readonly type: 'webcam' | 'screenshare';
  readonly start_abs_ms: number;
  readonly duration_ms: number;
  readonly url: string;
}

export interface R1ComposeRequest {
  readonly job_id: string;
  readonly booking_id: string;
  readonly session_id: string;
  readonly audio_url: string;
  /** R22: the absolute time of the worker audio's first sample (the recording row). */
  readonly audio_started_at_ms: number;
  readonly upload: { readonly upload_id: string; readonly part_urls: readonly string[]; readonly part_bytes: number };
  readonly fallback_parts: readonly R1WatchPart[];
  /** R22: only the calibration constant (0 by default). */
  readonly av_offset_ms: number;
}

export interface R1ComposeStatus {
  readonly status: R1WatchJobStatus;
  readonly error: string | null;
  /** Present when `status` is `done`. */
  readonly result: {
    readonly content: 'composite_source' | 'composite_360';
    readonly bytes: number;
    readonly sha256: string;
    readonly durationMs: number;
    readonly width: number;
    readonly height: number;
    readonly parts: readonly { readonly n: number; readonly etag: string }[];
  } | null;
}

export interface R1PostcallRequest {
  readonly job_id: string;
  readonly booking_id: string;
  readonly session_id: string;
  readonly round_id: string;
  readonly recording_started_at: string;
  readonly video_url: string | null;
  /** R19: at least one of `video_url` and `audio_url` is non-null. */
  readonly audio_url: string | null;
  /** R19: the absolute time of the worker audio's first sample. */
  readonly audio_started_at_ms: number;
  readonly rules: Readonly<Record<string, unknown>>;
  /** R19: null when `video_url` is already candidate-only (or null for a speaker-source call). */
  readonly candidate_only_inputs: null | { readonly capture: boolean; readonly parts: readonly R1WatchPart[] };
}

export interface R1PostcallStatus {
  readonly status: R1WatchJobStatus;
  readonly error: string | null;
  /** Present when `status` is `done`. */
  readonly result: {
    readonly coverage: { readonly videoS: number; readonly audioS: number; readonly eyesSmallFrames: number };
    readonly offsetFileMs: number;
    readonly offsetFileConfidence: 'good' | 'low' | 'none';
    /** R20. */
    readonly offsetAudioMs: number;
    readonly offsetAudioConfidence: 'good' | 'low' | 'none';
    readonly source: 'file' | 'candidate_inputs' | 'audio_only';
  } | null;
}

/** Contracts 1.5 R23: what one machine says about a booking's capture. */
export interface R1CaptureStatus {
  readonly held: boolean;
  readonly live: boolean;
  readonly webcamS: number;
  readonly shareS: number;
  readonly complete: boolean;
  /** The answering machine's id (a plain Fly id), or null when it did not give a usable one. */
  readonly machine: string | null;
}

export interface R1WatchJobsClient {
  /** True when the base URL and the bearer are configured (nothing is sent otherwise). */
  configured(): boolean;
  startCompose(body: R1ComposeRequest, machineId: string | null): Promise<R1WatchAnswer<null>>;
  composeStatus(jobId: string, machineId: string | null): Promise<R1WatchAnswer<R1ComposeStatus>>;
  startPostcall(body: R1PostcallRequest, machineId: string | null): Promise<R1WatchAnswer<null>>;
  postcallStatus(jobId: string, machineId: string | null): Promise<R1WatchAnswer<R1PostcallStatus>>;
  deleteCapture(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<null>>;
  captureStatus(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<R1CaptureStatus>>;
}

export type R1WatchFetch = (url: string, init: {
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly redirect: 'manual';
  readonly signal: AbortSignal;
}) => Promise<{ readonly status: number; text(): Promise<string> }>;

export interface R1WatchJobsClientDeps {
  readonly env?: () => NodeJS.ProcessEnv;
  /** Test seam; production is the global fetch. */
  readonly fetch?: R1WatchFetch;
  readonly timeoutMs?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MACHINE_ID = /^[0-9a-z]{1,32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CLOSED_WORD = /^[a-z0-9_]{1,64}$/;
const STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'done', 'failed']);

// ── DUPLICATED from watch-client.ts (task A3): base URL and headers ───────────────────────────────

/** `R1_WATCH_URL` as an https origin plus path without a trailing slash, or null. Never throws. */
export function r1WatchBaseUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.R1_WATCH_URL;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** The machine id to force, or null (unknown shape, or not one of R1_WATCH_MACHINE_IDS when set). */
export function r1WatchMachine(env: NodeJS.ProcessEnv, machineId: string | null): string | null {
  if (machineId === null || !MACHINE_ID.test(machineId)) return null;
  const listed = env.R1_WATCH_MACHINE_IDS;
  if (typeof listed !== 'string' || listed.trim() === '') return machineId;
  const ids = listed.split(',').map((id) => id.trim().toLowerCase()).filter((id) => id !== '');
  return ids.includes(machineId) ? machineId : null;
}

function headersFor(secret: string, machineId: string | null, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${secret}`, accept: 'application/json' };
  if (json) headers['content-type'] = 'application/json';
  if (machineId !== null) headers['fly-force-instance-id'] = machineId;
  return headers;
}

// ── end of DUPLICATED ────────────────────────────────────────────────────────────────────────────

const int = (value: unknown, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function statusAndError(json: Record<string, unknown>): { status: R1WatchJobStatus; error: string | null } | null {
  if (typeof json.status !== 'string' || !STATUSES.has(json.status)) return null;
  const error = json.error;
  if (error !== null && error !== undefined && (typeof error !== 'string' || !CLOSED_WORD.test(error))) return null;
  return { status: json.status as R1WatchJobStatus, error: typeof error === 'string' ? error : null };
}

/** Contracts 4.5 GET: strict; the facts are read only for `done`. */
export function parseR1ComposeStatus(json: unknown): R1ComposeStatus | null {
  if (!isObject(json)) return null;
  const head = statusAndError(json);
  if (head === null) return null;
  if (head.status !== 'done') return Object.freeze({ ...head, result: null });
  const content = json.content;
  if (content !== 'composite_source' && content !== 'composite_360') return null;
  const bytes = int(json.bytes, 1, 2 * 1024 * 1024 * 1024);
  const sha256 = typeof json.sha256 === 'string' && SHA256.test(json.sha256) ? json.sha256 : null;
  const durationMs = int(json.duration_ms, 0, 86_400_000);
  const width = int(json.width, 16, 8192);
  const height = int(json.height, 16, 8192);
  if (bytes === null || sha256 === null || durationMs === null || width === null || height === null) return null;
  if (!Array.isArray(json.parts) || json.parts.length === 0 || json.parts.length > 10_000) return null;
  const parts: { n: number; etag: string }[] = [];
  for (const [index, part] of json.parts.entries()) {
    if (!isObject(part)) return null;
    const n = int(part.n, 1, 10_000);
    const etag = part.etag;
    // Parts are listed in order, numbered 1..N without a gap.
    if (n !== index + 1 || typeof etag !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(etag)) return null;
    parts.push(Object.freeze({ n, etag }));
  }
  return Object.freeze({ ...head, result: Object.freeze({ content, bytes, sha256, durationMs, width, height, parts: Object.freeze(parts) }) });
}

/** Contracts 4.4 GET: strict; the coverage and the offset are read only for `done`. */
export function parseR1PostcallStatus(json: unknown): R1PostcallStatus | null {
  if (!isObject(json)) return null;
  const head = statusAndError(json);
  if (head === null) return null;
  if (head.status !== 'done') return Object.freeze({ ...head, result: null });
  const coverage = json.coverage;
  if (!isObject(coverage)) return null;
  const videoS = int(coverage.video_s, 0, 86_400);
  const audioS = int(coverage.audio_s, 0, 86_400);
  const eyesSmallFrames = int(coverage.eyes_small_frames, 0, 2_000_000_000);
  const offsetFileMs = int(json.offset_file_ms, -86_400_000, 86_400_000);
  const confidence = json.offset_file_confidence;
  const offsetAudioMs = int(json.offset_audio_ms, -86_400_000, 86_400_000);
  const audioConfidence = json.offset_audio_confidence;
  const source = json.source;
  if (videoS === null || audioS === null || eyesSmallFrames === null || offsetFileMs === null || offsetAudioMs === null) return null;
  if (confidence !== 'good' && confidence !== 'low' && confidence !== 'none') return null;
  if (audioConfidence !== 'good' && audioConfidence !== 'low' && audioConfidence !== 'none') return null;
  if (source !== 'file' && source !== 'candidate_inputs' && source !== 'audio_only') return null;
  return Object.freeze({
    ...head,
    result: Object.freeze({
      coverage: Object.freeze({ videoS, audioS, eyesSmallFrames }), offsetFileMs, offsetFileConfidence: confidence,
      offsetAudioMs, offsetAudioConfidence: audioConfidence, source,
    }),
  });
}

/** Contracts 1.5 R23: strict. */
export function parseR1CaptureStatus(json: unknown): R1CaptureStatus | null {
  if (!isObject(json)) return null;
  const { held, live, complete } = json;
  const webcamS = int(json.webcam_s, 0, 86_400);
  const shareS = int(json.share_s, 0, 86_400);
  if (typeof held !== 'boolean' || typeof live !== 'boolean' || typeof complete !== 'boolean' || webcamS === null || shareS === null) return null;
  const machine = typeof json.machine === 'string' && MACHINE_ID.test(json.machine) ? json.machine : null;
  return Object.freeze({ held, live, webcamS, shareS, complete, machine });
}

export function createR1WatchJobsClient(deps: R1WatchJobsClientDeps = {}): R1WatchJobsClient {
  const env = deps.env ?? ((): NodeJS.ProcessEnv => process.env);
  const doFetch: R1WatchFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = deps.timeoutMs ?? R1_WATCH_JOB_TIMEOUT_MS;

  function config(): { base: string; secret: string } | null {
    const current = env();
    const base = r1WatchBaseUrl(current);
    const secret = current.R1_WATCH_INBOUND_SECRET;
    if (base === null || typeof secret !== 'string' || secret.length < R1_WATCH_SECRET_MIN_LENGTH) return null;
    return { base, secret };
  }

  /** One call: the closed answer, the JSON body for a 2xx (or null when there is none). */
  async function call(method: 'GET' | 'POST', path: string, body: unknown, machineId: string | null): Promise<R1WatchAnswer<unknown>> {
    const configured = config();
    if (configured === null) return { ok: false, error: 'unconfigured' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init = {
        method,
        headers: headersFor(configured.secret, r1WatchMachine(env(), machineId), body !== undefined),
        redirect: 'manual' as const,
        signal: controller.signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      };
      let response: Awaited<ReturnType<R1WatchFetch>>;
      try {
        response = await doFetch(`${configured.base}${path}`, init);
      } catch {
        return { ok: false, error: controller.signal.aborted ? 'timeout' : 'unreachable' };
      }
      const status = typeof response.status === 'number' ? response.status : 0;
      if (status >= 300 && status < 400) return { ok: false, error: 'redirect' };
      if (status === 404) return { ok: false, error: 'not_found' };
      if (status >= 400 && status < 500) return { ok: false, error: 'http_4xx' };
      if (status < 200 || status >= 300) return { ok: false, error: 'http_5xx' };
      let text: string;
      try {
        text = await response.text();
      } catch {
        return { ok: false, error: controller.signal.aborted ? 'timeout' : 'unreachable' };
      }
      if (Buffer.byteLength(text, 'utf8') > R1_WATCH_MAX_ANSWER_BYTES) return { ok: false, error: 'malformed' };
      if (text.trim() === '') return { ok: true, value: null };
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch {
        return { ok: false, error: 'malformed' };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function status<T>(kind: 'compose' | 'postcall', jobId: string, machineId: string | null, parse: (json: unknown) => T | null): Promise<R1WatchAnswer<T>> {
    if (!UUID.test(jobId)) return { ok: false, error: 'malformed' };
    const answer = await call('GET', `/v1/${kind}/${jobId}`, undefined, machineId);
    if (!answer.ok) return answer;
    const parsed = parse(answer.value);
    return parsed === null ? { ok: false, error: 'malformed' } : { ok: true, value: parsed };
  }

  async function start(path: string, body: unknown, machineId: string | null): Promise<R1WatchAnswer<null>> {
    const answer = await call('POST', path, body, machineId);
    return answer.ok ? { ok: true, value: null } : answer;
  }

  return Object.freeze({
    configured: () => config() !== null,
    startCompose: (body: R1ComposeRequest, machineId: string | null) => start('/v1/compose', body, machineId),
    composeStatus: (jobId: string, machineId: string | null) => status('compose', jobId, machineId, parseR1ComposeStatus),
    startPostcall: (body: R1PostcallRequest, machineId: string | null) => start('/v1/postcall', body, machineId),
    postcallStatus: (jobId: string, machineId: string | null) => status('postcall', jobId, machineId, parseR1PostcallStatus),
    async deleteCapture(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<null>> {
      if (!UUID.test(bookingId)) return { ok: false, error: 'malformed' };
      const answer = await call('POST', '/v1/capture/delete', { booking_id: bookingId }, machineId);
      if (!answer.ok) return answer;
      const value = answer.value;
      return isObject(value) && value.deleted === true ? { ok: true, value: null } : { ok: false, error: 'malformed' };
    },
    async captureStatus(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<R1CaptureStatus>> {
      if (!UUID.test(bookingId)) return { ok: false, error: 'malformed' };
      const answer = await call('GET', `/v1/capture/${bookingId}`, undefined, machineId);
      if (!answer.ok) return answer;
      const parsed = parseR1CaptureStatus(answer.value);
      return parsed === null ? { ok: false, error: 'malformed' } : { ok: true, value: parsed };
    },
  });
}
