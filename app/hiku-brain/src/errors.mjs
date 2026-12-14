// Stable failure codes of the brain (design 3.3 as amended by rulings R13 to R15).
//
// A step either succeeds ({ ok: true, ... }) or fails with { ok: false, code, detail }.
// `code` is one of CODES and never changes meaning; the API maps it to the user's wording.
// `detail` is a short machine string for logs and the admin (an error name, an exit code, the
// names of an unexpected tool or plugin). It never carries prompt, transcript, model text,
// stderr, the token or the secret.

export const CODES = Object.freeze({
  LOGIN_EXPIRED: 'login_expired',
  MODEL_UNAVAILABLE: 'model_unavailable',
  MODEL_MISMATCH: 'model_mismatch',
  USAGE_LIMIT: 'usage_limit',
  OVERLOADED: 'overloaded',
  STEP_BUDGET: 'step_budget',
  ISOLATION_BREACH: 'isolation_breach',
  TIMEOUT: 'timeout',
  SPAWN_FAILED: 'spawn_failed',
  BAD_OUTPUT: 'bad_output',
  // The step's text still held a U+0040 `@` after the M2 replacement (a guard against future edits);
  // the CLI was not started.
  UNSAFE_INPUT: 'unsafe_input',
  // Brain-side, not CLI outcomes: every slot stayed taken for the whole wait (design 3.6), and a
  // step whose caller went away (the API cancelled the turn) before it finished.
  BUSY: 'busy',
  CANCELLED: 'cancelled',
  // R49: the model platform itself refused the step (stop_reason "refusal"). Not retryable: a repair
  // or retry would be an attempt to get round a safeguard. Carries the usage and cost the result
  // event reports, never anything from stop_details (category, explanation, links).
  MODEL_REFUSED: 'model_refused',
});

const SAFE_DETAIL = /[^A-Za-z0-9_.:,@=+\-/ ]/g;

/** A failure result. The detail is reduced to a safe character set and capped. */
export function failure(code, detail = '') {
  if (!Object.values(CODES).includes(code)) throw new Error(`unknown failure code ${code}`);
  return { ok: false, code, detail: String(detail).replace(SAFE_DETAIL, '?').slice(0, 200) };
}

// The CLI's error names (assistant `error`, system/api_retry `error`; headless docs, "Handle API
// retries"), as observed in the S0 runs: `model_not_found` (R14), `authentication_failed` (R15).
const ERROR_NAMES = Object.freeze({
  model_not_found: CODES.MODEL_UNAVAILABLE,
  authentication_failed: CODES.LOGIN_EXPIRED,
  oauth_org_not_allowed: CODES.LOGIN_EXPIRED,
  rate_limit: CODES.USAGE_LIMIT,
  billing_error: CODES.USAGE_LIMIT,
  account_on_hold: CODES.USAGE_LIMIT,
  overloaded: CODES.OVERLOADED,
});

const HTTP_STATUS = Object.freeze({
  401: CODES.LOGIN_EXPIRED,
  404: CODES.MODEL_UNAVAILABLE,
  429: CODES.USAGE_LIMIT,
  529: CODES.OVERLOADED,
});

/**
 * R49: the refusal outcome. Only the code, a fixed detail, the usage and the cost: nothing from
 * stop_details (its category, explanation or any link) is ever read into it.
 */
export function refusal(usage, costUsd) {
  return {
    ok: false,
    code: CODES.MODEL_REFUSED,
    detail: 'stop_reason:refusal',
    usage,
    cost_usd: Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null,
  };
}

/** Code for a CLI error name, or null when the name is not one the brain classifies. */
export function codeForErrorName(name) {
  return typeof name === 'string' && Object.hasOwn(ERROR_NAMES, name) ? ERROR_NAMES[name] : null;
}

/** Code for an upstream HTTP status, or null. */
export function codeForStatus(status) {
  return Number.isInteger(status) && Object.hasOwn(HTTP_STATUS, status) ? HTTP_STATUS[status] : null;
}

/** The login state a step outcome implies for /v1/health, or null when it says nothing. */
export function loginStateFor(result) {
  if (result.ok) return 'ok';
  switch (result.code) {
    // The model answered (it refused): the sign-in works.
    case CODES.MODEL_REFUSED: return 'ok';
    case CODES.LOGIN_EXPIRED: return 'expired';
    case CODES.MODEL_UNAVAILABLE: return 'model_unavailable';
    case CODES.USAGE_LIMIT: return 'limited';
    default: return null;
  }
}
