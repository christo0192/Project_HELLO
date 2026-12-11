/**
 * The API's side of the integrity watcher app (M044 S03; contracts 2 and 4): its three settings and a
 * small typed client of its inbound routes. Reading the settings is pure (the environment given) and
 * never throws; the client performs I/O only when a method is called.
 *
 * SETTINGS (Fly secrets or plain settings on the API; names only, values never logged):
 *   `R1_WATCH_URL`            the watcher's base URL: https only, a host (a port is allowed), no
 *                             credentials, no path beyond `/`, no query, no fragment, printable ASCII,
 *                             at most 2048 characters. Unset or blank = integrity cannot be enabled for
 *                             a bot body (`unset`); anything else that is not such a URL = `invalid`
 *                             (the caller raises one closed alert `r1_watch_url_invalid`). The bot
 *                             request derives the websocket from it: `wss://<host>/v1/recall/<booking>/`.
 *   `R1_WATCH_MACHINE_IDS`    a comma list of the watcher's Fly machine ids (each 6..32 lower-case
 *                             letters or digits, at most 16, duplicates dropped). Unset or blank = no
 *                             ids: the base URL is called once and Fly's proxy picks a machine. Any
 *                             malformed entry makes the whole list invalid (never a partial list).
 *   `R1_WATCH_INBOUND_SECRET` the bearer of every call to the watcher (except `/healthz` and the
 *                             websocket): at least 32 characters, else not configured.
 *
 * THE CLIENT. One method per watcher route, each bounded by its own timeout, never following a
 * redirect (any 3xx is `unreachable`), sending `fly-force-instance-id: <machine id>` when a machine is
 * named (contracts 4). Answers are closed words; a method never throws for a network, HTTP or body
 * failure. The bearer is only ever in the request header: never in an answer, an error or a log line.
 *
 * SEAM (for the post-call lane, task A4): `wake` and `ready` are this file's; `postcall` and
 * `compose` (contracts 4.4, 4.5) join `R1WatchClient` here, built on the same `call` helper, so every
 * call to the watcher has one place for its headers, timeouts and redirect rule.
 */

export const R1_WATCH_URL_INVALID = 'r1_watch_url_invalid';
export const R1_WATCH_SECRET_MIN_LENGTH = 32;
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
  | { readonly ok: false; readonly reason: 'url_unset' | 'url_invalid' | 'secret' | 'machines' };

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
  const secret = safeRead(env, 'R1_WATCH_INBOUND_SECRET');
  if (typeof secret !== 'string' || secret.length < R1_WATCH_SECRET_MIN_LENGTH) return Object.freeze({ ok: false, reason: 'secret' });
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

// ── The client ──────────────────────────────────────────────────────────────

/** The part of `fetch` the client uses (production: the global fetch). */
export type R1WatchFetch = (
  url: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'error';
    readonly signal: AbortSignal;
  },
) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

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

type Reply = { readonly status: number; readonly body: unknown } | 'unreachable';

export function createR1WatchClient(config: R1WatchConfig, deps: R1WatchClientDeps = {}): R1WatchClient {
  const doFetch: R1WatchFetch = deps.fetch ?? ((url, init) => fetch(url, init as RequestInit));
  const timeoutMs = deps.timeoutMs ?? R1_WATCH_CALL_TIMEOUT_MS;

  /** One call: the bearer, the machine header, the timeout, no redirect; never throws. */
  async function call(method: 'GET' | 'POST', path: string, machineId: string | null, body?: unknown): Promise<Reply> {
    if (machineId !== null && !MACHINE_ID.test(machineId)) return 'unreachable';
    const headers: Record<string, string> = { authorization: `Bearer ${config.secret}`, accept: 'application/json' };
    if (machineId !== null) headers['fly-force-instance-id'] = machineId;
    if (body !== undefined) headers['content-type'] = 'application/json';
    try {
      const response = await doFetch(`${config.httpsBase}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status <= 399) return 'unreachable';
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      return { status: response.status, body: parsed };
    } catch {
      return 'unreachable';
    }
  }

  return Object.freeze({
    async wake(machineId: string | null): Promise<R1WatchWakeAnswer> {
      const reply = await call('POST', '/v1/wake', machineId, {});
      if (reply === 'unreachable') return 'unreachable';
      if (reply.status === 202 || reply.status === 200) return 'waking';
      if (reply.status === 401 || reply.status === 403) return 'refused';
      return 'unreachable';
    },

    async ready(machineId: string | null): Promise<R1WatchReadyAnswer> {
      const reply = await call('GET', '/v1/ready', machineId);
      if (reply === 'unreachable') return 'unreachable';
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
