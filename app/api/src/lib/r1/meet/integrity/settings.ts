/**
 * The integrity rule settings on the admin R1 settings routes (M044 S02, contracts 9.4):
 * `GET /api/admin/r1/settings` answers `integrity_rules` as the EFFECTIVE rules (every rule id, each
 * with exactly the fields of contracts section 7 plus `calibrating`; the stored null reads as the
 * code defaults, an unreadable rule as its code default with one alert); `PUT` accepts a partial
 * object (only the rules sent change; each sent rule complete), refuses unknown rule ids and values
 * out of range with 400, and merges it in one statement (0173 r1_integrity_set_rules).
 *
 * The settings are read and written whatever `R1_MEET_INTEGRITY` says, so an admin can prepare the
 * rules before the switch is turned on; nothing reads them while it is off.
 */
import { R1_INTEGRITY_SETTINGS_INVALID, resolveR1IntegrityRules } from './rules.js';

export interface R1IntegritySettingsLog {
  error(meta: { readonly error_category: string; readonly error_type?: string }): void;
}

/** The settings row with `integrity_rules` replaced by the effective rules (and the alert). */
export function withEffectiveIntegrityRules<T>(settings: T, log: R1IntegritySettingsLog): T {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return settings;
  const stored = (settings as Record<string, unknown>).integrity_rules;
  const resolved = resolveR1IntegrityRules(stored ?? null);
  if (resolved.invalid !== 'none') log.error({ error_category: R1_INTEGRITY_SETTINGS_INVALID, error_type: resolved.invalid });
  return { ...settings, integrity_rules: resolved.rules };
}

export { parseR1IntegrityRulesPatch } from './rules.js';
