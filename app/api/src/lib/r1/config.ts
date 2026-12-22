/** R1 is deliberately isolated from env.ts: malformed optional R1 config must
 * never prevent the established phone API from booting. */
export type R1ConfigStatus = 'enabled' | 'disabled' | 'invalid';
export interface R1Config { enabled: boolean; status: R1ConfigStatus; reason?: string }

let reported: string | undefined;
function report(reason: string): void {
  if (reported === reason) return;
  reported = reason;
  // Do not include values: configuration can contain secrets in future.
  console.error(`[r1-config] disabled: ${reason}`);
}

/** Lazily inspect the process environment. This function never throws. */
export function getR1Config(source: NodeJS.ProcessEnv = process.env): R1Config {
  const raw = source.R1_ENABLED;
  if (raw === undefined || raw === '' || raw === 'false') return { enabled: false, status: 'disabled' };
  if (raw === 'true') return { enabled: true, status: 'enabled' };
  const reason = 'R1_ENABLED must be either "true" or "false"';
  report(reason);
  return { enabled: false, status: 'invalid', reason };
}

/** Dark until staged admission prerequisites ship. Unknown values stay off. */
export function r1StagedRoleplayEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  const raw = source === process.env ? process.env.R1_STAGED_ROLEPLAY_ENABLED : source.R1_STAGED_ROLEPLAY_ENABLED;
  return raw === 'true';
}

const R1_INDIA_PLAYBOOK_OFF = new Set(['0', 'off', 'false', 'no']);

/**
 * Owner decision 2026-11-20: the R1 post-session scorer follows the IK India sales playbook.
 * On when unset, blank or any value other than 0/off/false/no (trimmed, any case).
 * Never throws; read lazily, never by env.ts.
 */
export function r1IndiaPlaybookEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  const raw: unknown = source === process.env ? process.env.R1_INDIA_PLAYBOOK : source?.R1_INDIA_PLAYBOOK;
  return typeof raw !== 'string' || !R1_INDIA_PLAYBOOK_OFF.has(raw.trim().toLowerCase());
}

/**
 * Owner decision 2026-11-24 (IK offers): referrals to hiring or partner companies and a paid
 * interview-prep add-on are real IK offers for the R1 post-session scorer. On when unset, blank or
 * any value other than 0/off/false/no (trimmed, any case). Never throws; read lazily, never by env.ts.
 */
export function r1IkOffersEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  const raw: unknown = source === process.env ? process.env.R1_IK_OFFERS : source?.R1_IK_OFFERS;
  return typeof raw !== 'string' || !R1_INDIA_PLAYBOOK_OFF.has(raw.trim().toLowerCase());
}

/**
 * Owner decisions 2026-11-26 ("Show and act on it") and 2026-12-02 ("nothing on this should block a
 * verdict candidate side nor the bot side"; a minimum of role-play before scoring): every scored R1
 * interview's verdict is stored, shown and acted on, with the failed checks as warnings, and a
 * role-play under the turn floor is not scored at all (`lib/r1/verdict.ts`). Off restores the
 * old rule: any failed check withholds the verdict (`human_review`) and every role-play is scored.
 * On when unset, blank or any value other than 0/off/false/no (trimmed, any case). Never throws;
 * read lazily, never by env.ts.
 */
export function r1VerdictAlwaysActsEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  const raw: unknown = source === process.env ? process.env.R1_VERDICT_ALWAYS_ACTS : source?.R1_VERDICT_ALWAYS_ACTS;
  return typeof raw !== 'string' || !R1_INDIA_PLAYBOOK_OFF.has(raw.trim().toLowerCase());
}

/** `off | on` switches: on only for "on" (trimmed, any case); unset, blank and anything else is off. */
function switchOn(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

/**
 * Structured Lexy bots, the builder (design v3, section 3.1): on, the `/api/r1-bots` routes answer
 * and `/api/me` says `lexy_bots: true`; off (default), those routes answer 404 `not_enabled`.
 * On only for "on" (trimmed, any case); unset, "off", "staff" and any other value read off.
 * Never throws; read lazily, never by env.ts.
 */
export function r1StructuredBuilderEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return switchOn(source === process.env ? process.env.R1_STRUCTURED_BUILDER : source?.R1_STRUCTURED_BUILDER);
}

/**
 * Structured Lexy interviews (design v3, sections 3.1 and 8.1): on, bots go live, attach to jobs,
 * are chosen on a dashboard send, and the tie sweep runs; off (default), none of that, while rounds
 * already tied or pinned to a bot still run on it. On only for "on" (trimmed, any case); unset,
 * "off", "staff" and any other value read off. Never throws; read lazily, never by env.ts.
 */
export function r1StructuredInterviewsEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return switchOn(source === process.env ? process.env.R1_STRUCTURED_INTERVIEWS : source?.R1_STRUCTURED_INTERVIEWS);
}
