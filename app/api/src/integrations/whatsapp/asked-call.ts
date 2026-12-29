/**
 * whatsapp/asked-call.ts: a call the candidate asks for after their earlier calls are over (0268).
 *
 * Their round has ended without a finished screening, they write, and a waiting round is open: nothing dials it, and it
 * can be called as soon as they ask. The claim then says `call: 'ended', ask: true`, and the turn's state is `call_ask`:
 * she may offer a call now or at a time they choose, and never says that she will call anyway.
 */

/** Christy's turn state while a waiting round is open (natural-turns.ts). */
export const CALL_ASK_STATE = 'call_ask';

/** What the model is told in that state. Never shown to a candidate. `now`: Call me now can be offered at this moment. */
export function callAskStatus(now: boolean): string {
  return 'Your earlier calls to this candidate are over, and the screening call is still to be done. No call is planned. If they want it, '
    + `they can have it ${now ? 'now or at a time they choose' : 'at a time they choose. You cannot call right now'}. `
    + 'Never say or hint that you will call unless they ask for it.';
}

/** TAP_RULE for that state: without "you will call them whether or not they tap", which is not true here. */
export const TAP_RULE_ASK =
  'The candidate can tap Call me now or simply type "call me now" to get your call now. You may say so in '
  + 'your own words when it helps, never in every message (rule 12). When they want the call now or say they '
  + 'are free now, action "now" (code sends the button). Never give a number of minutes or hours. '
  + 'You call only when they ask for it: never say or imply that you will call them anyway.';

const TELLS = /^(?:tap_calling|tap_soon|tap_out_of_hours|tap_tomorrow|tap_booked|yes_in_hours|yes_soon|yes_out_of_hours|tomorrow|nat_ack|nat_when_call|nat_soft|bkcancelled|(?:bkok|bkmoved|bkhave|bktaken)_[0-9]{12})$/;

/**
 * This reply tells them that a call will come (0268 `whatsapp_reply_tells`, the same list). The call they asked for goes
 * out only after it was sent, so the dialler is woken then.
 */
export function tellsOfACall(code: string | null | undefined): boolean {
  return typeof code === 'string' && TELLS.test(code);
}
