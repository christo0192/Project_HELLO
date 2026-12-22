/**
 * lib/livekitUsage: the sidebar line and the number formats (PR-1 spec 5.2, rules R-W1..R-W5).
 *
 * The line names only the worse meter (the answer's `worst_meter`). Numbers use
 * en-US grouping (5,000); a percent is shown as a whole number, rounded DOWN
 * (72.9 -> 72). Rule ids are in the test names; cases the spec states without
 * a rule are X-W.
 */
import { describe, expect, it } from 'vitest';
import { formatMinutes, formatPercent, usageShellLine } from './livekitUsage';
import type { LiveKitUsageResponse } from './livekitUsage';

type Level = 'ok' | 'warn' | 'alert' | 'over';

/** An ok answer: Ship allowances, the given level and meter percents. */
function okAnswer(
  level: Level,
  worst: 'sip' | 'webrtc',
  sipPercent: number,
  webrtcPercent: number,
  allowances: { sip?: number; webrtc?: number } = {},
): LiveKitUsageResponse {
  const sipAllowance = allowances.sip ?? 5000;
  const webrtcAllowance = allowances.webrtc ?? 150000;
  return {
    state: 'ok',
    month_start: '2026-12-01',
    computed_at: '2026-12-22T09:00:00.000Z',
    plan_label: 'ship',
    warn_percent: 70,
    alert_percent: 90,
    level,
    worst_meter: worst,
    webrtc: {
      used_minutes: Math.round((webrtcPercent / 100) * webrtcAllowance * 10) / 10,
      phone_minutes: Math.round((webrtcPercent / 100) * webrtcAllowance * 10) / 10,
      browser_minutes: 0,
      allowance_minutes: webrtcAllowance,
      percent: webrtcPercent,
      projected_percent: null,
    },
    sip: {
      used_minutes: Math.round((sipPercent / 100) * sipAllowance * 10) / 10,
      allowance_minutes: sipAllowance,
      percent: sipPercent,
      projected_percent: null,
    },
    cloud_calls: 4583,
    live_calls: 0,
    startup_seconds: 19,
  } as LiveKitUsageResponse;
}

const UNAVAILABLE = {
  state: 'unavailable',
  month_start: '2026-12-01',
  computed_at: '2026-12-22T09:00:00.000Z',
  reason: 'meter_error',
} as LiveKitUsageResponse;

describe('usageShellLine: the spec rules', () => {
  it('R-W1 level ok -> no line', () => {
    expect(usageShellLine(okAnswer('ok', 'sip', 58.8, 3.4))).toBeNull();
  });

  it('R-W2 warn, SIP 72.9 %, allowance 5,000 -> the SIP warning line', () => {
    expect(usageShellLine(okAnswer('warn', 'sip', 72.9, 3.4))).toEqual({
      text: "LiveKit Cloud: SIP (phone-line) minutes at 72% of this month's 5,000.",
      tone: 'warning',
    });
  });

  it('R-W3 alert, WebRTC 91.2 %, allowance 150,000 -> the WebRTC alert line', () => {
    expect(usageShellLine(okAnswer('alert', 'webrtc', 40, 91.2))).toEqual({
      text: "LiveKit Cloud: WebRTC minutes at 91% of this month's 150,000. Calls continue past 100%.",
      tone: 'error',
    });
  });

  it('R-W4 over, SIP 104.6 % -> the SIP over line', () => {
    expect(usageShellLine(okAnswer('over', 'sip', 104.6, 3.4))).toEqual({
      text: "LiveKit Cloud: SIP (phone-line) minutes are over this month's 5,000 (104%). Calls are not stopped.",
      tone: 'error',
    });
  });

  it('R-W5 state unavailable -> could not be checked, warning', () => {
    expect(usageShellLine(UNAVAILABLE)).toEqual({ text: 'LiveKit Cloud usage could not be checked.', tone: 'warning' });
  });
});

describe('usageShellLine: the other variants of the table', () => {
  it('X-W2 warn, worst WebRTC -> the WebRTC warning line', () => {
    expect(usageShellLine(okAnswer('warn', 'webrtc', 40, 72.9))).toEqual({
      text: "LiveKit Cloud: WebRTC minutes at 72% of this month's 150,000.",
      tone: 'warning',
    });
  });

  it('X-W3 alert, worst SIP -> the SIP alert line', () => {
    expect(usageShellLine(okAnswer('alert', 'sip', 91.2, 3.4))).toEqual({
      text: "LiveKit Cloud: SIP (phone-line) minutes at 91% of this month's 5,000. Calls continue past 100%.",
      tone: 'error',
    });
  });

  it('X-W4 over, worst WebRTC -> the WebRTC over line', () => {
    expect(usageShellLine(okAnswer('over', 'webrtc', 40, 104.6))).toEqual({
      text: "LiveKit Cloud: WebRTC minutes are over this month's 150,000 (104%). Calls are not stopped.",
      tone: 'error',
    });
  });

  it('X-W the line names the answer\'s worst meter (the tie goes to SIP)', () => {
    expect(usageShellLine(okAnswer('warn', 'sip', 75, 75))?.text).toBe(
      "LiveKit Cloud: SIP (phone-line) minutes at 75% of this month's 5,000.",
    );
  });

  it('X-W the line follows the level, not the shown percent (69.96 % is shown 69.9 and is ok)', () => {
    expect(usageShellLine(okAnswer('ok', 'sip', 69.9, 3.4))).toBeNull();
  });

  it('A1 warn at 89.9 % (89.96 rounded down by the API) -> "at 89%", warning', () => {
    expect(usageShellLine(okAnswer('warn', 'sip', 89.9, 3.4))).toEqual({
      text: "LiveKit Cloud: SIP (phone-line) minutes at 89% of this month's 5,000.",
      tone: 'warning',
    });
  });

  it('A1 alert at 99.9 % (99.96 rounded down by the API) -> "at 99%", error, calls continue past 100%', () => {
    expect(usageShellLine(okAnswer('alert', 'sip', 99.9, 3.4))).toEqual({
      text: "LiveKit Cloud: SIP (phone-line) minutes at 99% of this month's 5,000. Calls continue past 100%.",
      tone: 'error',
    });
  });

  it('X-A1 exactly 70 % warn and exactly 90 % alert say 70% and 90%', () => {
    expect(usageShellLine(okAnswer('warn', 'sip', 70, 3.4))).toEqual({
      text: "LiveKit Cloud: SIP (phone-line) minutes at 70% of this month's 5,000.",
      tone: 'warning',
    });
    expect(usageShellLine(okAnswer('alert', 'webrtc', 10, 90))).toEqual({
      text: "LiveKit Cloud: WebRTC minutes at 90% of this month's 150,000. Calls continue past 100%.",
      tone: 'error',
    });
  });

  it('X-W the allowance is the answer\'s (a Build plan of 1,000), grouped en-US', () => {
    expect(usageShellLine(okAnswer('warn', 'sip', 80, 10, { sip: 1000, webrtc: 5000 }))?.text).toBe(
      "LiveKit Cloud: SIP (phone-line) minutes at 80% of this month's 1,000.",
    );
    expect(usageShellLine(okAnswer('alert', 'webrtc', 10, 95, { sip: 1000, webrtc: 100000000 }))?.text).toBe(
      "LiveKit Cloud: WebRTC minutes at 95% of this month's 100,000,000. Calls continue past 100%.",
    );
  });

  it('X-W exactly 100 % is over and says 100%', () => {
    expect(usageShellLine(okAnswer('over', 'sip', 100, 3.4))?.text).toBe(
      "LiveKit Cloud: SIP (phone-line) minutes are over this month's 5,000 (100%). Calls are not stopped.",
    );
  });

  it('X-W the rounding is down, never to nearest (89.9 % warn says 89%, not 90%)', () => {
    expect(usageShellLine(okAnswer('warn', 'sip', 89.9, 3.4))?.text).toBe(
      "LiveKit Cloud: SIP (phone-line) minutes at 89% of this month's 5,000.",
    );
  });
});

describe('formatPercent: a whole number, rounded down', () => {
  // The spec gives the shown number, not whether formatPercent itself appends the sign:
  // both '72' and '72%' are accepted; the number is pinned.
  const shown = (p: number) => formatPercent(p).replace(/%$/, '');

  it.each([
    [72.9, '72'],
    [104.6, '104'],
    [91.2, '91'],
    [69.99, '69'],
    [58.8, '58'],
    [85.3, '85'],
    [99.9, '99'],
    [89.9, '89'],
    [3.4, '3'],
    [0, '0'],
    [100, '100'],
    [120, '120'],
  ])('X-W formatPercent(%s) shows %s', (p, want) => {
    expect(shown(p)).toBe(want);
  });

  it('X-W formatPercent groups a large percent en-US', () => {
    expect(shown(1240)).toBe('1,240');
  });
});

describe('formatMinutes: en-US grouping', () => {
  it.each([
    [5113, '5,113'],
    [150000, '150,000'],
    [2942, '2,942'],
    [5000, '5,000'],
    [120, '120'],
    [0, '0'],
    [100000000, '100,000,000'],
  ])('X-W formatMinutes(%s) -> %s', (m, want) => {
    expect(formatMinutes(m)).toBe(want);
  });
});
