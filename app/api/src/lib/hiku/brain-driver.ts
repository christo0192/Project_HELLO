/**
 * Ask Hiku: the HTTP client to the brain (`app/hiku-brain`, POST /v1/step, GET /v1/health).
 *
 * - Bearer `HIKU_BRAIN_SECRET`; the body is exactly {system_prompt, transcript, request_id}.
 * - One timeout per call (config `brain.stepTimeoutMs`, longer than the brain's own step timeout
 *   plus its slot wait) and the caller's signal: either aborts the request at once; the brain sees
 *   the connection close and stops the CLI.
 * - Every answer is validated; anything unexpected is `bad_output`. Transport failures map onto the
 *   brain's stable codes: connection refused / reset / DNS -> `spawn_failed`, the client timeout ->
 *   `timeout`, the caller's abort -> `cancelled`, 503 busy -> `busy`, 503 disabled or 401 ->
 *   `spawn_failed` (with the reason in `detail`).
 * - A circuit breaker (lib/provider-resilience.ts) counts transport failures and the brain's
 *   `timeout`, `spawn_failed` and `bad_output` (design 3.3 "breaker"); while open, no request is made.
 * - It never logs, and never puts the prompt, transcript, model text or secret in a detail.
 */

import { CircuitBreaker, ProviderError } from '../provider-resilience.js';
import {
  driverFailure,
  driverRefusal,
  isHikuDriverCode,
  isValidRequestId,
  type HikuModelDriver,
  type HikuRateLimit,
  type HikuStepInput,
  type HikuStepResult,
  type HikuStepUsage,
} from './driver.js';

export interface BrainDriverOptions {
  url: string;
  secret: string;
  stepTimeoutMs: number;
  healthTimeoutMs?: number;
  breaker?: CircuitBreaker;
  breakerFailures?: number;
  breakerCooldownMs?: number;
  fetchImpl?: typeof fetch;
}

/** The largest brain answer read (the brain caps CLI output at 8 MiB; the reply text is far less). */
export const BRAIN_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const BREAKER_CODES = new Set(['timeout', 'spawn_failed', 'bad_output']);

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown, max = 200): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function readUsage(value: unknown): HikuStepUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const n = (x: unknown) => {
    const parsed = num(x);
    return parsed !== null && parsed >= 0 ? Math.floor(parsed) : 0;
  };
  return {
    input_tokens: n(v.input_tokens),
    output_tokens: n(v.output_tokens),
    cache_read_input_tokens: n(v.cache_read_input_tokens),
    cache_creation_input_tokens: n(v.cache_creation_input_tokens),
    thinking_tokens: n(v.thinking_tokens),
  };
}

function readRateLimit(value: unknown): HikuRateLimit | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  return {
    utilization: num(v.utilization),
    type: str(v.type, 64),
    resets_at: str(v.resets_at, 64),
    status: str(v.status, 64),
    is_using_overage: typeof v.is_using_overage === 'boolean' ? v.is_using_overage : null,
    overage_status: str(v.overage_status, 64),
  };
}

/** Validate a 200 answer from POST /v1/step. Exported for tests. */
export function parseBrainStepBody(body: unknown): HikuStepResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return driverFailure('bad_output', 'brain_body');
  const b = body as Record<string, unknown>;
  if (b.ok === false) {
    if (!isHikuDriverCode(b.code)) return driverFailure('bad_output', 'brain_unknown_code');
    // R49: a refused step keeps its own code, with the usage and cost the brain reported.
    if (b.code === 'model_refused') {
      const refusedCost = b.cost_usd === null || b.cost_usd === undefined ? null : num(b.cost_usd);
      return driverRefusal(readUsage(b.usage) ?? null, refusedCost !== null && refusedCost >= 0 ? refusedCost : null);
    }
    return driverFailure(b.code, typeof b.detail === 'string' ? b.detail : '');
  }
  if (b.ok !== true) return driverFailure('bad_output', 'brain_body');
  if (typeof b.text !== 'string') return driverFailure('bad_output', 'brain_text');
  const model = str(b.model_reported, 100);
  if (!model) return driverFailure('bad_output', 'brain_model');
  const usage = readUsage(b.usage);
  if (!usage) return driverFailure('bad_output', 'brain_usage');
  const rateLimit = readRateLimit(b.rate_limit);
  if (rateLimit === undefined) return driverFailure('bad_output', 'brain_rate_limit');
  const cost = b.cost_usd === null || b.cost_usd === undefined ? null : num(b.cost_usd);
  if (b.cost_usd !== null && b.cost_usd !== undefined && (cost === null || cost < 0)) {
    return driverFailure('bad_output', 'brain_cost');
  }
  const duration = num(b.duration_ms);
  const stops = b.safety_stops === null || b.safety_stops === undefined ? null : num(b.safety_stops);
  return {
    ok: true,
    text: b.text,
    model_reported: model,
    usage,
    cost_usd: cost,
    duration_ms: duration !== null && duration >= 0 ? Math.floor(duration) : 0,
    rate_limit: rateLimit,
    safety_stops: stops !== null && stops >= 0 ? Math.floor(stops) : null,
    effort_requested: str(b.effort_requested, 16) ?? 'medium',
    credential_expires_at: str(b.credential_expires_at, 64),
  };
}

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

export class BrainDriver implements HikuModelDriver {
  readonly name = 'brain';
  private readonly url: string;
  private readonly secret: string;
  private readonly stepTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  readonly breaker: CircuitBreaker;

  constructor(options: BrainDriverOptions) {
    const url = new URL(options.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('brain_url_invalid');
    if (typeof options.secret !== 'string' || options.secret.length < 32) throw new Error('brain_secret_invalid');
    this.url = url.origin;
    this.secret = options.secret;
    this.stepTimeoutMs = options.stepTimeoutMs;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.breaker = options.breaker
      ?? new CircuitBreaker({ failureThreshold: options.breakerFailures ?? 5, cooldownMs: options.breakerCooldownMs ?? 30_000 });
  }

  async step(input: HikuStepInput): Promise<HikuStepResult> {
    if (input.signal.aborted) return driverFailure('cancelled', 'aborted_before_send');
    if (!isValidRequestId(input.requestId)) return driverFailure('bad_output', 'request_id_invalid');
    const held: { result: HikuStepResult | null } = { result: null };
    try {
      return await this.breaker.call(async () => {
        const result = await this.send(input);
        // A brain-side availability failure counts toward the breaker; the result is still returned.
        if (!result.ok && BREAKER_CODES.has(result.code)) {
          held.result = result;
          throw new ProviderError(result.code === 'timeout' ? 'timeout' : 'protocol');
        }
        return result;
      });
    } catch (err) {
      if (held.result) return held.result;
      if (input.signal.aborted) return driverFailure('cancelled', 'aborted');
      if (err instanceof ProviderError) {
        return driverFailure('spawn_failed', err.category === 'circuit_open' ? 'circuit_open' : `brain_${err.category}`);
      }
      return driverFailure('spawn_failed', 'brain_call');
    }
  }

  private async send(input: HikuStepInput): Promise<HikuStepResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.min(this.stepTimeoutMs, input.maxMs ?? this.stepTimeoutMs));
    const onAbort = () => controller.abort();
    input.signal.addEventListener('abort', onAbort, { once: true });
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.url}/v1/step`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.secret}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ system_prompt: input.system, transcript: input.transcript, request_id: input.requestId }),
          signal: controller.signal,
          // Never follow a redirect: the body (prompt and transcript) must not be re-sent elsewhere (F7).
          redirect: 'error',
        });
      } catch (err) {
        if (input.signal.aborted) return driverFailure('cancelled', 'aborted');
        if (timedOut) return driverFailure('timeout', 'client_timeout');
        throw new ProviderError('connection');
      }
      let text: string | null;
      try {
        text = await readCapped(response, BRAIN_MAX_RESPONSE_BYTES);
      } catch {
        if (input.signal.aborted) return driverFailure('cancelled', 'aborted');
        if (timedOut) return driverFailure('timeout', 'client_timeout');
        throw new ProviderError('connection');
      }
      if (text === null) return driverFailure('bad_output', 'brain_response_too_large');
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      if (response.status === 503) {
        const code = (body as { code?: unknown } | undefined)?.code;
        if (code === 'busy') return driverFailure('busy', 'brain_busy');
        if (code === 'disabled') return driverFailure('spawn_failed', 'brain_disabled');
        throw new ProviderError('connection');
      }
      if (response.status === 401) return driverFailure('spawn_failed', 'brain_unauthorized');
      if (response.status !== 200) {
        if (response.status >= 500) throw new ProviderError('protocol');
        return driverFailure('spawn_failed', `brain_status:${response.status}`);
      }
      if (body === undefined) return driverFailure('bad_output', 'brain_not_json');
      return parseBrainStepBody(body);
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
    }
  }

  /** GET /v1/health: the parsed body, or null when the brain is unreachable or answers oddly. */
  async health(signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.healthTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await this.fetchImpl(`${this.url}/v1/health`, {
        headers: { authorization: `Bearer ${this.secret}`, accept: 'application/json' },
        signal: controller.signal,
        redirect: 'error',
      });
      if (response.status !== 200) return null;
      const text = await readCapped(response, 64 * 1024);
      if (text === null) return null;
      const body = JSON.parse(text) as unknown;
      return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
