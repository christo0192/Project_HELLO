/**
 * The switch of the ONE consent checkbox on the public booking pages (owner 2026-12-07; ON by
 * default): `R1_MEET_PUBLIC_SINGLE_CONSENT` on the API, read each time the booking pages load the
 * notice (GET /api/r1/book/consent-template).
 *
 *   unset, blank, `on` (trimmed, any case)  on: the notice answer carries `agreement` (the sentence
 *                                           and its id), and the pages show the four points as a
 *                                           list and one checkbox
 *   `off`                                   the kill switch: the answer is byte for byte what it was
 *                                           before this switch, and the pages show the five boxes
 *   anything else                           OFF (fail safe), plus one closed alert
 *                                           `r1_meet_public_single_consent_switch_invalid` per read;
 *                                           the value itself is never logged
 *
 * The switch only decides what the notice answer OFFERS. A booking or re-consent that sends a
 * matching `agreement_id` is accepted whatever it says now, so a page already showing the one box
 * when the switch is turned off still books (agreement.ts). The browser join page and the staff
 * dry run never read it.
 */

/** The alert of a malformed switch value. */
export const R1_MEET_PUBLIC_SINGLE_CONSENT_SWITCH_INVALID = 'r1_meet_public_single_consent_switch_invalid';

export type R1MeetPublicSingleConsentSwitch = { readonly on: boolean; readonly invalid: boolean };

/** The switch as read now (see the header). Never throws. */
export function r1MeetPublicSingleConsentSwitch(
  source: NodeJS.ProcessEnv = process.env,
): R1MeetPublicSingleConsentSwitch {
  try {
    const raw: unknown = source?.R1_MEET_PUBLIC_SINGLE_CONSENT;
    if (raw === undefined || raw === null) return Object.freeze({ on: true, invalid: false });
    if (typeof raw !== 'string') return Object.freeze({ on: false, invalid: true });
    const value = raw.trim().toLowerCase();
    if (value === '' || value === 'on') return Object.freeze({ on: true, invalid: false });
    if (value === 'off') return Object.freeze({ on: false, invalid: false });
    return Object.freeze({ on: false, invalid: true });
  } catch {
    return Object.freeze({ on: false, invalid: true });
  }
}
