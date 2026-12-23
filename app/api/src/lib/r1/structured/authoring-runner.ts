/**
 * Structured Lexy bots: the builder's own model runner (design v3, section 4).
 *
 * "Write it from what I'm looking for" and the rating levels are written by `deepseek-v4-flash`
 * through an R1-side runner with its OWN circuit breaker, so a provider failure here never opens the
 * role-play scorer's breaker, the shared default breaker (resume parsing, phone scoring) or the
 * structured scorer's (S7). It never uses the phone or default DeepSeek runners
 * (`r1-scorer-isolation.test.ts`), and R1 adds no environment variable: the model and the timeout
 * are constants here.
 *
 * One call answers one JSON object. The generators make at most two calls per request (the attempt
 * and one repair); a failure answers 502 and never blocks saving the draft.
 */
import type { DeepseekRunner } from '../../deepseek.js';
import { CircuitBreaker } from '../../provider-resilience.js';
import { createR1DeepseekRunner } from '../deepseek-runner.js';

/** The authoring model (design section 4). */
export const R1_AUTHORING_MODEL = 'deepseek-v4-flash';
/** Per call. A short JSON answer; the editor shows a spinner for at most two of these. */
export const R1_AUTHORING_TIMEOUT_MS = 30_000;
/** A small answer: a question or five level lines. */
export const R1_AUTHORING_MAX_TOKENS = 800;
/** Five failed calls open the builder's breaker; it half-opens after a minute. */
export const R1_AUTHORING_BREAKER_FAILURE_THRESHOLD = 5;
export const R1_AUTHORING_BREAKER_COOLDOWN_MS = 60_000;

/** The boundary the generators call: one prompt in, the model's text out. Tests inject it. */
export interface AuthoringModel {
  complete(prompt: string): Promise<string>;
}

/** Build an authoring model on an R1-only runner. `runner` defaults to one with a fresh breaker. */
export function createAuthoringModel(runner?: DeepseekRunner): AuthoringModel {
  const r1 = runner ?? createR1DeepseekRunner({
    breaker: new CircuitBreaker({
      failureThreshold: R1_AUTHORING_BREAKER_FAILURE_THRESHOLD,
      cooldownMs: R1_AUTHORING_BREAKER_COOLDOWN_MS,
    }),
  });
  return {
    complete: (prompt: string) => r1.runDeepseek(prompt, {
      model: R1_AUTHORING_MODEL,
      timeoutMs: R1_AUTHORING_TIMEOUT_MS,
      maxTokens: R1_AUTHORING_MAX_TOKENS,
      responseFormat: 'json_object',
      // Thinking off: a short, plain answer; latency matters more than depth here.
      reasoningEffort: 'none',
    }),
  };
}

let shared: AuthoringModel | null = null;
let override: AuthoringModel | null = null;

/** The process-wide authoring model, built lazily so importing this module has no effect. */
export function getAuthoringModel(): AuthoringModel {
  if (override) return override;
  if (shared === null) shared = createAuthoringModel();
  return shared;
}

/** Test seam: replace the model (`null` restores the default and drops the cached breaker). */
export function setAuthoringModelForTests(model: AuthoringModel | null): void {
  override = model;
  shared = null;
}

/** A generation that could not produce valid text after the attempt and its one repair. */
export class GenerationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'GenerationError';
  }
}

/** Parse the model's answer as one JSON object; null when it is not one. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The attempt and one repair (section 4): `validate` answers the value or a short reason code; the
 * repair prompt carries that code. A provider failure on the attempt also gets the one repair call;
 * an open breaker answers at once. Never more than two calls.
 */
export async function generateWithRepair<T>(
  model: AuthoringModel,
  prompt: string,
  validate: (answer: Record<string, unknown> | null) => { ok: true; value: T } | { ok: false; reason: string },
  repairPrompt: (reason: string) => string,
): Promise<T> {
  let reason = 'provider_error';
  let breakerOpen = false;
  try {
    const first = validate(parseJsonObject(await model.complete(prompt)));
    if (first.ok) return first.value;
    reason = first.reason;
  } catch (error) {
    breakerOpen = isBreakerOpen(error);
  }
  if (breakerOpen) throw new GenerationError('provider_unavailable');
  try {
    const second = validate(parseJsonObject(await model.complete(reason === 'provider_error' ? prompt : repairPrompt(reason))));
    if (second.ok) return second.value;
    throw new GenerationError(second.reason);
  } catch (error) {
    if (error instanceof GenerationError) throw error;
    throw new GenerationError(isBreakerOpen(error) ? 'provider_unavailable' : 'provider_error');
  }
}

/** The breaker refused the call (`ProviderError('circuit_open')`): no repair call is made. */
function isBreakerOpen(error: unknown): boolean {
  const record = error as { name?: unknown; category?: unknown } | null;
  return record?.name === 'ProviderError' && record.category === 'circuit_open';
}
