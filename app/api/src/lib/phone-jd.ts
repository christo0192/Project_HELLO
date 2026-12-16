/**
 * PHONE_JD_MAX_CHARS: how much of a phone (TA screening) agent's job description Christy reads.
 *
 * ONE number, named the same in every layer, and a test (phone-jd-1500-migration.test.ts) pins
 * that they agree:
 *   - SQL: `get_phone_assessment_state` returns `left(v_role.jd, 1500)` (migration 0215);
 *   - API: this constant (the shortener's hard limit, Hiku's agent tools);
 *   - web: `PHONE_JD_MAX_CHARS` in app/web/src/lib/phone-jd.ts (the editor's counter and Save);
 *   - phone worker: `phone.PHONE_JD_MAX_CHARS` (the prompt keeps exactly that much).
 *
 * CHARACTERS ARE UNICODE CODE POINTS everywhere: Postgres `left()` and Python slicing count them,
 * and so does `jdCharCount` below (JS `.length` would count an emoji twice). A text that is within
 * the limit here is therefore never cut later, emoji included.
 */
export const PHONE_JD_MAX_CHARS = 1500;

/** Characters as Postgres `left()` and Python slicing count them (code points). */
export function jdCharCount(text: string): number {
  return Array.from(text).length;
}
