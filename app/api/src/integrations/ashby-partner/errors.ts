/**
 * ashby-partner/errors.ts — the response envelopes Ashby documents, and our closed codes.
 *
 * Ashby (developers.ashbyhq.com, read 2026-12-08):
 *   - `assessment.list` and `assessment.cancel` document only HTTP 200; a failure is
 *     `{ success: false, errors: [...] (deprecated), errorInfo: { code, message?, requestId?, meta? } }`.
 *   - `assessment.start` documents 200, 409 (already being assessed, no body schema) and
 *     422 (`{ message }`, shown to the recruiter in Ashby).
 * Ours on top: 401 bad credentials, 404 while dark, 413 body too large, 429 limited,
 * 500 unexpected. Every code below is a fixed word; no internal message, stack, id or
 * input ever reaches a response.
 *
 * Every user-visible message calls the R1 exercise a "mock call" (owner rule
 * 2026-12-04) and uses no em dash.
 */

export const PARTNER_ENDPOINTS = ['assessment.list', 'assessment.start', 'assessment.cancel'] as const;
export type PartnerEndpoint = (typeof PARTNER_ENDPOINTS)[number] | 'unknown';

/** Closed error codes carried in `errorInfo.code`. */
export type PartnerErrorCode =
  | 'unauthorized'
  | 'rate_limited'
  | 'payload_too_large'
  | 'invalid_json'
  | 'invalid_input'
  | 'not_found'
  | 'conflict'
  | 'unavailable'
  | 'internal_error';

export interface PartnerErrorEnvelope {
  success: false;
  errors: [PartnerErrorCode];
  errorInfo: { code: PartnerErrorCode };
}

export function partnerError(code: PartnerErrorCode): PartnerErrorEnvelope {
  return { success: false, errors: [code], errorInfo: { code } };
}

/**
 * Outcomes of `assessment.start` that are a 422, with the recruiter-readable message
 * Ashby shows. The keys are the closed codes of the start function (0165) and of the
 * API's own guards; anything else maps to `start_failed`.
 */
export const START_REFUSAL_MESSAGES = {
  type_unavailable: 'This assessment is not available for your account.',
  connection_inactive: 'This assessment is not available for your account.',
  application_not_active: 'The application is not active.',
  custom_integration_owns: 'This candidate is already being screened by the existing integration.',
  daily_cap_reached: 'Daily limit reached; it resets at midnight IST.',
  live_cap_reached: 'Too many interviews are waiting for this account. Cancel one or wait for one to finish.',
  r1_unavailable: 'AI interviews are paused. Please try again later.',
  disabled: 'AI interviews are paused. Please try again later.',
  paused: 'AI interviews are paused. Please try again later.',
  india_not_attested: 'AI interviews are not enabled for candidates outside India on this account.',
  capacity_exhausted: 'Interview capacity is full right now. Please try again in a few hours.',
  phone_engagement_active: 'This candidate has an AI phone screening in progress.',
  phone_assessment_pending: 'This candidate has an AI phone screening in progress.',
  start_failed: 'This mock call interview could not be started. Please contact support.',
} as const;

export type StartRefusalCode = keyof typeof START_REFUSAL_MESSAGES;

export function isStartRefusalCode(code: string): code is StartRefusalCode {
  return Object.prototype.hasOwnProperty.call(START_REFUSAL_MESSAGES, code);
}

/** 422 message for an incomplete or malformed start request; `field` is a schema path, never input. */
export function incompleteRequestMessage(field: string): string {
  return `The request from Ashby was incomplete (${field}).`;
}

/** 409 body: Ashby documents no schema; a short message is harmless and readable. */
export const ALREADY_ASSESSING_MESSAGE = 'This candidate already has this assessment in progress.';
