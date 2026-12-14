import { describe, expect, it } from 'vitest';
import { allowanceStops, checkAdmission, displayUtilization } from '../budget.js';
import { hikuTestConfig } from '../config.js';
import { HIKU_TEXT } from '../messages.js';
import { DEFAULT_RUNTIME_STATE, type HikuBudgetUsage, type HikuRuntimeState } from '../store.js';
import { USER_ID } from './helpers.js';

const NOW = Date.parse('2026-12-14T08:00:00Z');
const usage = (over: Partial<HikuBudgetUsage> = {}): HikuBudgetUsage => ({
  dayStart: '', dayEnd: '', userSteps: 0, userCostUsd: 0, globalSteps: 0, globalCostUsd: 0, ...over,
});
const runtime = (over: Partial<HikuRuntimeState> = {}): HikuRuntimeState => ({ ...DEFAULT_RUNTIME_STATE, ...over });

function check(over: { env?: Record<string, string>; role?: 'admin' | 'interviewer' | 'viewer'; runtime?: Partial<HikuRuntimeState>; usage?: Partial<HikuBudgetUsage> | null; userId?: string } = {}) {
  return checkAdmission({
    config: hikuTestConfig(over.env ?? {}),
    userId: over.userId ?? USER_ID,
    role: over.role ?? 'admin',
    runtime: runtime(over.runtime),
    usage: over.usage === null ? null : usage(over.usage ?? {}),
    nowMs: NOW,
  });
}

describe('checkAdmission (design 3.3, 3.6, 3.9; R17, R18, R24, R31)', () => {
  it('admits a pilot admin or interviewer under every limit', () => {
    expect(check()).toEqual({ ok: true });
    expect(check({ role: 'interviewer' })).toEqual({ ok: true });
  });

  const refusals: Array<[string, Parameters<typeof check>[0], string, string]> = [
    ['kill switch', { env: { HIKU_ENABLED: 'false' } }, 'disabled', HIKU_TEXT.switchedOff],
    ['kill switch typo', { env: { HIKU_ENABLED: 'yes' } }, 'disabled', HIKU_TEXT.switchedOff],
    ['not in the pilot list', { env: { HIKU_PILOT_USER_IDS: '99999999-9999-4999-8999-999999999999' } }, 'not_pilot', HIKU_TEXT.switchedOff],
    ['empty pilot list', { env: { HIKU_PILOT_USER_IDS: '' } }, 'not_pilot', HIKU_TEXT.switchedOff],
    ['viewer', { role: 'viewer' }, 'role_not_allowed', HIKU_TEXT.switchedOff],
    ['halted', { runtime: { halted: true, haltedReason: 'automatic: isolation_breach', haltedAt: 'x' } }, 'halted', HIKU_TEXT.switchedOff],
    ['login expired', { runtime: { loginState: 'expired' } }, 'login_expired', HIKU_TEXT.loginExpired],
    ['model unavailable', { runtime: { loginState: 'model_unavailable' } }, 'model_unavailable', HIKU_TEXT.modelUnavailable],
    ['usage limited, no reset known', { runtime: { loginState: 'limited' } }, 'usage_limit', HIKU_TEXT.usageLimit],
    ['allowance at the stop line', { runtime: { allowanceUtilization: 0.95 } }, 'allowance_stop', HIKU_TEXT.usageLimit],
    ['allowance reading above 1 (R31)', { runtime: { allowanceUtilization: 7.5 } }, 'allowance_stop', HIKU_TEXT.usageLimit],
    ['overage (R24)', { runtime: { allowanceUtilization: 0.2, allowanceUsingOverage: true } }, 'overage', HIKU_TEXT.usageLimit],
    ['user steps', { usage: { userSteps: 100 } }, 'user_daily_limit', HIKU_TEXT.userDailyLimit],
    ['user dollars', { usage: { userCostUsd: 5 } }, 'user_daily_limit', HIKU_TEXT.userDailyLimit],
    ['global steps', { usage: { globalSteps: 300 } }, 'global_daily_limit', HIKU_TEXT.globalDailyLimit],
    ['global dollars', { usage: { globalCostUsd: 15.01 } }, 'global_daily_limit', HIKU_TEXT.globalDailyLimit],
  ];
  it.each(refusals)('refuses: %s', (_n, input, code, message) => {
    expect(check(input)).toEqual({ ok: false, code, message });
  });

  it('a lower configured stop line applies', () => {
    expect(check({ env: { HIKU_ALLOWANCE_STOP_AT: '0.5' }, runtime: { allowanceUtilization: 0.5 } })).toMatchObject({ ok: false, code: 'allowance_stop' });
    expect(check({ runtime: { allowanceUtilization: 0.94 } })).toEqual({ ok: true });
  });

  it('a reading whose window has reset is stale and ignored; a limited state lifts after the reset', () => {
    const past = new Date(NOW - 60_000).toISOString();
    const future = new Date(NOW + 60_000).toISOString();
    expect(check({ runtime: { allowanceUtilization: 0.99, allowanceResetsAt: past } })).toEqual({ ok: true });
    expect(check({ runtime: { allowanceUtilization: 0.2, allowanceUsingOverage: true, allowanceResetsAt: past } })).toEqual({ ok: true });
    expect(check({ runtime: { loginState: 'limited', allowanceResetsAt: past } })).toEqual({ ok: true });
    expect(check({ runtime: { loginState: 'limited', allowanceResetsAt: future } })).toMatchObject({ code: 'usage_limit' });
  });

  it('the switch and the pilot list come before everything else', () => {
    expect(check({ env: { HIKU_ENABLED: 'false' }, runtime: { halted: true, haltedReason: 'x', haltedAt: 'x' }, usage: { userSteps: 999 } })).toMatchObject({ code: 'disabled' });
  });

  it('usage null skips only the budgets', () => {
    expect(check({ usage: null })).toEqual({ ok: true });
  });

  it('display utilization is clamped to 0..1 (R31)', () => {
    expect(displayUtilization(runtime({ allowanceUtilization: 3 }), NOW)).toBe(1);
    expect(displayUtilization(runtime({ allowanceUtilization: -1 }), NOW)).toBe(0);
    expect(displayUtilization(runtime({ allowanceUtilization: null }), NOW)).toBe(null);
    expect(allowanceStops(hikuTestConfig(), runtime({ allowanceUtilization: Number.NaN }), NOW)).toBe(false);
  });
});
