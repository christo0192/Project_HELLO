/**
 * The API's side of the integrity watcher app (M044 S03 and A4; contracts 2 and 4): its three settings
 * and ONE typed client of its inbound routes. Reading the settings is pure (the environment given) and
 * never throws; the clients perform I/O only when a method is called.
 *
 * SETTINGS (Fly secrets or plain settings on the API; names only, values never logged):
 *   `R1_WATCH_URL`            the watcher's base URL: https only, a host (a port is allowed), no
 *                             credentials, no path beyond `/`, no query, no fragment, printable ASCII,
 *                             at most 2048 characters. Unset or blank = integrity cannot be enabled for
 *                             a bot body (`unset`) and no watcher job is ever sent; anything else that is
 *                             not such a URL = `invalid` (the bot request raises one closed alert
 *                             `r1_watch_url_invalid`). The bot request derives the websocket from it:
 *                             `wss://<host>/v1/recall/<booking>/`.
 *   `R1_WATCH_MACHINE_IDS`    a comma list of the watcher's Fly machine ids (each 6..32 lower-case
 *                             letters or digits, at most 16, duplicates dropped). Unset or blank = no
 *                             ids: the base URL is called once and Fly's proxy picks a machine. Any
 *                             malformed entry makes the whole list invalid (never a partial list) and
 *                             the client unconfigured: the pre-wake records `failed`/`not_configured`
 *                             and no watcher job is sent. {@link r1WatchMachineTargets} is the one
 *                             reading of the list used by the pre-wake and the recording lane.
 *   `R1_WATCH_INBOUND_SECRET` the bearer of every call to the watcher (except `/healthz` and the
 *                             websocket). Trimmed (a value pasted with a trailing newline still
 *                             works); then at least 32 printable ASCII characters with no space or
 *                             control character inside (review 552 N2), else not configured. Unset or
 *                             blank is silent; a value that is set but bad is `secret_invalid`, with ONE
 *                             closed alert {@link R1_WATCH_SECRET_INVALID} (the pre-wake per run, the
 *                             jobs client once per bad spell). The value is never logged.
 *
 * THE TRANSPORT. Every call to the watcher goes through one private helper: the bearer, the optional
 * `fly-force-instance-id: <machine id>` (contracts 4), a timeout per call, never following a redirect
 * (`redirect: 'manual'`; any 3xx is the closed error `redirect`), and an answer read up to
 * {@link R1_WATCH_MAX_ANSWER_BYTES}. It never throws for a network, HTTP or body failure.
 *   - {@link createR1WatchClient} (S03): `POST /v1/wake` and `GET /v1/ready` (4.2), for the pre-wake.
 *   - {@link createR1WatchJobsClient} (A4): the job routes (4.4, 4.5, 4.6, 1.5 R23), for the
 *     recording lane: it reads the settings at each call, answers `unconfigured` (sending nothing)
 *     while they are incomplete, and sends a machine id only when it is a plain Fly id and, when
 *     `R1_WATCH_MACHINE_IDS` is set, one of its ids (otherwise Fly's proxy picks a machine).
 *
 * SECRET-CLASS. The bearer, every presigned URL in a request (audio, video, part PUTs, Recall part
 * links) and the multipart upload id never leave this module except in the request header or body:
 * nothing is logged here, and failures are closed words only (never a URL, a body or an id).
 */

export const R1_WATCH_URL_INVALID = 'r1_watch_url_invalid';
export const R1_WATCH_SECRET_MIN_LENGTH = 32;
/** Review 552 N2: the one closed alert of a bearer that is set but unusable. */
export const R1_WATCH_SECRET_INVALID = 'r1_watch_secret_invalid';
/** Printable ASCII only: no space, no control character (a CR or LF would break the header). */
const SECRET_SHAPE = /^[\x21-\x7e]+$/;
export const R1_WATCH_MAX_MACHINES = 16;
/** One call to the watcher never waits longer than this. */
export const R1_WATCH_CALL_TIMEOUT_MS = 5_000;
const MAX_URL_LENGTH = 2048;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const MACHINE_ID = /^[0-9a-z]{6,32}$/;
const BOOKING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ── Settings ────────────────────────────────────────────────────────────────

export type R1WatchUrl =
  | { readonly ok: true; readonly httpsBase: string; readonly wssBase: string }
  | { readonly ok: false; readonly reason: 'unset' | 'invalid' };

/** `R1_WATCH_URL` (see the header). Never throws. */
export function parseR1WatchUrl(raw: unknown): R1WatchUrl {
  if (raw === undefined || raw === null) return Object.freeze({ ok: false, reason: 'unset' });
  if (typeof raw !== 'string') return Object.freeze({ ok: false, reason: 'invalid' });
  const value = raw.trim();
  if (value === '') return Object.freeze({ ok: false, reason: 'unset' });
  if (value.length > MAX_URL_LENGTH || !PRINTABLE_ASCII.test(value) || value.includes('?') || value.includes('#')) {
    return Object.freeze({ ok: false, reason: 'invalid' });
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return Object.freeze({ ok: false, reason: 'invalid' });
  }
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== ''
      || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return Object.freeze({ ok: false, reason: 'invalid' });
  }
  return Object.freeze({ ok: true, httpsBase: `https://${url.host}`, wssBase: `wss://${url.host}` });
}

/** The websocket Recall connects to for one booking (contracts 4.3; Recall needs the trailing slash). */
export function r1WatchSocketUrl(wssBase: string, bookingId: string): string {
  if (!BOOKING_ID.test(bookingId)) throw new TypeError('r1_watch_invalid_booking_id');
  return `${wssBase}/v1/recall/${bookingId}/`;
}

export type R1WatchMachines = { readonly ok: true; readonly ids: readonly string[] } | { readonly ok: false };

/** `R1_WATCH_MACHINE_IDS` (see the header). Never throws. */
export function parseR1WatchMachineIds(raw: unknown): R1WatchMachines {
  if (raw === undefined || raw === null) return Object.freeze({ ok: true, ids: Object.freeze([]) });
  if (typeof raw !== 'string') return Object.freeze({ ok: false });
  if (raw.trim() === '') return Object.freeze({ ok: true, ids: Object.freeze([]) });
  const ids: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!MACHINE_ID.test(id)) return Object.freeze({ ok: false });
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > R1_WATCH_MAX_MACHINES) return Object.freeze({ ok: false });
  return Object.freeze({ ok: true, ids: Object.freeze(ids) });
}

export interface R1WatchConfig {
  readonly httpsBase: string;
  readonly secret: string;
  /** Empty = call the base URL once (Fly's proxy picks a machine). */
  readonly machineIds: readonly string[];
}

export type R1WatchConfigResult =
  | { readonly ok: true; readonly config: R1WatchConfig }
  | { readonly ok: false; readonly reason: 'url_unset' | 'url_invalid' | 'secret' | 'secret_invalid' | 'machines' };

/** The client's configuration from the environment, or the first thing missing. Never throws. */
export function r1WatchConfig(source: NodeJS.ProcessEnv | undefined): R1WatchConfigResult {
  let env: NodeJS.ProcessEnv;
  try {
    env = source ?? {};
  } catch {
    env = {};
  }
  const url = parseR1WatchUrl(safeRead(env, 'R1_WATCH_URL'));
  if (!url.ok) return Object.freeze({ ok: false, reason: url.reason === 'unset' ? 'url_unset' : 'url_invalid' });
  const raw = safeRead(env, 'R1_WATCH_INBOUND_SECRET');
  const secret = typeof raw === 'string' ? raw.trim() : null;
  if (raw === undefined || raw === null || secret === '') return Object.freeze({ ok: false, reason: 'secret' });
  if (secret === null || secret.length < R1_WATCH_SECRET_MIN_LENGTH || !SECRET_SHAPE.test(secret)) {
    return Object.freeze({ ok: false, reason: 'secret_invalid' });
  }
  const machines = parseR1WatchMachineIds(safeRead(env, 'R1_WATCH_MACHINE_IDS'));
  if (!machines.ok) return Object.freeze({ ok: false, reason: 'machines' });
  return Object.freeze({ ok: true, config: Object.freeze({ httpsBase: url.httpsBase, secret, machineIds: machines.ids }) });
}

function safeRead(env: NodeJS.ProcessEnv, name: string): unknown {
  try {
    return env[name];
  } catch {
    return undefined;
  }
}

/**
 * The machines to address one by one (the pre-wake wakes each; the recording lane asks each who holds
 * a capture and deletes the capture on each): every listed id, or `[null]` (the base URL once, Fly's
 * proxy picks a machine) when none are listed.
 */
export function r1WatchMachineTargets(config: R1WatchConfig): readonly (string | null)[] {
  return config.machineIds.length > 0 ? config.machineIds : [null];
}

// ── The transport (one place for headers, timeouts, redirects and the answer bound) ──────────────

/** One call never reads more of an answer than this (a larger answer is `malformed`). */
export const R1_WATCH_MAX_ANSWER_BYTES = 64 * 1024;

/** The part of `fetch` the clients use (production: the global fetch). */
export type R1WatchFetch = (
  url: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'manual';
    readonly signal: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  /** The answer as a stream (the global fetch): read in chunks up to the bound (review 552 N3). */
  readonly body?: ReadableStream<Uint8Array> | null;
  /** Used only when there is no stream (a test double). */
  text(): Promise<string>;
}>;

/**
 * The answer's text, read chunk by chunk and given up (the stream cancelled) as soon as it passes
 * {@link R1_WATCH_MAX_ANSWER_BYTES}, so an endless or huge answer is never buffered whole. Throws when
 * the read fails.
 */
async function readBounded(response: Awaited<ReturnType<R1WatchFetch>>): Promise<string | 'too_big'> {
  const stream = response.body;
  if (stream === undefined || stream === null || typeof stream.getReader !== 'function') {
    const text = await response.text();
    if (typeof text !== 'string') return 'too_big';
    return Buffer.byteLength(text, 'utf8') > R1_WATCH_MAX_ANSWER_BYTES ? 'too_big' : text;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) continue;
    total += value.byteLength;
    if (total > R1_WATCH_MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      return 'too_big';
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * What one call came to: a status with its JSON body (`body` is null for an empty body or a non-2xx
 * answer, whose body is never read; `bodyOk` is false for an answer over the bound or not JSON), or a
 * closed failure word.
 */
type Reply =
  | { readonly status: number; readonly body: unknown; readonly bodyOk: boolean }
  | { readonly failed: 'unreachable' | 'timeout' | 'redirect' };

interface Transport {
  call(method: 'GET' | 'POST', path: string, machineId: string | null, body?: unknown): Promise<Reply>;
}

function createTransport(config: R1WatchConfig, doFetch: R1WatchFetch, timeoutMs: number): Transport {
  return {
    async call(method, path, machineId, body) {
      if (machineId !== null && !MACHINE_ID.test(machineId)) return { failed: 'unreachable' };
      const headers: Record<string, string> = { authorization: `Bearer ${config.secret}`, accept: 'application/json' };
      if (machineId !== null) headers['fly-force-instance-id'] = machineId;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const signal = AbortSignal.timeout(timeoutMs);
      const lost = (): Reply => ({ failed: signal.aborted ? 'timeout' : 'unreachable' });
      let response: Awaited<ReturnType<R1WatchFetch>>;
      try {
        response = await doFetch(`${config.httpsBase}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'manual',
          signal,
        });
      } catch {
        return lost();
      }
      const status = typeof response.status === 'number' ? response.status : 0;
      if (status >= 300 && status <= 399) return { failed: 'redirect' };
      if (status < 200 || status > 299) return { status, body: null, bodyOk: true };
      let text: string | 'too_big';
      try {
        text = await readBounded(response);
      } catch {
        return lost();
      }
      if (text === 'too_big') return { status, body: null, bodyOk: false };
      if (text.trim() === '') return { status, body: null, bodyOk: true };
      try {
        return { status, body: JSON.parse(text) as unknown, bodyOk: true };
      } catch {
        return { status, body: null, bodyOk: false };
      }
    },
  };
}

const defaultFetch: R1WatchFetch = (url, init) => fetch(url, init as RequestInit);

// ── The pre-wake client (S03; contracts 4.2) ─────────────────────────────────────────────────────

/** `POST /v1/wake` (4.2): `waking` on 202 (or 200), `refused` on 401/403, else `unreachable`. */
export type R1WatchWakeAnswer = 'waking' | 'refused' | 'unreachable';

/**
 * `GET /v1/ready` (4.2): `ready` only for 200 `{"ready": true}` from the machine asked for (when one
 * was named, the answer's `machine` must be that id); `not_ready` for a 200 that says otherwise, or a
 * 503 while models load; `refused` on 401/403; else `unreachable`.
 */
export type R1WatchReadyAnswer = 'ready' | 'not_ready' | 'refused' | 'unreachable';

export interface R1WatchClient {
  wake(machineId: string | null): Promise<R1WatchWakeAnswer>;
  ready(machineId: string | null): Promise<R1WatchReadyAnswer>;
}

export interface R1WatchClientDeps {
  readonly fetch?: R1WatchFetch;
  readonly timeoutMs?: number;
}

export function createR1WatchClient(config: R1WatchConfig, deps: R1WatchClientDeps = {}): R1WatchClient {
  const transport = createTransport(config, deps.fetch ?? defaultFetch, deps.timeoutMs ?? R1_WATCH_CALL_TIMEOUT_MS);

  return Object.freeze({
    async wake(machineId: string | null): Promise<R1WatchWakeAnswer> {
      const reply = await transport.call('POST', '/v1/wake', machineId, {});
      if ('failed' in reply) return 'unreachable';
      if (reply.status === 202 || reply.status === 200) return 'waking';
      if (reply.status === 401 || reply.status === 403) return 'refused';
      return 'unreachable';
    },

    async ready(machineId: string | null): Promise<R1WatchReadyAnswer> {
      const reply = await transport.call('GET', '/v1/ready', machineId);
      if ('failed' in reply) return 'unreachable';
      if (reply.status === 401 || reply.status === 403) return 'refused';
      if (reply.status === 503) return 'not_ready';
      if (reply.status !== 200) return 'unreachable';
      const body = reply.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'not_ready';
      const answer = body as Record<string, unknown>;
      if (answer.ready !== true) return 'not_ready';
      // Fly's proxy honours the header; an answer from another machine is not this machine's readiness.
      if (machineId !== null && answer.machine !== machineId) return 'not_ready';
      return 'ready';
    },
  });
}

// ── The job client (A4; contracts 4.4, 4.5, 4.6 and 1.5 R19 to R23) ─────────────────────────────

export const R1_WATCH_JOB_TIMEOUT_MS = 10_000;

/** The closed failure words of a watcher job call. */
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
  /** True when the base URL, the bearer and the machine list are configured (nothing is sent otherwise). */
  configured(): boolean;
  /** The machines to address one by one ({@link r1WatchMachineTargets}); [] while unconfigured. */
  machines(): readonly (string | null)[];
  startCompose(body: R1ComposeRequest, machineId: string | null): Promise<R1WatchAnswer<null>>;
  composeStatus(jobId: string, machineId: string | null): Promise<R1WatchAnswer<R1ComposeStatus>>;
  startPostcall(body: R1PostcallRequest, machineId: string | null): Promise<R1WatchAnswer<null>>;
  postcallStatus(jobId: string, machineId: string | null): Promise<R1WatchAnswer<R1PostcallStatus>>;
  deleteCapture(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<null>>;
  captureStatus(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<R1CaptureStatus>>;
}

export interface R1WatchJobsClientDeps {
  readonly env?: () => NodeJS.ProcessEnv;
  /** Review 552 N2: called once each time the bearer turns from usable (or unset) to set-but-bad. */
  readonly onSecretInvalid?: () => void;
  /** Test seam; production is the global fetch. */
  readonly fetch?: R1WatchFetch;
  readonly timeoutMs?: number;
}

const SHA256 = /^[0-9a-f]{64}$/;
const CLOSED_WORD = /^[a-z0-9_]{1,64}$/;
const STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'done', 'failed']);

/**
 * The machine id a job call forces, or null (Fly's proxy picks): only a plain Fly id and, when
 * `R1_WATCH_MACHINE_IDS` lists machines, one of them.
 */
export function r1WatchJobMachine(config: R1WatchConfig, machineId: string | null): string | null {
  if (machineId === null || !MACHINE_ID.test(machineId)) return null;
  if (config.machineIds.length === 0) return machineId;
  return config.machineIds.includes(machineId) ? machineId : null;
}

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
  const doFetch = deps.fetch ?? defaultFetch;
  const timeoutMs = deps.timeoutMs ?? R1_WATCH_JOB_TIMEOUT_MS;

  let secretAlerted = false;
  /** The settings as they are now (read at each call), or null while incomplete. */
  function current(): R1WatchConfig | null {
    const configured = r1WatchConfig(env());
    const bad = !configured.ok && configured.reason === 'secret_invalid';
    if (bad && !secretAlerted) {
      try { deps.onSecretInvalid?.(); } catch { /* an alert never breaks a call */ }
    }
    secretAlerted = bad;
    return configured.ok ? configured.config : null;
  }

  /** One call: the closed answer, the JSON body for a 2xx (or null when there is none). */
  async function call(method: 'GET' | 'POST', path: string, body: unknown, machineId: string | null): Promise<R1WatchAnswer<unknown>> {
    const config = current();
    if (config === null) return { ok: false, error: 'unconfigured' };
    const reply = await createTransport(config, doFetch, timeoutMs).call(method, path, r1WatchJobMachine(config, machineId), body);
    if ('failed' in reply) return { ok: false, error: reply.failed };
    if (reply.status === 404) return { ok: false, error: 'not_found' };
    if (reply.status >= 400 && reply.status < 500) return { ok: false, error: 'http_4xx' };
    if (reply.status < 200 || reply.status >= 300) return { ok: false, error: 'http_5xx' };
    return reply.bodyOk ? { ok: true, value: reply.body } : { ok: false, error: 'malformed' };
  }

  async function status<T>(kind: 'compose' | 'postcall', jobId: string, machineId: string | null, parse: (json: unknown) => T | null): Promise<R1WatchAnswer<T>> {
    if (!BOOKING_ID.test(jobId)) return { ok: false, error: 'malformed' };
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
    configured: () => current() !== null,
    machines: (): readonly (string | null)[] => {
      const config = current();
      return config === null ? [] : r1WatchMachineTargets(config);
    },
    startCompose: (body: R1ComposeRequest, machineId: string | null) => start('/v1/compose', body, machineId),
    composeStatus: (jobId: string, machineId: string | null) => status('compose', jobId, machineId, parseR1ComposeStatus),
    startPostcall: (body: R1PostcallRequest, machineId: string | null) => start('/v1/postcall', body, machineId),
    postcallStatus: (jobId: string, machineId: string | null) => status('postcall', jobId, machineId, parseR1PostcallStatus),
    async deleteCapture(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<null>> {
      if (!BOOKING_ID.test(bookingId)) return { ok: false, error: 'malformed' };
      const answer = await call('POST', '/v1/capture/delete', { booking_id: bookingId }, machineId);
      if (!answer.ok) return answer;
      const value = answer.value;
      return isObject(value) && value.deleted === true ? { ok: true, value: null } : { ok: false, error: 'malformed' };
    },
    async captureStatus(bookingId: string, machineId: string | null): Promise<R1WatchAnswer<R1CaptureStatus>> {
      if (!BOOKING_ID.test(bookingId)) return { ok: false, error: 'malformed' };
      const answer = await call('GET', `/v1/capture/${bookingId}`, undefined, machineId);
      if (!answer.ok) return answer;
      const parsed = parseR1CaptureStatus(answer.value);
      return parsed === null ? { ok: false, error: 'malformed' } : { ok: true, value: parsed };
    },
  });
}

// ── The scene client (vision bundle, S4 and S5) ──────────────────────────────────────────────────

/** One look or keep never waits longer than this (the voice waits at most 2.5 s for the note). */
export const R1_WATCH_SCENE_TIMEOUT_MS = 1_500;

export type R1WatchScenePath = '/v1/scene/look' | '/v1/scene/keep';

/**
 * What one scene call came to: `unconfigured` (the settings are incomplete: nothing was sent),
 * `stale_machine` (the machine id is malformed, or not in a set `R1_WATCH_MACHINE_IDS`: nothing was
 * sent), `unreachable` (timeout, network failure or a redirect), or the watcher's status with its JSON
 * body (null for a non-2xx answer).
 */
export type R1WatchSceneReply =
  | { readonly sent: false; readonly reason: 'unconfigured' | 'stale_machine' }
  | { readonly sent: true; readonly reply: { readonly status: number; readonly body: unknown; readonly bodyOk: boolean } | 'unreachable' };

export interface R1WatchSceneClient {
  /** POST `path` on exactly that machine (`fly-force-instance-id` always sent). Never throws. */
  scene(machineId: string, path: R1WatchScenePath, body: Readonly<Record<string, unknown>>): Promise<R1WatchSceneReply>;
}

export interface R1WatchSceneClientDeps {
  readonly env?: () => NodeJS.ProcessEnv;
  /** Test seam; production is the global fetch. */
  readonly fetch?: R1WatchFetch;
  readonly timeoutMs?: number;
}

/**
 * The client of the watcher's two scene routes, on the same transport as every other watcher call
 * (bearer `R1_WATCH_INBOUND_SECRET`, no redirects, a bounded answer), with a 1,500 ms cap. The machine
 * is {@link r1WatchJobMachine}'s: a refused id sends nothing; an accepted one is ALWAYS forced with
 * `fly-force-instance-id` (with no list set too), so a look never lands on a machine without the socket.
 */
export function createR1WatchSceneClient(deps: R1WatchSceneClientDeps = {}): R1WatchSceneClient {
  const env = deps.env ?? ((): NodeJS.ProcessEnv => process.env);
  const doFetch = deps.fetch ?? defaultFetch;
  const timeoutMs = deps.timeoutMs ?? R1_WATCH_SCENE_TIMEOUT_MS;
  return Object.freeze({
    async scene(machineId: string, path: R1WatchScenePath, body: Readonly<Record<string, unknown>>): Promise<R1WatchSceneReply> {
      let configured: R1WatchConfigResult;
      try {
        configured = r1WatchConfig(env());
      } catch {
        return { sent: false, reason: 'unconfigured' };
      }
      if (!configured.ok) return { sent: false, reason: 'unconfigured' };
      const machine = r1WatchJobMachine(configured.config, machineId);
      if (machine === null) return { sent: false, reason: 'stale_machine' };
      try {
        const reply = await createTransport(configured.config, doFetch, timeoutMs).call('POST', path, machine, body);
        return { sent: true, reply: 'failed' in reply ? 'unreachable' : reply };
      } catch {
        return { sent: true, reply: 'unreachable' };
      }
    },
  });
}
