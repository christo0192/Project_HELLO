/**
 * Ask Hiku: the checks run before a turn starts and again before every model step.
 *
 * In order, the first that fails decides (with the exact user wording of design 3.3 / 3.6 / 8.3):
 *   1. kill switch `HIKU_ENABLED`                      -> disabled          (the routes 404 before this)
 *   2. pilot list `HIKU_PILOT_USER_IDS`                -> not_pilot         (the routes 404 before this)
 *   3. role: chat needs interviewer or admin (D11)     -> role_not_allowed
 *   4. automatic halt (3.9)                            -> halted            "Hiku is switched off right now."
 *   5. sign-in state: expired / model_unavailable / limited (3.3; "limited" lifts once the reported
 *      allowance window has reset, else when a later probe or step sets it back)
 *   6. allowance at or above HIKU_ALLOWANCE_STOP_AT (R18; R31: any odd reading at or above it stops)
 *   7. the allowance is being drawn from metered overage (R24)
 *   8. per user per IST day: 100 steps or 5 estimated USD (R17), one step cap kept in reserve (R32)
 *   9. everyone per IST day: 300 steps or 15 estimated USD (R17), same reserve
 * An allowance reading whose window has already reset (`resets_at` in the past) is stale and ignored.
 */

import { isPilotUser, type HikuConfig } from './config.js';
import { HIKU_TEXT } from './messages.js';
import type { HikuBudgetUsage, HikuRuntimeState } from './store.js';
import type { HikuStaffRole } from './tools/registry.js';

export type HikuAdmissionCode =
  | 'disabled'
  | 'not_pilot'
  | 'role_not_allowed'
  | 'halted'
  | 'login_expired'
  | 'model_unavailable'
  | 'usage_limit'
  | 'allowance_stop'
  | 'overage'
  | 'user_daily_limit'
  | 'global_daily_limit';

export type HikuAdmission =
  | { ok: true }
  | { ok: false; code: HikuAdmissionCode; message: string };

export interface HikuAdmissionInput {
  config: HikuConfig;
  userId: string;
  role: HikuStaffRole;
  runtime: HikuRuntimeState;
  /** Today's usage; null skips the budget checks (only for the cheapest pre-checks). */
  usage: HikuBudgetUsage | null;
  nowMs: number;
  /**
   * Calibration slice 2 (decision 4): the continuous engine counts USD only (one step row per question is
   * not a step), and a run needs at least this much of the day left (its own cap is then what is left).
   */
  usdOnly?: { reserveUsd: number };
}

/** Whether an allowance reading still describes the current window. */
export function allowanceReadingIsCurrent(runtime: HikuRuntimeState, nowMs: number): boolean {
  if (!runtime.allowanceResetsAt) return true;
  const resets = Date.parse(runtime.allowanceResetsAt);
  return !Number.isFinite(resets) || nowMs < resets;
}

/** R31: the utilization clamped to 0..1 for display (null when there is no current reading). */
export function displayUtilization(runtime: HikuRuntimeState, nowMs: number): number | null {
  const u = runtime.allowanceUtilization;
  if (typeof u !== 'number' || !Number.isFinite(u) || !allowanceReadingIsCurrent(runtime, nowMs)) return null;
  return Math.min(1, Math.max(0, u));
}

/** R18 + R31: a current reading at or above the stop line (any value above 1 included). */
export function allowanceStops(config: HikuConfig, runtime: HikuRuntimeState, nowMs: number): boolean {
  const u = runtime.allowanceUtilization;
  if (typeof u !== 'number' || !Number.isFinite(u)) return false;
  return allowanceReadingIsCurrent(runtime, nowMs) && u >= config.allowanceStopAt;
}

function refuse(code: HikuAdmissionCode, message: string): HikuAdmission {
  return { ok: false, code, message };
}

export function checkAdmission(input: HikuAdmissionInput): HikuAdmission {
  const { config, runtime, usage, nowMs } = input;
  if (!config.enabled) return refuse('disabled', HIKU_TEXT.switchedOff);
  if (!isPilotUser(config, input.userId)) return refuse('not_pilot', HIKU_TEXT.switchedOff);
  if (input.role !== 'admin' && input.role !== 'interviewer') return refuse('role_not_allowed', HIKU_TEXT.switchedOff);
  if (runtime.halted) return refuse('halted', HIKU_TEXT.switchedOff);

  if (runtime.loginState === 'expired') return refuse('login_expired', HIKU_TEXT.loginExpired);
  if (runtime.loginState === 'model_unavailable') return refuse('model_unavailable', HIKU_TEXT.modelUnavailable);
  if (runtime.loginState === 'limited') {
    const resets = runtime.allowanceResetsAt ? Date.parse(runtime.allowanceResetsAt) : Number.NaN;
    if (!(Number.isFinite(resets) && nowMs >= resets)) return refuse('usage_limit', HIKU_TEXT.usageLimit);
  }
  if (allowanceStops(config, runtime, nowMs)) return refuse('allowance_stop', HIKU_TEXT.usageLimit);
  if (runtime.allowanceUsingOverage === true && allowanceReadingIsCurrent(runtime, nowMs)) {
    return refuse('overage', HIKU_TEXT.usageLimit);
  }

  if (usage) {
    // R32: the next step may cost up to the per-step cap, so a step starts only when even that worst
    // case stays within the day's USD budget (it can never be overshot, failed steps included).
    const reserve = input.usdOnly ? input.usdOnly.reserveUsd : config.budgets.stepMaxUsd;
    const countSteps = !input.usdOnly;
    if ((countSteps && usage.userSteps >= config.budgets.userDailySteps) || usage.userCostUsd + reserve > config.budgets.userDailyUsd + 1e-9) {
      return refuse('user_daily_limit', HIKU_TEXT.userDailyLimit);
    }
    if ((countSteps && usage.globalSteps >= config.budgets.globalDailySteps) || usage.globalCostUsd + reserve > config.budgets.globalDailyUsd + 1e-9) {
      return refuse('global_daily_limit', HIKU_TEXT.globalDailyLimit);
    }
  }
  return { ok: true };
}
