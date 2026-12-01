import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PHONE_M036_API_CHILDREN, PHONE_SCORER_POLICY_VERSION, bundleSwitchOn, logPhoneBundleApiProfile,
  phoneBundleApiFingerprint, phoneBundleApiProfile, phoneM036BundleOn,
} from '../lib/scorecards/phone-bundle.js';
import { phoneSttScoringEnabled } from '../lib/scorecards/phone-policy.js';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const contract = JSON.parse(read('../../../../config/m036-bundle-profile.json'));

// Pinned in scripts/m036-release-profile.test.mjs too: one canonical text.
const API_ALL_ON = 'bea3-d9d0-57a9-c66b';
const API_ALL_OFF = 'af19-cd98-e4dd-0069';
const ALL_ON = { PHONE_M036_BUNDLE: 'on', PHONE_SCORE_STT_AWARE: 'on', PHONE_DATED_ROLE_FACTS: 'on',
  PHONE_SCORE_CARRIED_ANSWERS: 'on' };

afterEach(() => { vi.unstubAllEnvs(); });

describe('M036 S11 API bundle contract', () => {
  it('mirrors the committed contract table and scorer policy version', () => {
    expect(PHONE_M036_API_CHILDREN.map((c) => ({ name: c.name, slice: c.slice, requires: c.requires, profileRequires: c.profileRequires })))
      .toEqual(contract.apps.api.children);
    expect(PHONE_SCORER_POLICY_VERSION).toBe(contract.scorerPolicyVersion);
    expect(contract.master).toBe('PHONE_M036_BUNDLE');
  });

  it('reads the master once, with the bundle on/off convention', () => {
    for (const value of [undefined, '', 'off', 'false', 'true', '1', 'invalid', 'o n']) {
      expect(bundleSwitchOn(value)).toBe(false);
    }
    for (const value of ['on', ' ON ', '\tOn\n']) expect(bundleSwitchOn(value)).toBe(true);
    vi.stubEnv('PHONE_M036_BUNDLE', ' On ');
    expect(phoneM036BundleOn()).toBe(true);
    vi.stubEnv('PHONE_M036_BUNDLE', 'off');
    expect(phoneM036BundleOn()).toBe(false);
  });

  it('pins the shared fingerprints', () => {
    expect(phoneBundleApiFingerprint(ALL_ON)).toBe(API_ALL_ON);
    expect(phoneBundleApiFingerprint({ PHONE_M036_BUNDLE: 'off', PHONE_SCORE_STT_AWARE: 'off', PHONE_DATED_ROLE_FACTS: 'off',
      PHONE_SCORE_CARRIED_ANSWERS: 'off' })).toBe(API_ALL_OFF);
    expect(phoneBundleApiFingerprint({})).toBe(API_ALL_OFF);
    expect(phoneBundleApiFingerprint({ ...ALL_ON, PHONE_M036_BUNDLE: ' ON ' })).toBe(API_ALL_ON);
  });
});

describe('M036 S11 master and pair rules at the scorer', () => {
  it('master OFF overrides both children; the scorer needs its paired date policy', () => {
    const enabled = (env: Record<string, string>) => {
      vi.unstubAllEnvs();
      for (const [k, v] of Object.entries({ PHONE_M036_BUNDLE: 'off', PHONE_SCORE_STT_AWARE: 'off', PHONE_DATED_ROLE_FACTS: 'off', ...env })) vi.stubEnv(k, v);
      return phoneSttScoringEnabled({ channel: 'phone' });
    };
    expect(enabled(ALL_ON)).toBe(true);
    expect(enabled({ ...ALL_ON, PHONE_M036_BUNDLE: 'off' })).toBe(false);
    expect(enabled({ ...ALL_ON, PHONE_M036_BUNDLE: 'invalid' })).toBe(false);
    expect(enabled({ ...ALL_ON, PHONE_DATED_ROLE_FACTS: 'off' })).toBe(false);
    expect(enabled({ ...ALL_ON, PHONE_SCORE_STT_AWARE: 'off' })).toBe(false);
    expect(enabled({ ...ALL_ON, PHONE_DATED_ROLE_FACTS: 'true' })).toBe(false);
  });

  it('reports supported, master-off and broken-pair profiles by rule id only', () => {
    expect(phoneBundleApiProfile(ALL_ON)).toMatchObject({ status: 'bundle_on', violations: [], fingerprint: API_ALL_ON });
    expect(phoneBundleApiProfile({ ...ALL_ON, PHONE_M036_BUNDLE: 'off' })).toMatchObject({ status: 'bundle_off', violations: [] });
    expect(phoneBundleApiProfile({ PHONE_M036_BUNDLE: 'on' })).toMatchObject({ status: 'bundle_on', violations: [] });
    expect(phoneBundleApiProfile({ ...ALL_ON, PHONE_DATED_ROLE_FACTS: 'off' }))
      .toMatchObject({ status: 'unsupported_profile', violations: ['s05_requires_s09'] });
    expect(phoneBundleApiProfile({ ...ALL_ON, PHONE_SCORE_STT_AWARE: 'off' }))
      .toMatchObject({ status: 'unsupported_profile', violations: ['s09_requires_s05'] });
  });

  it('logs one content-free start-up line plus one line per broken rule', () => {
    const lines: Array<[string, string, Record<string, unknown>]> = [];
    const log = {
      info: (event: string, meta?: Record<string, unknown>) => { lines.push(['info', event, meta ?? {}]); },
      error: (event: string, meta?: Record<string, unknown>) => { lines.push(['error', event, meta ?? {}]); },
    };
    logPhoneBundleApiProfile(log as never, ALL_ON);
    expect(lines).toEqual([['info', 'unknown_event', { error_type: 'phone_m036_bundle_profile',
      error_category: 'bundle_on', phase: 'master_on', schema: API_ALL_ON }]]);
    lines.length = 0;
    logPhoneBundleApiProfile(log as never, { ...ALL_ON, PHONE_DATED_ROLE_FACTS: 'off' });
    expect(lines.map(([level, , meta]) => [level, meta.error_category, meta.rejection_reason])).toEqual([
      ['error', 'unsupported_profile', undefined], ['error', 'dependency_violation', 's05_requires_s09']]);
    expect(JSON.stringify(lines)).not.toContain('PHONE_');
  });

  it('runs the start-up check once at boot, after the listen line', () => {
    const index = read('../index.ts');
    expect(index.match(/logPhoneBundleApiProfile\(startupLogger\)/g)).toHaveLength(1);
    expect(index.indexOf("startupLogger.info('startup_listen'")).toBeLessThan(index.indexOf('logPhoneBundleApiProfile(startupLogger)'));
  });
});
