/**
 * The per-agreement wording the consent-template route returns (lib/r1/consent-items.ts,
 * shipped by PR-CT beside migration 0123). PR-3 needs it to answer `consent_items` for BOTH
 * notice audiences, so the contract the route and the web page rely on is pinned here too:
 * every key the 0123 notices require has a label for each audience, in the notice's order.
 * (PR-CT's own test additionally pins these against the migration's rows.)
 */

import { describe, expect, it } from 'vitest';
import {
  R1_CANDIDATE_LOCALE,
  R1_CONSENT_ITEMS,
  R1_MEET_CONSENT_ITEMS,
  R1_STAFF_LOCALE,
  r1ConsentItems,
} from '../lib/r1/consent-items.js';
import {
  R1_LEGACY_CONSENT_RELEASE,
  R1_LEGACY_MEET_CONSENT_RELEASE,
  R1_STAGED_CONSENT_RELEASE,
  R1_STAGED_MEET_CONSENT_RELEASE,
} from '../lib/r1/consent-releases.js';

/** The `required_consents` of both 0123 rows, in order. */
const KEYS = ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'];

describe('r1ConsentItems', () => {
  it('names the two notice audiences by the locales the round column allows', () => {
    expect(R1_CANDIDATE_LOCALE).toBe('en-IN');
    expect(R1_STAFF_LOCALE).toBe('en-IN-x-staff');
    expect(Object.keys(R1_CONSENT_ITEMS).sort()).toEqual(['en-IN', 'en-IN-x-staff']);
  });

  it.each([R1_CANDIDATE_LOCALE, R1_STAFF_LOCALE])(
    'labels every key of the %s notice, in order, as one plain line',
    (locale) => {
      const items = r1ConsentItems(locale, KEYS, R1_LEGACY_CONSENT_RELEASE);
      expect(items?.map((item) => item.type)).toEqual(KEYS);
      for (const item of items ?? []) {
        expect(item.label).toMatch(/^[\x20-\x7e]+$/);
      }
    },
  );

  it('never says the staff dry run may change an application status', () => {
    const staff = JSON.stringify(r1ConsentItems(R1_STAFF_LOCALE, KEYS, R1_LEGACY_CONSENT_RELEASE));
    expect(staff).not.toMatch(/application status/);
    expect(JSON.stringify(r1ConsentItems(R1_CANDIDATE_LOCALE, KEYS, R1_LEGACY_CONSENT_RELEASE))).toMatch(/application status/);
  });

  it('returns nothing, rather than a partial list, for an unknown locale or key', () => {
    expect(r1ConsentItems('hi-IN', KEYS, R1_LEGACY_CONSENT_RELEASE)).toBeNull();
    expect(r1ConsentItems('constructor', KEYS, R1_LEGACY_CONSENT_RELEASE)).toBeNull();
    expect(r1ConsentItems(R1_CANDIDATE_LOCALE, [...KEYS, 'recording'], R1_LEGACY_CONSENT_RELEASE)).toBeNull();
    expect(r1ConsentItems(R1_CANDIDATE_LOCALE, ['recording'], R1_LEGACY_CONSENT_RELEASE)).toBeNull();
  });
});

describe('r1ConsentItems per release (M035 S10, 0149)', () => {
  const recording = (locale: string, version: string): string =>
    r1ConsentItems(locale, KEYS, version)?.find((item) => item.type === 'video_audio_recording')?.label ?? '';

  it.each([R1_LEGACY_CONSENT_RELEASE, R1_STAGED_CONSENT_RELEASE, '2026-10-06.1', '9001'])(
    'keeps the camera-and-voice recording label under %s (shipping 0149 changes nothing)',
    (version) => {
      expect(r1ConsentItems(R1_CANDIDATE_LOCALE, KEYS, version)).toEqual(R1_CONSENT_ITEMS[R1_CANDIDATE_LOCALE]);
      expect(r1ConsentItems(R1_STAFF_LOCALE, KEYS, version)).toEqual(R1_CONSENT_ITEMS[R1_STAFF_LOCALE]);
      expect(recording(R1_CANDIDATE_LOCALE, version)).toBe(
        'I agree to my camera video and voice being recorded for review by the hiring team.',
      );
      expect(recording(R1_STAFF_LOCALE, version)).toBe('I agree to my camera video and voice being recorded for the project team.');
    },
  );

  it.each([R1_LEGACY_MEET_CONSENT_RELEASE, R1_STAGED_MEET_CONSENT_RELEASE])(
    'scopes the camera to the web page under the Meet-aware release %s, for both audiences',
    (version) => {
      expect(recording(R1_CANDIDATE_LOCALE, version)).toBe(
        'I agree to my voice, and my camera video on the interview web page, being recorded '
          + 'for review by the hiring team.',
      );
      expect(recording(R1_STAFF_LOCALE, version)).toBe(
        'I agree to my voice, and my camera video on the interview web page, being recorded for the project team.',
      );
      for (const locale of [R1_CANDIDATE_LOCALE, R1_STAFF_LOCALE]) {
        const meet = r1ConsentItems(locale, KEYS, version) ?? [];
        const plain = R1_CONSENT_ITEMS[locale];
        // Only the recording label differs; every other agreement is word for word the same.
        expect(meet.filter((item, i) => item.label !== plain[i]!.label).map((item) => item.type))
          .toEqual(['video_audio_recording']);
        expect(JSON.stringify(meet)).not.toMatch(/camera video and voice/);
      }
      expect(JSON.stringify(r1ConsentItems(R1_STAFF_LOCALE, KEYS, version))).not.toMatch(/application status|hiring team/);
    },
  );

  it('keeps the Meet items frozen and refuses unknown locales under a Meet release too', () => {
    expect(Object.keys(R1_MEET_CONSENT_ITEMS).sort()).toEqual(['en-IN', 'en-IN-x-staff']);
    expect(Object.isFrozen(R1_MEET_CONSENT_ITEMS)).toBe(true);
    expect(Object.isFrozen(R1_MEET_CONSENT_ITEMS[R1_CANDIDATE_LOCALE])).toBe(true);
    expect(Object.isFrozen(R1_MEET_CONSENT_ITEMS[R1_CANDIDATE_LOCALE]![1])).toBe(true);
    expect(r1ConsentItems('constructor', KEYS, R1_STAGED_MEET_CONSENT_RELEASE)).toBeNull();
    expect(r1ConsentItems(R1_CANDIDATE_LOCALE, ['recording'], R1_STAGED_MEET_CONSENT_RELEASE)).toBeNull();
  });
});
