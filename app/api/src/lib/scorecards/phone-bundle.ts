/**
 * M036 S11: the ONE API reader of the phone bundle master switch, the API's
 * bundle children and their dependency rules. No database, provider or clock.
 *
 * `PHONE_M036_BUNDLE` is one LOGICAL kill switch across the voice worker and
 * this API; there is no atomic cross-app variable, so each app enforces its
 * own half and `scripts/m036-release-profile.mjs` validates both profiles
 * together. Mirrors `config/m036-bundle-profile.json` (pinned by tests).
 */
import { createHash } from 'node:crypto';
import type { createLogger } from '../logger.js';

export const PHONE_M036_MASTER = 'PHONE_M036_BUNDLE';

/**
 * Version of the future-assessment scorer policy the bundle activates. Bumped
 * with every change to the policy text (phone-policy.ts), so the start-up
 * fingerprint names the policy a deployment scores with. v2 (2026-12-01): the
 * scorecard's typed role requirements are verified; no role-facts profile is
 * printed.
 */
export const PHONE_SCORER_POLICY_VERSION = 'phone-evidence-v2';

/** The bundle's on/off convention: trimmed, case-insensitive `on`. */
export function bundleSwitchOn(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'on';
}

/** The one API reader of the master. Unset/empty/off/false/invalid = OFF. */
export function phoneM036BundleOn(): boolean {
  return bundleSwitchOn(process.env.PHONE_M036_BUNDLE);
}

export interface PhoneBundleChild {
  readonly name: string;
  readonly slice: string;
  /** Enforced in code at the point of use. */
  readonly requires: readonly string[];
  /** Enforced by the operator profile (supported surgical states). */
  readonly profileRequires: readonly string[];
}

/**
 * The API children. `PHONE_DATED_ROLE_FACTS` mirrors the voice worker's date
 * policy: the STT-aware scorer (S05) runs only while the date policy it was
 * qualified with (S09) is on, so the two revert together.
 */
export const PHONE_M036_API_CHILDREN: readonly PhoneBundleChild[] = [
  { name: 'PHONE_SCORE_STT_AWARE', slice: 'S05', requires: ['PHONE_DATED_ROLE_FACTS'], profileRequires: [] },
  { name: 'PHONE_DATED_ROLE_FACTS', slice: 'S09', requires: [], profileRequires: ['PHONE_SCORE_STT_AWARE'] },
  // M036 lane E: the API half of S01 (carried continuations count toward the
  // evidence grade). No rule: with the voice S01 guard off nothing is carried,
  // so this child is then inert.
  { name: 'PHONE_SCORE_CARRIED_ANSWERS', slice: 'S01', requires: [], profileRequires: [] },
];

type Env = Readonly<Record<string, string | undefined>>;

export interface PhoneBundleApiProfile {
  readonly status: 'bundle_off' | 'bundle_on' | 'unsupported_profile';
  readonly master: boolean;
  readonly requested: readonly string[];
  readonly violations: readonly string[];
  readonly fingerprint: string;
}

/** Same canonical text and grouping as the voice worker's fingerprint. */
export function phoneBundleApiFingerprint(env: Env): string {
  const lines = [`${PHONE_M036_MASTER}=${bundleSwitchOn(env[PHONE_M036_MASTER]) ? 'on' : 'off'}`];
  for (const child of PHONE_M036_API_CHILDREN) {
    lines.push(`${child.name}=${bundleSwitchOn(env[child.name]) ? 'on' : 'off'}`);
  }
  lines.push(`SCORER_POLICY=${PHONE_SCORER_POLICY_VERSION}`);
  const digest = createHash('sha256').update(`${[...lines].sort().join('\n')}\n`).digest('hex').slice(0, 16);
  return digest.match(/.{4}/g)!.join('-');
}

/** Content-free profile check (names never logged; rule ids and status only). */
export function phoneBundleApiProfile(env: Env = process.env): PhoneBundleApiProfile {
  const master = bundleSwitchOn(env[PHONE_M036_MASTER]);
  const requested = PHONE_M036_API_CHILDREN.filter((c) => bundleSwitchOn(env[c.name])).map((c) => c.name);
  const violations: string[] = [];
  if (master) {
    const bySlice = new Map(PHONE_M036_API_CHILDREN.map((c) => [c.name, c.slice.toLowerCase()]));
    for (const child of PHONE_M036_API_CHILDREN) {
      if (!requested.includes(child.name)) continue;
      for (const prerequisite of [...child.requires, ...child.profileRequires]) {
        if (!requested.includes(prerequisite)) {
          violations.push(`${child.slice.toLowerCase()}_requires_${bySlice.get(prerequisite)}`);
        }
      }
    }
  }
  return {
    status: violations.length ? 'unsupported_profile' : master ? 'bundle_on' : 'bundle_off',
    master,
    requested,
    violations,
    fingerprint: phoneBundleApiFingerprint(env),
  };
}

type StartupLog = Pick<ReturnType<typeof createLogger>, 'info' | 'error'>;

/** One start-up line (plus one per broken rule); never changes behaviour. */
export function logPhoneBundleApiProfile(log: StartupLog, env: Env = process.env): PhoneBundleApiProfile {
  const profile = phoneBundleApiProfile(env);
  const line = {
    error_type: 'phone_m036_bundle_profile',
    error_category: profile.status,
    phase: profile.master ? 'master_on' : 'master_off',
    schema: profile.fingerprint,
  };
  if (profile.status === 'unsupported_profile') log.error('unknown_event', line);
  else log.info('unknown_event', line);
  for (const rule of profile.violations) {
    log.error('unknown_event', {
      error_type: 'phone_m036_bundle_profile', error_category: 'dependency_violation', rejection_reason: rule,
    });
  }
  return profile;
}
