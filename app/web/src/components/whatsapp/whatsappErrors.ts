/**
 * Plain-words lines for a failed WhatsApp staff call (M052). Never prints what the API sent: only
 * the status and the stable `error` code decide the line.
 */
import { ApiError } from '../../lib/api-client';

export type WhatsappAction = 'load' | 'switch' | 'answer' | 'invite' | 'dismiss' | 'done' | 'test_number' | 'again';

/** True when the error means "this route or read is not there yet" or "not for you": show nothing loud. */
export function isQuietError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404);
}

export function isAccessError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function whatsappErrorLine(error: unknown, action: WhatsappAction): string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return 'Your role cannot do this.';
    if (error.status === 409 || error.code === 'version_conflict') {
      return 'Someone else changed this a moment ago. The page has the latest state now; check it and try again.';
    }
    if (error.status === 404) return 'This is no longer there. Reload the page.';
    if (error.status === 422 || error.code === 'refused') {
      switch (action) {
        case 'switch':
          return 'This switch cannot change right now. WhatsApp has to be set up and sending first, and the New Lead rule can only be ended while the New Lead switches are off.';
        case 'answer':
          return 'HIKU could not save this answer. It must not contain a link, an email address or a phone number, and at most 200 answers can be active.';
        case 'invite':
          return 'HIKU could not send this invite. Check the reason shown for the candidate.';
        case 'test_number':
          return 'HIKU could not add this number. Use an Indian mobile number, and at most 10 test numbers.';
        case 'again':
          return 'This invite cannot be sent again. Only an expired invite can, and only once.';
        default:
          return 'HIKU could not make this change.';
      }
    }
    if (error.status === 400) return 'HIKU could not read this request. Reload the page and try again.';
  }
  return action === 'load'
    ? "WhatsApp information couldn't load. Try again in a moment."
    : "That didn't go through. Try again in a moment.";
}
