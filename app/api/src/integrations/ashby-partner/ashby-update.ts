/**
 * ashby-partner/ashby-update.ts — the outbound `assessment.update` client (M042 part B, S6; design 5.4).
 *
 * Kept inside the partner folder on purpose: the custom integration's operation list is read at runtime
 * by its access check, probe, progress worker and stage catalogue, and the partner client needs a
 * different key per call and a different error policy (a permission failure marks one connection's key,
 * not the process).
 *
 * WHAT IT DOES (Ashby's reference, read 2026-12-09):
 *   POST https://api.ashbyhq.com/assessment.update, a constant: no URL comes from any input.
 *   Basic auth with the connection's Ashby key as the user name and a blank password.
 *   `Content-Type: application/json`, `redirect: 'error'` (a redirect is a failure, never followed),
 *   a 10-second timeout, the answer read up to 64 KB.
 *   200 `{ success: true, results: { assessmentId } }` -> ok;
 *   200 `{ success: false, errors: [...] }` -> rejected (its text is never read into a code, a log or
 *   an error: Ashby's messages can echo values; only a closed `errorInfo.code`, if Ashby ever sends one,
 *   is kept, sanitised to `^[a-z_]{1,48}$`).
 * CLOSED RESULTS: ok | rejected | auth (401/403, or a permission code) | rate_limited (429, Retry-After)
 * | unavailable (5xx, timeout, network) | bad_response (anything unreadable or out of shape).
 *
 * TEST TRANSPORT. A transport other than the platform `fetch` is refused unless NODE_ENV is `test`:
 * production can only ever reach the constant Ashby origin.
 */

export const ASHBY_UPDATE_URL = 'https://api.ashbyhq.com/assessment.update';
export const ASHBY_UPDATE_TIMEOUT_MS = 10_000;
export const ASHBY_UPDATE_MAX_RESPONSE_BYTES = 64 * 1024;

export interface AshbyTransportInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  redirect: 'error';
  signal: AbortSignal;
}

export interface AshbyTransportResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}

export type AshbyTransport = (url: string, init: AshbyTransportInit) => Promise<AshbyTransportResponse>;

export type AshbyUpdateResult =
  | { kind: 'ok'; httpStatus: number }
  | { kind: 'rejected'; httpStatus: number; code: string }
  | { kind: 'auth'; httpStatus: number }
  | { kind: 'rate_limited'; httpStatus: number; retryAfterSec: number | null }
  | { kind: 'unavailable'; httpStatus: number | null }
  | { kind: 'bad_response'; httpStatus: number };

export interface AshbyUpdateClient {
  /** Sends one `assessment.update`; never throws, never returns or logs the key or the body. */
  send(apiKey: string, body: unknown): Promise<AshbyUpdateResult>;
}

export interface AshbyUpdateClientOptions {
  /** A test transport (refused outside NODE_ENV=test). Default: the platform fetch. */
  transport?: AshbyTransport;
  /** NODE_ENV, injectable for the refusal test. */
  nodeEnv?: string | undefined;
  timeoutMs?: number;
}

const CODE_RE = /^[a-z_]{1,48}$/;

async function readBounded(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function retryAfterSeconds(raw: string | null, nowMs: number): number | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (/^[0-9]{1,7}$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - nowMs) / 1000)) : null;
}

function errorCodeOf(json: Record<string, unknown>): string {
  const info = json.errorInfo;
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const code = (info as Record<string, unknown>).code;
    if (typeof code === 'string' && CODE_RE.test(code)) return code;
  }
  return 'other';
}

/** A rejection whose closed code says the key lacks permission. */
function isPermissionCode(code: string): boolean {
  return /permission|unauthori[sz]ed|forbidden|invalid_api_key|api_key/.test(code);
}

export function createAshbyUpdateClient(options: AshbyUpdateClientOptions = {}): AshbyUpdateClient {
  const nodeEnv = 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  if (options.transport !== undefined && nodeEnv !== 'test') {
    throw new Error('ashby_partner_update_test_transport_refused');
  }
  const transport: AshbyTransport = options.transport
    ?? ((url, init) => fetch(url, init) as unknown as Promise<AshbyTransportResponse>);
  const timeoutMs = options.timeoutMs ?? ASHBY_UPDATE_TIMEOUT_MS;

  return {
    async send(apiKey, body) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: AshbyTransportResponse;
      try {
        response = await transport(ASHBY_UPDATE_URL, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${apiKey}:`, 'utf8').toString('base64')}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: controller.signal,
        });
      } catch {
        clearTimeout(timer);
        return { kind: 'unavailable', httpStatus: null };
      }
      try {
        const httpStatus = response.status;
        if (httpStatus === 401 || httpStatus === 403) {
          await response.body?.cancel().catch(() => undefined);
          return { kind: 'auth', httpStatus };
        }
        if (httpStatus === 429) {
          await response.body?.cancel().catch(() => undefined);
          return { kind: 'rate_limited', httpStatus, retryAfterSec: retryAfterSeconds(response.headers.get('retry-after'), Date.now()) };
        }
        if (httpStatus >= 500 || httpStatus === 408) {
          await response.body?.cancel().catch(() => undefined);
          return { kind: 'unavailable', httpStatus };
        }
        const text = await readBounded(response.body, ASHBY_UPDATE_MAX_RESPONSE_BYTES);
        if (text === null) return controller.signal.aborted ? { kind: 'unavailable', httpStatus } : { kind: 'bad_response', httpStatus };
        let json: unknown;
        try { json = JSON.parse(text); } catch { return { kind: 'bad_response', httpStatus }; }
        if (json === null || typeof json !== 'object' || Array.isArray(json)) return { kind: 'bad_response', httpStatus };
        const obj = json as Record<string, unknown>;
        if (httpStatus === 200 && obj.success === true) {
          const results = obj.results;
          const id = results && typeof results === 'object' ? (results as Record<string, unknown>).assessmentId : undefined;
          return typeof id === 'string' ? { kind: 'ok', httpStatus } : { kind: 'bad_response', httpStatus };
        }
        if (obj.success === false) {
          const code = errorCodeOf(obj);
          return isPermissionCode(code) ? { kind: 'auth', httpStatus } : { kind: 'rejected', httpStatus, code };
        }
        return httpStatus === 200 ? { kind: 'bad_response', httpStatus } : { kind: 'rejected', httpStatus, code: 'other' };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
