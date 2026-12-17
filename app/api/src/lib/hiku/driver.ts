/**
 * Ask Hiku: the model driver seam (design 3.1). HIKU drives the loop; a driver runs exactly one
 * tool-less model step per call and returns its text or a stable failure code.
 *
 * Drivers: `BrainDriver` (HTTP to the brain, production), `ScriptedDriver` (tests and fixtures).
 * The local CLI driver of design 3.1 belongs to the evaluation slice.
 */

/**
 * The brain's stable failure codes (app/hiku-brain/src/errors.mjs). The brain driver maps every
 * transport failure onto one of these too, so the engine handles one closed set.
 */
export const HIKU_DRIVER_CODES = [
  'login_expired',
  'model_unavailable',
  'model_mismatch',
  'usage_limit',
  'overloaded',
  'step_budget',
  'isolation_breach',
  'timeout',
  'spawn_failed',
  'bad_output',
  'unsafe_input',
  'busy',
  'cancelled',
  // R49: the model platform refused the step. Not retryable and never repaired.
  'model_refused',
] as const;
export type HikuDriverCode = (typeof HIKU_DRIVER_CODES)[number];

export function isHikuDriverCode(value: unknown): value is HikuDriverCode {
  return typeof value === 'string' && (HIKU_DRIVER_CODES as readonly string[]).includes(value);
}

/** The allowance reading the brain passes through from `rate_limit_event` (R18, R24). */
export interface HikuRateLimit {
  utilization: number | null;
  type: string | null;
  resets_at: string | null;
  status: string | null;
  is_using_overage: boolean | null;
  overage_status: string | null;
}

export interface HikuStepUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  thinking_tokens: number;
}

export interface HikuStepSuccess {
  ok: true;
  text: string;
  model_reported: string;
  usage: HikuStepUsage;
  cost_usd: number | null;
  duration_ms: number;
  rate_limit: HikuRateLimit | null;
  safety_stops: number | null;
  /** R16: what was requested; no event reports the effort used. */
  effort_requested: string;
  /** R21: when the CLI reports one. */
  credential_expires_at: string | null;
}

export interface HikuStepFailure {
  ok: false;
  code: HikuDriverCode;
  /** A short machine string for logs (never prompt, transcript, model text or a secret). */
  detail: string;
  /** R49, `model_refused` only: what the refused step used and cost (null cost: charge the step cap). */
  usage?: HikuStepUsage | null;
  cost_usd?: number | null;
}

export type HikuStepResult = HikuStepSuccess | HikuStepFailure;

export interface HikuStepInput {
  /** The system prompt plus tool catalogue: byte-identical for every user and step (R20). */
  system: string;
  /** Everything per user and per step (R20): `<hiku_context>` and `<transcript>`. */
  transcript: string;
  /** Aborted on cancel, lease loss or the turn's wall clock; the driver must stop at once. */
  signal: AbortSignal;
  /** `[A-Za-z0-9_-]{1,64}`, for log correlation only. */
  requestId: string;
  /** A shorter ceiling for this call than the driver's own (the first try of a step), or absent. */
  maxMs?: number;
}

export interface HikuModelDriver {
  readonly name: string;
  step(input: HikuStepInput): Promise<HikuStepResult>;
}

/**
 * R49: the outcome of a step the model platform refused, with the usage and cost the brain
 * reported. Distinct from `bad_output` and from every transport failure.
 */
export function driverRefusal(usage: HikuStepUsage | null, costUsd: number | null): HikuStepFailure {
  return { ok: false, code: 'model_refused', detail: 'stop_reason:refusal', usage, cost_usd: costUsd !== null && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null };
}

/** A failure result with the detail reduced to the brain's safe character set. */
export function driverFailure(code: HikuDriverCode, detail = ''): HikuStepFailure {
  return { ok: false, code, detail: String(detail).replace(/[^A-Za-z0-9_.:,=+\-/ ]/g, '?').slice(0, 200) };
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidRequestId(value: string): boolean {
  return REQUEST_ID_RE.test(value);
}
