/**
 * LiveKit Cloud usage warning (0232, PR-1 of the self-hosted phone server plan).
 *
 * Answers `GET /api/admin/livekit-usage`: month-to-date WebRTC participant
 * minutes and SIP minutes on LiveKit Cloud, against the plan allowances in
 * `screening_v2.livekit_usage_settings`, with a warning level at the
 * configured 70 % / 90 % lines.
 *
 * Invariants:
 *  - Read only. Nothing here stops, pauses or slows a call at any percentage,
 *    including 100 %: the warning is shown, never acted on.
 *  - The phone figures come from ONE SQL function, `livekit_cloud_phone_usage`,
 *    which counts only attempts not stamped `selfhost`. Browser minutes are
 *    added only while the browser lane runs on LiveKit Cloud
 *    (`browserLiveKitEndpoint().target === 'cloud'`); no environment variable
 *    is read here.
 *  - A failed or doubtful read is never shown as "below 70 %": it answers the
 *    `unavailable` shape with a fixed reason code, logs one line with that code
 *    and never the error text, and is not memoised.
 *  - A good answer is memoised in-process for 60 s per UTC month, so an admin
 *    moving between pages costs at most one function call a minute per machine.
 *  - One read at a time (spec A7): a caller arriving while a read for the same
 *    month is running awaits that read; the shared promise is dropped when it
 *    settles.
 */
import { supabase as defaultSupabase } from './supabase.js';
import { browserLiveKitEndpoint, type LiveKitEndpointTarget } from './livekit-endpoints.js';

export type UsageLevel = 'ok' | 'warn' | 'alert' | 'over';
export type UsageMeterName = 'webrtc' | 'sip';
export type UnavailableReason =
  | 'settings_error'
  | 'settings_missing'
  | 'meter_error'
  | 'meter_status'
  | 'browser_error'
  | 'bad_number';

/** The `livekit_usage_settings` columns this read selects. */
export interface LiveKitUsageSettings {
  plan_label: string;
  webrtc_allowance_minutes: number;
  sip_allowance_minutes: number;
  warn_percent: number;
  alert_percent: number;
}

/** The `livekit_cloud_phone_usage` answer when its status is `ok`. */
export interface LiveKitPhoneMeter {
  status?: string;
  month_start?: string;
  startup_seconds: number;
  sip_seconds: number;
  webrtc_seconds: number;
  cloud_calls: number;
  live_calls: number;
}

/** The month's row of `v_webrtc_minutes_estimate` (browser lanes only). */
export interface BrowserEstimateRow {
  r1_minutes: number | string | null;
  legacy_browser_minutes: number | string | null;
}

export interface WebRtcMeterAnswer {
  used_minutes: number;
  phone_minutes: number;
  browser_minutes: number;
  allowance_minutes: number;
  percent: number;
  projected_percent: number | null;
}

export interface SipMeterAnswer {
  used_minutes: number;
  allowance_minutes: number;
  percent: number;
  projected_percent: number | null;
}

export interface LiveKitUsageOk {
  state: 'ok';
  month_start: string;
  computed_at: string;
  plan_label: string;
  warn_percent: number;
  alert_percent: number;
  level: UsageLevel;
  worst_meter: UsageMeterName;
  webrtc: WebRtcMeterAnswer;
  sip: SipMeterAnswer;
  cloud_calls: number;
  live_calls: number;
  startup_seconds: number;
}

export interface LiveKitUsageUnavailable {
  state: 'unavailable';
  month_start: string;
  computed_at: string;
  reason: UnavailableReason;
}

export type LiveKitUsageAnswer = LiveKitUsageOk | LiveKitUsageUnavailable;

/** Thrown by `computeUsage` when a figure is missing or not a finite number. */
export class LiveKitUsageBadNumber extends Error {
  constructor(field: string) {
    super(`livekit usage: ${field} is not a finite number`);
    this.name = 'LiveKitUsageBadNumber';
  }
}

const MEMO_TTL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LEVEL_RANK: Record<UsageLevel, number> = { ok: 0, warn: 1, alert: 2, over: 3 };

/** `YYYY-MM-01` of `now` in UTC (same rule as `currentMonthStart` in routes/r1-hr.ts). */
export function monthStartUtc(now: Date): string {
  return `${now.toISOString().slice(0, 7)}-01`;
}

/**
 * ok below `warn`; warn from `warn` up to `alert`; alert from `alert` up to 100;
 * over at 100 or more. Called with the UNROUNDED percent.
 */
export function levelFor(percent: number, warn: number, alert: number): UsageLevel {
  if (percent >= 100) return 'over';
  if (percent >= alert) return 'alert';
  if (percent >= warn) return 'warn';
  return 'ok';
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * A shown percent, rounded DOWN to one decimal (spec A1): a shown figure must
 * never reach a line the level has not reached (69.96 shows 69.9 at level ok).
 */
function floor1(value: number): number {
  return Math.floor(value * 10) / 10;
}

/** A finite number, or a numeric string PostgREST may send for `numeric`; anything else throws. */
function finite(value: unknown, field: string): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new LiveKitUsageBadNumber(field);
  return n;
}

/**
 * Browser minutes from the month's estimate row. `null`/`undefined` (browser
 * not on Cloud, or no row for the month) is 0. A plain number is taken as the
 * minutes already summed.
 */
function browserMinutesOf(browser: BrowserEstimateRow | number | null | undefined): number {
  if (browser === null || browser === undefined) return 0;
  if (typeof browser === 'number') return finite(browser, 'browser_minutes');
  const r1 = browser.r1_minutes === null || browser.r1_minutes === undefined ? 0 : finite(browser.r1_minutes, 'r1_minutes');
  const legacy =
    browser.legacy_browser_minutes === null || browser.legacy_browser_minutes === undefined
      ? 0
      : finite(browser.legacy_browser_minutes, 'legacy_browser_minutes');
  return r1 + legacy;
}

/**
 * The ok response (spec 4.3) from the settings row, the meter answer, the
 * browser estimate row (or null) and the clock. Throws `LiveKitUsageBadNumber`
 * when any figure is missing, non-finite, or an allowance is not positive.
 */
export function computeUsage(
  settings: LiveKitUsageSettings,
  meter: LiveKitPhoneMeter,
  browser: BrowserEstimateRow | number | null | undefined,
  now: Date,
): LiveKitUsageOk {
  const webrtcAllowance = finite(settings.webrtc_allowance_minutes, 'webrtc_allowance_minutes');
  const sipAllowance = finite(settings.sip_allowance_minutes, 'sip_allowance_minutes');
  const warn = finite(settings.warn_percent, 'warn_percent');
  const alert = finite(settings.alert_percent, 'alert_percent');
  if (webrtcAllowance <= 0) throw new LiveKitUsageBadNumber('webrtc_allowance_minutes');
  if (sipAllowance <= 0) throw new LiveKitUsageBadNumber('sip_allowance_minutes');

  const sipSeconds = finite(meter.sip_seconds, 'sip_seconds');
  const webrtcSeconds = finite(meter.webrtc_seconds, 'webrtc_seconds');
  const cloudCalls = finite(meter.cloud_calls, 'cloud_calls');
  const liveCalls = finite(meter.live_calls, 'live_calls');
  const startupSeconds = finite(meter.startup_seconds, 'startup_seconds');
  const browserMinutes = browserMinutesOf(browser);

  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new LiveKitUsageBadNumber('now');
  const monthStart = monthStartUtc(now);
  const monthStartMs = Date.parse(`${monthStart}T00:00:00.000Z`);
  const nextMonth = new Date(monthStartMs);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const monthMs = nextMonth.getTime() - monthStartMs;
  const elapsedMs = nowMs - monthStartMs;

  // Unrounded figures decide the level; rounded ones are only displayed.
  const sipMinutesRaw = sipSeconds / 60;
  const phoneMinutesRaw = webrtcSeconds / 60;
  // Multiplication first (seconds x 100 over allowance seconds): an exact 57 % stays 57, where
  // (used / allowance) x 100 gives 56.999... and would floor to 56.9 and drop a level at a 57 line.
  const sipPercent = (sipSeconds * 100) / (sipAllowance * 60);
  const webrtcPercent = ((webrtcSeconds + browserMinutes * 60) * 100) / (webrtcAllowance * 60);

  // No projection from less than a day of the month (no division by a near-zero time).
  const project = (percent: number): number | null =>
    elapsedMs < DAY_MS ? null : round1((percent * monthMs) / elapsedMs);

  const sipLevel = levelFor(sipPercent, warn, alert);
  const webrtcLevel = levelFor(webrtcPercent, warn, alert);
  const level = LEVEL_RANK[webrtcLevel] > LEVEL_RANK[sipLevel] ? webrtcLevel : sipLevel;
  const worstMeter: UsageMeterName = webrtcPercent > sipPercent ? 'webrtc' : 'sip';

  const phoneMinutes = round1(phoneMinutesRaw);
  const browserRounded = round1(browserMinutes);
  const answer: LiveKitUsageOk = {
    state: 'ok',
    month_start: monthStart,
    computed_at: now.toISOString(),
    plan_label: String(settings.plan_label),
    warn_percent: warn,
    alert_percent: alert,
    level,
    worst_meter: worstMeter,
    webrtc: {
      used_minutes: round1(phoneMinutes + browserRounded),
      phone_minutes: phoneMinutes,
      browser_minutes: browserRounded,
      allowance_minutes: webrtcAllowance,
      percent: floor1(webrtcPercent),
      projected_percent: project(webrtcPercent),
    },
    sip: {
      used_minutes: round1(sipMinutesRaw),
      allowance_minutes: sipAllowance,
      percent: floor1(sipPercent),
      projected_percent: project(sipPercent),
    },
    cloud_calls: cloudCalls,
    live_calls: liveCalls,
    startup_seconds: startupSeconds,
  };
  return answer;
}

/** What the read needs: the service-role client, the browser lane, and a log line writer. */
export interface LiveKitUsageDeps {
  // Typed loosely on purpose: the real client and a test double both fit.
  supabase: {
    from: (table: string) => any;
    rpc: (fn: string, args: Record<string, unknown>) => any;
  };
  /** Defaults to `browserLiveKitEndpoint().target`, asked at read time. */
  browserTarget?: () => LiveKitEndpointTarget;
  /** Defaults to `console.warn`. Receives `livekit_usage_unavailable reason=<code>` only. */
  log?: (line: string) => void;
}

interface Memo {
  month: string;
  atMs: number;
  answer: LiveKitUsageOk;
}

let memos = new WeakMap<object, Memo>();
/** The read in flight per deps object and month (spec A7); dropped when it settles. */
let inFlight = new WeakMap<object, Map<string, Promise<LiveKitUsageAnswer>>>();

/** The route's dependencies: one stable object, so its memo is shared across requests. */
export const defaultLiveKitUsageDeps: LiveKitUsageDeps = { supabase: defaultSupabase };

/** Clears every memoised answer (tests; an operator never needs it). */
export function resetLiveKitUsageMemo(): void {
  memos = new WeakMap<object, Memo>();
  inFlight = new WeakMap<object, Map<string, Promise<LiveKitUsageAnswer>>>();
}

interface ReadResult {
  data: unknown;
  error: unknown;
}

/** A query's `{ data, error }`; a thrown or rejected call counts as an error. */
async function settle(run: () => unknown): Promise<ReadResult> {
  try {
    const result = (await run()) as Partial<ReadResult> | null | undefined;
    return { data: result?.data ?? null, error: result?.error ?? null };
  } catch (error) {
    return { data: null, error: error ?? new Error('read failed') };
  }
}

/**
 * The usage answer for `now`'s UTC month. A good answer is reused for 60 s for
 * the same month (and the same `deps`); an unavailable answer is never reused.
 * Callers that arrive while a read for the same month is running share it.
 */
export async function readLiveKitUsage(
  deps: LiveKitUsageDeps = defaultLiveKitUsageDeps,
  now: Date = new Date(),
): Promise<LiveKitUsageAnswer> {
  const month = monthStartUtc(now);
  const nowMs = now.getTime();
  const memo = memos.get(deps);
  if (memo && memo.month === month && nowMs - memo.atMs >= 0 && nowMs - memo.atMs < MEMO_TTL_MS) {
    return memo.answer;
  }

  let running = inFlight.get(deps);
  if (!running) {
    running = new Map<string, Promise<LiveKitUsageAnswer>>();
    inFlight.set(deps, running);
  }
  const shared = running.get(month);
  if (shared) return shared;

  const table = running;
  const read = readFresh(deps, month, now).finally(() => {
    if (table.get(month) === read) table.delete(month);
  });
  table.set(month, read);
  return read;
}

/** One read of the three sources (no memo, no sharing); memoises a good answer. */
async function readFresh(deps: LiveKitUsageDeps, month: string, now: Date): Promise<LiveKitUsageAnswer> {
  const nowMs = now.getTime();
  const log = deps.log ?? ((line: string) => console.warn(line));
  const unavailable = (reason: UnavailableReason): LiveKitUsageUnavailable => {
    log(`livekit_usage_unavailable reason=${reason}`);
    return { state: 'unavailable', month_start: month, computed_at: now.toISOString(), reason };
  };

  let browserOnCloud: boolean;
  try {
    browserOnCloud = (deps.browserTarget ?? (() => browserLiveKitEndpoint().target))() === 'cloud';
  } catch {
    return unavailable('browser_error');
  }

  const db = deps.supabase;
  const [settingsRead, meterRead, browserRead] = await Promise.all([
    settle(() =>
      db
        .from('livekit_usage_settings')
        .select('plan_label, webrtc_allowance_minutes, sip_allowance_minutes, warn_percent, alert_percent')
        .eq('singleton', true)
        .maybeSingle(),
    ),
    settle(() => db.rpc('livekit_cloud_phone_usage', { p_month_start: month, p_now: now.toISOString() })),
    browserOnCloud
      ? settle(() =>
          db
            .from('v_webrtc_minutes_estimate')
            .select('r1_minutes, legacy_browser_minutes')
            .eq('month_start', month)
            .maybeSingle(),
        )
      : Promise.resolve<ReadResult>({ data: null, error: null }),
  ]);

  if (settingsRead.error) return unavailable('settings_error');
  if (settingsRead.data === null || typeof settingsRead.data !== 'object') return unavailable('settings_missing');
  if (meterRead.error) return unavailable('meter_error');
  const meter = meterRead.data as LiveKitPhoneMeter | null;
  if (meter === null || typeof meter !== 'object' || meter.status !== 'ok') return unavailable('meter_status');
  if (browserRead.error) return unavailable('browser_error');

  let answer: LiveKitUsageOk;
  try {
    answer = computeUsage(
      settingsRead.data as LiveKitUsageSettings,
      meter,
      browserOnCloud ? (browserRead.data as BrowserEstimateRow | null) : null,
      now,
    );
  } catch {
    return unavailable('bad_number');
  }

  memos.set(deps, { month, atMs: nowMs, answer });
  return answer;
}
