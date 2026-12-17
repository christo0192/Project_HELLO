/**
 * Ask Hiku: Hiku's own state, for the `hiku.status` tool and `GET /api/hiku/health` (design 1.2 and
 * 2.5, rulings R16, R18, R24, R31). Built on the server from the config and the store only: brain
 * configured, Claude sign-in state, halt, the model, the effort as REQUESTED (R16: never reported),
 * the latest allowance reading clamped to 0..1 for display (R31, `displayUtilization`), whether the
 * allowance is drawing metered overage (R24), today's usage for this user against the R17 budget,
 * and which capabilities are switched on. No text from the model and no candidate data.
 */

import { displayUtilization } from './budget.js';
import { HIKU_CAPABILITIES, HIKU_CONTINUOUS_MIN_RUN_USD, type HikuConfig } from './config.js';
import type { HikuStore } from './store.js';

export interface HikuStatusView {
  brain_configured: boolean;
  login_state: string;
  halted: boolean;
  model: string;
  /** R16: what Hiku asks for; the CLI never reports the effort it used. */
  effort: string;
  allowance: { utilization: number | null; resets_at: string | null; using_overage: boolean | null; stop_at: number; reading: 'present' | 'missing' };
  /**
   * Today's use for this user. Calibration slice 2 (review finding 7): `counts` says how the day is counted. The
   * step engine counts model steps and USD; the continuous engine USD only, with one model run per question (two
   * when a session was rebuilt), so `steps_limit` is null there. `runs_used` is the same number as `steps_used`,
   * named for what it is; a new question needs `usd_needed_to_start` of the day left.
   */
  today: {
    steps_used: number;
    steps_limit: number | null;
    usd_used: number;
    usd_limit: number;
    counts: 'steps_and_usd' | 'usd_only';
    runs_used: number;
    usd_needed_to_start: number;
  } | null;
  capabilities_on: string[];
  /** This user's live actions confirmed but with an outcome nobody could tell yet (S4 review S4). */
  unresolved_actions: number;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export async function buildHikuStatus(input: { config: HikuConfig; store: HikuStore; userId: string; nowMs: number }): Promise<HikuStatusView> {
  const { config, store, userId, nowMs } = input;
  const runtime = await store.getRuntimeState();
  let today: HikuStatusView['today'] = null;
  try {
    const usage = await store.budgetUsage(userId, new Date(nowMs).toISOString());
    const usdOnly = config.engine === 'continuous';
    today = {
      steps_used: usage.userSteps,
      steps_limit: usdOnly ? null : config.budgets.userDailySteps,
      usd_used: round4(usage.userCostUsd),
      usd_limit: config.budgets.userDailyUsd,
      counts: usdOnly ? 'usd_only' : 'steps_and_usd',
      runs_used: usage.userSteps,
      usd_needed_to_start: usdOnly ? HIKU_CONTINUOUS_MIN_RUN_USD : config.budgets.stepMaxUsd,
    };
  } catch {
    today = null;
  }
  let unresolved = 0;
  try {
    unresolved = await store.countUnresolvedActions(userId);
  } catch {
    unresolved = 0;
  }
  const utilization = displayUtilization(runtime, nowMs);
  return {
    brain_configured: config.brain.ready,
    login_state: runtime.loginState,
    halted: runtime.halted,
    model: config.model,
    effort: `requested: ${config.effort}`,
    allowance: {
      utilization: utilization === null ? null : round4(utilization),
      resets_at: utilization === null ? null : runtime.allowanceResetsAt,
      using_overage: runtime.allowanceUsingOverage,
      stop_at: config.allowanceStopAt,
      // Calibration slice 2: a reading the CLI did not give is said, never shown as 0 % (the R18 stop has
      // nothing to act on while it is missing).
      reading: utilization === null ? 'missing' : 'present',
    },
    today,
    capabilities_on: HIKU_CAPABILITIES.filter((c) => config.capabilities[c] === true),
    unresolved_actions: unresolved,
  };
}
