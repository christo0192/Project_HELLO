/**
 * Plain-words lines for a failed WhatsApp staff call (M052). Never prints what the API sent: only
 * the status and the stable `error` code decide the line.
 */
import { ApiError } from '../../lib/api-client';
import { replyRefusalLine, type ReplyBot } from '../../lib/whatsapp-staff-reply';

export type WhatsappAction = 'load' | 'switch' | 'answer' | 'invite' | 'dismiss' | 'done' | 'test_number' | 'again' | 'handback';

/** True when the error means "this route or read is not there yet" or "not for you": show nothing loud. */
export function isQuietError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404);
}

export function isAccessError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/**
 * M052: the API's refusal code (`{error: 'refused', code}`) as one plain sentence, or null for a code
 * this page does not know (the line for the action is used then).
 */
export function refusalLine(code: string | null | undefined, action: WhatsappAction): string | null {
  switch (code) {
    case 'sender_not_running':
      return 'WhatsApp is not sending yet, so this switch cannot go on. It can once WhatsApp is connected and sending.';
    case 'switch_still_on':
      return 'The New Lead rule can only end while the New Lead question and its test mode are both off.';
    case 'contact_in_text':
      return 'An answer cannot contain a link, an email address or a phone number. Remove it and save again.';
    case 'too_many':
      return action === 'test_number'
        ? 'There are already 10 test numbers. Remove them first, then add this one.'
        : 'At most 200 answers can be in use. Archive one first, then add this one.';
    case 'not_allowed':
      return 'Only an expired invite can be sent again.';
    case 'already_again':
      return 'This invite was already sent again once, so it cannot be sent again.';
    default:
      return null;
  }
}

export function whatsappErrorLine(error: unknown, action: WhatsappAction): string {
  if (error instanceof ApiError && (error.status === 422 || error.code === 'refused')) {
    const line = refusalLine(error.refusal, action);
    if (line !== null) return line;
  }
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

/** M053: the tap switch refused because the server setting (WHATSAPP_TAP_ENABLED) is off. */
export function isNotArmed(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && (error.refusal === 'not_armed' || error.code === 'not_armed');
}

/** The refusal code of a failed reply send, or null. */
export function replyRefusalCode(error: unknown): string | null {
  return error instanceof ApiError ? error.refusal : null;
}

/**
 * M054: a failed reply send as one plain sentence (the text stays in the box). The refusal code
 * decides (design section 1 and 3); without one, the HTTP status does.
 */
export function replySendErrorLine(error: unknown, bot: ReplyBot, count: number, lastInboundLabel: string | null): string {
  if (error instanceof ApiError) {
    const line = replyRefusalLine(error.refusal, bot, count, lastInboundLabel);
    if (line !== null) return line;
    if (error.status === 401 || error.status === 403) return 'Your role cannot reply to this chat.';
    if (error.status === 404) return 'This chat is no longer there. Reload the page.';
    if (error.status === 400) return 'HIKU could not read this reply. Reload the page and try again.';
    if (error.status === 429) return "You're sending a lot. Wait a few minutes.";
  }
  return "The reply didn't go through. Try again in a moment.";
}
