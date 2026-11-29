/**
 * lib/r1/consent-releases.ts: the R1 consent notice releases the API must tell apart (M035 S10).
 *
 * The one place in the API for their version strings. They mirror the migrations: 0129 and 0148
 * name the two plain releases, and 0149's `r1_consent_release_for` names all four. The notice in
 * force is always one corner of this square (0149), chosen only by the owner's paused functions:
 *
 *                     Meet wording off        Meet wording on
 *   legacy (30 min)   2026-10-16.1 (0129)     2026-12-03.1 (0149)
 *   staged (35 min)   2026-12-02.1 (0148)     2026-12-03.2 (0149)
 *
 * Nothing here decides which one is in force: every reader takes the greatest ACTIVE version, as
 * admission does. These constants only say what a version MEANS: which length it states (the
 * staged gate, staged-readiness.ts) and whether it describes the Google Meet (the recording label
 * shown at the point of consent, consent-items.ts). A bump at merge time changes this file, 0149's
 * `r1_consent_release_for` and the web's `R1_MEET_NOTICE_RELEASES`, together.
 */

/** 0129: the browser-only notice, "about 30 minutes". */
export const R1_LEGACY_CONSENT_RELEASE = '2026-10-16.1';
/** 0148: the browser-only notice, "about 35 minutes" (the staged role-play). */
export const R1_STAGED_CONSENT_RELEASE = '2026-12-02.1';
/** 0149: the Meet-aware notice, "about 30 minutes". LEGAL DRAFT: shipped inactive. */
export const R1_LEGACY_MEET_CONSENT_RELEASE = '2026-12-03.1';
/** 0149: the Meet-aware notice, "about 35 minutes". LEGAL DRAFT: shipped inactive. */
export const R1_STAGED_MEET_CONSENT_RELEASE = '2026-12-03.2';

/** The releases that say "about 35 minutes": the staged role-play may run under either. */
export const R1_STAGED_CONSENT_RELEASES: readonly string[] = Object.freeze([
  R1_STAGED_CONSENT_RELEASE,
  R1_STAGED_MEET_CONSENT_RELEASE,
]);

/** The releases that describe the Google Meet interview as well as the browser one. */
export const R1_MEET_CONSENT_RELEASES: readonly string[] = Object.freeze([
  R1_LEGACY_MEET_CONSENT_RELEASE,
  R1_STAGED_MEET_CONSENT_RELEASE,
]);

export function isR1StagedConsentRelease(version: string): boolean {
  return R1_STAGED_CONSENT_RELEASES.includes(version);
}

export function isR1MeetConsentRelease(version: string): boolean {
  return R1_MEET_CONSENT_RELEASES.includes(version);
}
