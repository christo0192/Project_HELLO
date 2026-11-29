/**
 * lib/r1/staged-readiness.ts — may a staged R1 role-play start? (M037 S09)
 *
 * The staged role-play runs 25 minutes and the interview about 35 (owner 2026-11-28: "25 min role
 * play or more is fine."). With R1_STAGED_ROLEPLAY_ENABLED on, the API advertises that length and
 * hands the worker `roleplay_mode: "staged_v1"`, but ONLY while the database is ready for it:
 *
 *   - the admission hold is 85 participant-minutes (0147; a hold of 85 is only possible once 0147's
 *     widened CHECKs, and with them the 2490 s usage bound, are in place), and
 *   - the notice in force (the greatest ACTIVE release, the one admission accepts) says "about 35
 *     minutes", for both audiences: 0148's 2026-12-02.1, or 0149's staged Meet notice 2026-12-03.2
 *     once the owner has switched the Meet wording on (consent-releases.ts).
 *
 * Both change only together, in the paused activation (`r1_set_staged_rollout('staged')`). Until
 * then the flag alone starts nothing: the candidate status says paused, a new attempt is refused
 * and the worker's context is refused, so no candidate is shown one length and given another.
 * Any read failure is "not ready" (fail closed). With the flag off nothing here is read at all.
 */

import type { supabase } from '../supabase.js';
import { isR1StagedConsentRelease } from './consent-releases.js';

type Db = typeof supabase;

/** 0148's release. It must sort after every release before it (the newest active one wins). */
export { R1_STAGED_CONSENT_RELEASE } from './consent-releases.js';
/** 0147's staged admission hold (two participants x 2490 s, rounded up with headroom). */
export const R1_STAGED_HOLD_MINUTES = 85;
/** The two audiences whose notices ship together (0123). */
const AUDIENCES = ['en-IN', 'en-IN-x-staff'] as const;

export type R1StagedReadiness =
  | { ready: true }
  | { ready: false; reason: 'unreadable' | 'hold_not_staged' | 'notice_not_staged' };

/** Never throws: a failed or odd read answers `unreadable`, which is not ready. */
export async function readR1StagedReadiness(db: Db): Promise<R1StagedReadiness> {
  try {
    const [settings, templates] = await Promise.all([
      db.from('r1_settings').select('admission_hold_minutes').eq('singleton', true).maybeSingle(),
      db.from('interview_round_consent_templates').select('version, locale').eq('is_active', true),
    ]);
    if (settings.error || templates.error || !Array.isArray(templates.data)) {
      return { ready: false, reason: 'unreadable' };
    }
    const hold = (settings.data as { admission_hold_minutes?: unknown } | null)?.admission_hold_minutes;
    if (hold !== R1_STAGED_HOLD_MINUTES) return { ready: false, reason: 'hold_not_staged' };
    const rows = templates.data as Array<{ version?: unknown; locale?: unknown }>;
    let newest: string | null = null;
    for (const row of rows) {
      if (typeof row.version !== 'string') return { ready: false, reason: 'unreadable' };
      if (newest === null || row.version > newest) newest = row.version;
    }
    const inForce = (locale: string) =>
      rows.some((row) => row.version === newest && row.locale === locale);
    if (newest === null || !isR1StagedConsentRelease(newest) || !AUDIENCES.every(inForce)) {
      return { ready: false, reason: 'notice_not_staged' };
    }
    return { ready: true };
  } catch {
    return { ready: false, reason: 'unreadable' };
  }
}
