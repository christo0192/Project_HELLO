/**
 * LiveKit Cloud usage warning (0232): the answer of `GET /api/admin/livekit-usage`
 * and the words the shell and Mission Control say about it.
 *
 * The API decides the level (on unrounded percents, at the configured 70 % and
 * 90 % lines); this file only words it. A percent is shown as a whole number,
 * rounded down (72.9 is "72%"), and minutes with en-US grouping ("5,000").
 *
 * A broken meter must never read as "below 70 %": an `unavailable` answer, a
 * failed read or an answer of the wrong shape all say "could not be checked".
 * Nothing here stops anything: calls continue past 100 %.
 */

export type LiveKitUsageLevel = 'ok' | 'warn' | 'alert' | 'over';
export type LiveKitUsageMeterName = 'webrtc' | 'sip';

export interface LiveKitUsageMeter {
  used_minutes: number;
  allowance_minutes: number;
  percent: number;
  /** null in the first 24 hours of the month. */
  projected_percent: number | null;
}

export interface LiveKitWebRtcMeter extends LiveKitUsageMeter {
  phone_minutes: number;
  /** 0 unless the browser lane runs on LiveKit Cloud. */
  browser_minutes: number;
}

export interface LiveKitUsageOk {
  state: 'ok';
  month_start: string;
  computed_at: string;
  plan_label: 'build' | 'ship' | 'custom' | string;
  warn_percent: number;
  alert_percent: number;
  level: LiveKitUsageLevel;
  worst_meter: LiveKitUsageMeterName;
  webrtc: LiveKitWebRtcMeter;
  sip: LiveKitUsageMeter;
  cloud_calls: number;
  live_calls: number;
  startup_seconds: number;
}

export interface LiveKitUsageUnavailable {
  state: 'unavailable';
  month_start: string;
  computed_at: string;
  reason: string;
}

export type LiveKitUsageResponse = LiveKitUsageOk | LiveKitUsageUnavailable;

export interface UsageShellLine {
  text: string;
  tone: 'warning' | 'error';
}

/** The one line for an answer that cannot be read as figures. */
export const USAGE_UNCHECKED_LINE = 'LiveKit Cloud usage could not be checked.';

const LEVELS: readonly LiveKitUsageLevel[] = ['ok', 'warn', 'alert', 'over'];

const METER_WORDS: Record<LiveKitUsageMeterName, string> = {
  webrtc: 'WebRTC minutes',
  sip: 'SIP (phone-line) minutes',
};

const minutesFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/**
 * Whole minutes, rounded down, with en-US grouping: 5113.9 -> "5,113", 150000 -> "150,000".
 * Down, like the percent, so "used of allowance" never shows a share the percent beside it
 * has not reached (3,499.6 of 5,000 reads "3,499 of 5,000 (69%)", not "3,500 ... (69%)").
 */
export function formatMinutes(minutes: number): string {
  return minutesFormat.format(Number.isFinite(minutes) ? Math.floor(Math.max(0, minutes)) : 0);
}

/** A whole percent, rounded down, with its sign: 72.9 -> "72%", 104.6 -> "104%". */
export function formatPercent(percent: number): string {
  const whole = Number.isFinite(percent) ? Math.floor(Math.max(0, percent)) : 0;
  return `${minutesFormat.format(whole)}%`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isMeter(value: unknown): value is LiveKitUsageMeter {
  if (value === null || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return isFiniteNumber(m.used_minutes) && isFiniteNumber(m.allowance_minutes) && isFiniteNumber(m.percent);
}

/** True for an `ok` answer whose figures can be shown (level, worst meter and both meters well formed). */
export function isUsageOk(answer: unknown): answer is LiveKitUsageOk {
  if (answer === null || typeof answer !== 'object') return false;
  const a = answer as Record<string, unknown>;
  return (
    a.state === 'ok' &&
    LEVELS.includes(a.level as LiveKitUsageLevel) &&
    (a.worst_meter === 'webrtc' || a.worst_meter === 'sip') &&
    isMeter(a.webrtc) &&
    isMeter(a.sip)
  );
}

/**
 * The shell's line for an answer, or null when there is nothing to say (both
 * meters below the warning line). Names only the worse meter.
 */
export function usageShellLine(answer: LiveKitUsageResponse | null | undefined): UsageShellLine | null {
  if (!isUsageOk(answer)) return { text: USAGE_UNCHECKED_LINE, tone: 'warning' };
  if (answer.level === 'ok') return null;
  const meter = answer[answer.worst_meter];
  const words = METER_WORDS[answer.worst_meter];
  const allowance = formatMinutes(meter.allowance_minutes);
  const percent = formatPercent(meter.percent);
  if (answer.level === 'warn') {
    return { text: `LiveKit Cloud: ${words} at ${percent} of this month's ${allowance}.`, tone: 'warning' };
  }
  if (answer.level === 'alert') {
    return {
      text: `LiveKit Cloud: ${words} at ${percent} of this month's ${allowance}. Calls continue past 100%.`,
      tone: 'error',
    };
  }
  return {
    text: `LiveKit Cloud: ${words} are over this month's ${allowance} (${percent}). Calls are not stopped.`,
    tone: 'error',
  };
}

/** "Plan: Ship" / "Plan: Build (free)" / "Plan: Custom". */
export function planLine(planLabel: string): string {
  if (planLabel === 'ship') return 'Plan: Ship';
  if (planLabel === 'build') return 'Plan: Build (free)';
  return 'Plan: Custom';
}

const RANK: Record<LiveKitUsageLevel, number> = { ok: 0, warn: 1, alert: 2, over: 3 };

/**
 * One meter's level for its bar. The worse meter takes the API's own level
 * (decided on the unrounded percent). The other applies the API's own
 * thresholds to the API's `percent` (rounded DOWN by the API, spec A1, so it
 * never reaches a line its unrounded value has not) and is never above the
 * API's level. Nothing here re-rounds a figure.
 */
export function meterLevel(answer: LiveKitUsageOk, meter: LiveKitUsageMeterName): LiveKitUsageLevel {
  if (meter === answer.worst_meter) return answer.level;
  const p = answer[meter].percent;
  const own: LiveKitUsageLevel =
    p >= 100 ? 'over' : p >= answer.alert_percent ? 'alert' : p >= answer.warn_percent ? 'warn' : 'ok';
  return RANK[own] > RANK[answer.level] ? answer.level : own;
}

/** "On pace for 84% by the end of the month." or, early in the month, "Too early in the month to project." */
export function projectionLine(projected: number | null | undefined): string {
  if (!isFiniteNumber(projected)) return 'Too early in the month to project.';
  return `On pace for ${formatPercent(projected)} by the end of the month.`;
}
