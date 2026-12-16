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
 * 2026-12-04) and uses no em dash. The phone product (Christy's AI phone screening)
 * has its own start messages, PHONE_START_REFUSAL_MESSAGES.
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

const PAUSED = 'AI interviews are paused. Please try again later.';
const START_FAILED = 'This mock call interview could not be started. Please contact support.';
const NOT_AVAILABLE = 'This assessment is not available for your account.';
const PHONE_IN_PROGRESS = 'This candidate has an AI phone screening in progress.';
const ALREADY_BOOKED = 'This candidate already has a HIKU interview booked.';
/** One message for every privacy or eligibility hold: the reason is not the customer's business. */
const CANNOT_INVITE = 'This candidate cannot be invited right now.';

/**
 * Outcomes of `assessment.start` that are a 422, with the recruiter-readable message Ashby shows
 * (design 3.5 for the HIKU invitation codes). The keys are the API's own guards (type, status, mail)
 * and every closed code `partner_start_r1_invitation` (0166) answers, including the home
 * precheck's (`r1_meet_public_precheck`, 0143); anything else maps to `start_failed`. The key is
 * what the request log records; codes without a message of their own share `start_failed`'s text.
 */
export const START_REFUSAL_MESSAGES = {
  // the API's own guards
  type_unavailable: NOT_AVAILABLE,
  application_not_active: 'The application is not active.',
  mail_unavailable: 'HIKU cannot send invitations right now. Please try again later.',
  // partner_start_r1_invitation (0166)
  connection_inactive: NOT_AVAILABLE,
  home_not_imported:
    'HIKU has not received this application yet. Check that the job is set up for AI interviews in HIKU, wait a minute, then try again.',
  application_id_unbookable: 'This application cannot be invited to HIKU.',
  custom_integration_owns: 'This candidate is already being screened by the existing integration.',
  daily_cap_reached: 'Daily limit reached; it resets at midnight IST.',
  live_cap_reached: 'Too many interviews are waiting for this account. Cancel one or wait for one to finish.',
  r1_unavailable: PAUSED,
  already_scheduled: ALREADY_BOOKED,
  r1_completed: 'This candidate has already done the HIKU mock call.',
  email_suppressed:
    "Invitations to this candidate's email address are blocked because an earlier one bounced or was reported. Please contact HIKU support.",
  // the home precheck (r1_meet_public_precheck, 0143)
  already_booked: ALREADY_BOOKED,
  mapping_unavailable: 'This job is not set up for AI interviews in HIKU.',
  dsar_hold: CANNOT_INVITE,
  candidate_ineligible: CANNOT_INVITE,
  disabled: PAUSED,
  paused: PAUSED,
  phone_engagement_active: PHONE_IN_PROGRESS,
  phone_assessment_pending: PHONE_IN_PROGRESS,
  application_unknown: START_FAILED,
  application_terminal: START_FAILED,
  role_not_configured: START_FAILED,
  consent_template_unavailable: START_FAILED,
  // a malformed call or an answer the API does not know
  invalid_request: START_FAILED,
  start_failed: START_FAILED,
} as const;

export type StartRefusalCode = keyof typeof START_REFUSAL_MESSAGES;

export function isStartRefusalCode(code: string): code is StartRefusalCode {
  return Object.prototype.hasOwnProperty.call(START_REFUSAL_MESSAGES, code);
}

/**
 * The 422 messages of a PHONE start (products/phone.ts, `partner_start_phone_assessment`, 0213). The R1
 * messages above stay exactly as they are; these say "screening", never "interview" or "invited",
 * because starting Christy's assessment in Ashby only starts reporting: the Ashby stage move (Hello
 * Christy, or New Lead with cold calling on) is what makes Christy call.
 */
export const PHONE_START_REFUSAL_MESSAGES = {
  // the API's own guards
  type_unavailable: NOT_AVAILABLE,
  application_not_active: 'The application is not active.',
  // partner_start_phone_assessment (0213)
  connection_inactive: NOT_AVAILABLE,
  phone_job_not_set_up: "This job is not set up for Christy's phone screening in HIKU.",
  dsar_hold: 'This candidate cannot be screened right now.',
  daily_cap_reached: 'Daily limit reached; it resets at midnight IST.',
  // partner_start_phone_assessment for a Call now type (0214)
  call_now_cap_reached: 'Call now was used 100 times today. It resets at midnight IST.',
  // a malformed call or an answer the API does not know
  invalid_request: "Christy's phone screening could not be started. Please contact support.",
  start_failed: "Christy's phone screening could not be started. Please contact support.",
} as const;

export type PhoneStartRefusalCode = keyof typeof PHONE_START_REFUSAL_MESSAGES;

export function isPhoneStartRefusalCode(code: string): code is PhoneStartRefusalCode {
  return Object.prototype.hasOwnProperty.call(PHONE_START_REFUSAL_MESSAGES, code);
}

/** 422 message for an incomplete or malformed start request; `field` is a schema path, never input. */
export function incompleteRequestMessage(field: string): string {
  return `The request from Ashby was incomplete (${field}).`;
}

/** 409 body: Ashby documents no schema; a short message is harmless and readable. */
export const ALREADY_ASSESSING_MESSAGE = 'This candidate already has this assessment in progress.';
