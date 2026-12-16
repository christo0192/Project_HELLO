/**
 * PHONE_JD_MAX_CHARS: how much of a phone (TA screening) agent's job description Christy reads.
 * The same number as the API (app/api/src/lib/phone-jd.ts), migration 0215
 * (`left(v_role.jd, 1500)`) and the phone worker (`phone.PHONE_JD_MAX_CHARS`); an API test pins
 * that they agree.
 *
 * Counted in Unicode code points, as Postgres `left()` and Python count them, so a text this
 * editor calls "within the limit" is never cut later (an emoji is one character, not two).
 */
export const PHONE_JD_MAX_CHARS = 1500;

export function jdCharCount(text: string): number {
  return Array.from(text).length;
}

/** "1,500": the counter and messages use the same grouping everywhere. */
export function formatChars(n: number): string {
  return n.toLocaleString('en-US');
}
