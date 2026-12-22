/**
 * LiveKitUsageCard (Mission Control > Overview): PR-1 spec 5.3, rules R-W8 and R-W9.
 *
 * The card shows the API's answer, never figures of its own: the plan, the
 * two meters (WebRTC first), the month-end pace or "too early", the calls on
 * LiveKit Cloud, the browser minutes only when there are some, and the
 * footnote. Any failed read or `state: unavailable` shows the unavailable text
 * with a Retry button that asks once more. Rule ids are in the test names;
 * cases the spec states without a rule are X-W.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiError } from '../../../lib/api-client';
import { LiveKitUsageCard } from '../LiveKitUsageCard';

const getLiveKitUsage = vi.hoisted(() => vi.fn());

vi.mock('../../../api', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/api-client')>('../../../lib/api-client');
  return {
    api: { getLiveKitUsage: (...args: unknown[]) => getLiveKitUsage(...args) },
    ApiError: actual.ApiError,
  };
});

const OK = {
  state: 'ok',
  month_start: '2026-12-01',
  computed_at: '2026-12-22T09:00:00.000Z',
  plan_label: 'ship',
  warn_percent: 70,
  alert_percent: 90,
  level: 'ok',
  worst_meter: 'sip',
  webrtc: {
    used_minutes: 5113.0,
    phone_minutes: 5113.0,
    browser_minutes: 0,
    allowance_minutes: 150000,
    percent: 3.4,
    projected_percent: 4.9,
  },
  sip: {
    used_minutes: 2942.0,
    allowance_minutes: 5000,
    percent: 58.8,
    projected_percent: 85.3,
  },
  cloud_calls: 4583,
  live_calls: 2,
  startup_seconds: 19,
};

const UNAVAILABLE = {
  state: 'unavailable',
  month_start: '2026-12-01',
  computed_at: '2026-12-22T09:00:00.000Z',
  reason: 'meter_error',
};

const TITLE = 'LiveKit Cloud usage this month';
const UNAVAILABLE_TEXT =
  'LiveKit Cloud usage could not be checked. Try again in a minute. If this stays, the usage read is broken.';
const FOOTNOTE =
  "Estimated from our own call records, not read from LiveKit. In December 2026 it was within 2% of LiveKit's dashboard. The month follows UTC and resets at 05:30 IST on the 1st. Warnings start at 70% and 90%. Nothing is stopped at 100%.";

function renderCard() {
  return render(
    <MemoryRouter>
      <LiveKitUsageCard />
    </MemoryRouter>,
  );
}

/** The smallest element holding `text` as its whole text content (whitespace-normalised). */
function byWholeText(text: string): HTMLElement {
  const norm = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();
  const all = screen.getAllByText((_content, el) => !!el && norm(el.textContent) === text);
  // The innermost match (no child also matching).
  const inner = all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
  expect(inner.length, `"${text}"`).toBeGreaterThan(0);
  return inner[0]!;
}

async function shown() {
  await screen.findByText(TITLE);
  await waitFor(() => expect(screen.queryByRole('status')?.querySelector('.animate-spin') ?? null).toBeNull());
}

/**
 * The block of one meter: the label's widest ancestor that does not also hold the other meter's
 * label. It must hold the meter's value.
 */
function meterBlock(label: string, value: string, otherLabel: string): HTMLElement {
  let el: HTMLElement = byWholeText(label);
  while (el.parentElement && !(el.parentElement.textContent ?? '').includes(otherLabel)) el = el.parentElement;
  expect(el.contains(byWholeText(value)), `the ${label} block holds ${value}`).toBe(true);
  expect(el.textContent).not.toContain(otherLabel);
  return el;
}

const classesIn = (root: HTMLElement) =>
  [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))].map((e) => e.getAttribute('class') ?? '').join(' ');

beforeEach(() => {
  getLiveKitUsage.mockReset();
  getLiveKitUsage.mockResolvedValue(structuredClone(OK));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LiveKitUsageCard: the ok answer', () => {
  it('X-W reads the usage once and shows the title and the plan', async () => {
    renderCard();
    await shown();
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(byWholeText('Plan: Ship')).toBeInTheDocument();
    expect(getLiveKitUsage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['build', 'Plan: Build (free)'],
    ['custom', 'Plan: Custom'],
  ])('X-W plan %s -> "%s"', async (plan, text) => {
    getLiveKitUsage.mockResolvedValue({ ...structuredClone(OK), plan_label: plan });
    renderCard();
    await shown();
    expect(byWholeText(text)).toBeInTheDocument();
  });

  it('X-W the two meters, WebRTC first, with their exact values', async () => {
    renderCard();
    await shown();
    const webrtc = byWholeText('WebRTC minutes');
    const sip = byWholeText('SIP (phone-line) minutes');
    expect(byWholeText('5,113 of 150,000 (3%)')).toBeInTheDocument();
    expect(byWholeText('2,942 of 5,000 (58%)')).toBeInTheDocument();
    expect(webrtc.compareDocumentPosition(sip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('X-W each meter says its own month-end pace (rounded down)', async () => {
    renderCard();
    await shown();
    const webrtc = meterBlock('WebRTC minutes', '5,113 of 150,000 (3%)', 'SIP (phone-line) minutes');
    const sip = meterBlock('SIP (phone-line) minutes', '2,942 of 5,000 (58%)', 'WebRTC minutes');
    expect(webrtc.textContent).toContain('On pace for 4% by the end of the month.');
    expect(sip.textContent).toContain('On pace for 85% by the end of the month.');
  });

  it('R-W8 projected_percent null -> "Too early in the month to project." under each meter', async () => {
    getLiveKitUsage.mockResolvedValue({
      ...structuredClone(OK),
      webrtc: { ...OK.webrtc, projected_percent: null },
      sip: { ...OK.sip, projected_percent: null },
    });
    renderCard();
    await shown();
    expect(screen.getAllByText('Too early in the month to project.')).toHaveLength(2);
    expect(screen.queryByText(/On pace for/)).not.toBeInTheDocument();
  });

  it('X-W8 a null projection on one meter only says "too early" for that meter', async () => {
    getLiveKitUsage.mockResolvedValue({ ...structuredClone(OK), sip: { ...OK.sip, projected_percent: null } });
    renderCard();
    await shown();
    const sip = meterBlock('SIP (phone-line) minutes', '2,942 of 5,000 (58%)', 'WebRTC minutes');
    expect(sip.textContent).toContain('Too early in the month to project.');
    expect(screen.getAllByText('Too early in the month to project.')).toHaveLength(1);
    expect(byWholeText('On pace for 4% by the end of the month.')).toBeInTheDocument();
  });

  it('R-W9 cloud_calls 4583 -> "Calls on LiveKit Cloud: 4,583"', async () => {
    renderCard();
    await shown();
    expect(byWholeText('Calls on LiveKit Cloud: 4,583')).toBeInTheDocument();
  });

  it('R-W9 the browser line is absent when browser_minutes is 0', async () => {
    renderCard();
    await shown();
    expect(screen.queryByText(/from browser interviews/)).not.toBeInTheDocument();
  });

  it('R-W9 the browser line shows when browser_minutes > 0', async () => {
    getLiveKitUsage.mockResolvedValue({
      ...structuredClone(OK),
      webrtc: { ...OK.webrtc, used_minutes: 5233, browser_minutes: 120 },
    });
    renderCard();
    await shown();
    expect(byWholeText('Includes 120 WebRTC minutes from browser interviews.')).toBeInTheDocument();
  });

  it('X-W the footnote, word for word', async () => {
    renderCard();
    await shown();
    expect(byWholeText(FOOTNOTE)).toBeInTheDocument();
  });

  it('X-W live_calls is not shown', async () => {
    getLiveKitUsage.mockResolvedValue({ ...structuredClone(OK), live_calls: 7 });
    renderCard();
    await shown();
    expect(screen.queryByText(/live call/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\b7\b/)).not.toBeInTheDocument();
  });

  it('X-W a warn meter has a warning bar and an ok meter neither warning nor error', async () => {
    getLiveKitUsage.mockResolvedValue({
      ...structuredClone(OK),
      level: 'warn',
      sip: { ...OK.sip, used_minutes: 3645, percent: 72.9 },
    });
    renderCard();
    await shown();
    const sip = meterBlock('SIP (phone-line) minutes', '3,645 of 5,000 (72%)', 'WebRTC minutes');
    const webrtc = meterBlock('WebRTC minutes', '5,113 of 150,000 (3%)', 'SIP (phone-line) minutes');
    expect(classesIn(sip)).toMatch(/warning/);
    expect(classesIn(sip)).not.toMatch(/error/);
    expect(classesIn(webrtc)).not.toMatch(/warning|error/);
  });

  it('X-W an alert or over meter has an error bar', async () => {
    getLiveKitUsage.mockResolvedValue({
      ...structuredClone(OK),
      level: 'over',
      worst_meter: 'webrtc',
      webrtc: { ...OK.webrtc, used_minutes: 156900, phone_minutes: 156900, percent: 104.6 },
      sip: { ...OK.sip, used_minutes: 4560, percent: 91.2 },
    });
    renderCard();
    await shown();
    const webrtc = meterBlock('WebRTC minutes', '156,900 of 150,000 (104%)', 'SIP (phone-line) minutes');
    const sip = meterBlock('SIP (phone-line) minutes', '4,560 of 5,000 (91%)', 'WebRTC minutes');
    expect(classesIn(webrtc)).toMatch(/error/);
    expect(classesIn(sip)).toMatch(/error/);
  });
});

describe('LiveKitUsageCard: loading and unavailable', () => {
  it('X-W shows the house LoadingPanel while the read is in flight', async () => {
    let settle: (v: unknown) => void = () => {};
    getLiveKitUsage.mockReturnValue(new Promise((r) => { settle = r; }));
    renderCard();
    const status = await screen.findByRole('status');
    expect(status.querySelector('.animate-spin')).not.toBeNull();
    expect(screen.queryByText('Calls on LiveKit Cloud: 4,583')).not.toBeInTheDocument();
    settle(structuredClone(OK));
    expect(await screen.findByText('Calls on LiveKit Cloud: 4,583')).toBeInTheDocument();
  });

  it.each([
    ['state unavailable', () => getLiveKitUsage.mockResolvedValueOnce(structuredClone(UNAVAILABLE))],
    ['a 500', () => getLiveKitUsage.mockRejectedValueOnce(new ApiError('internal', 500))],
    ['a network failure', () => getLiveKitUsage.mockRejectedValueOnce(new TypeError('Failed to fetch'))],
  ])('R-W8 %s -> the unavailable text and a Retry button that asks once more', async (_label, arrange) => {
    arrange();
    renderCard();
    expect(await screen.findByText(UNAVAILABLE_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/Calls on LiveKit Cloud/)).not.toBeInTheDocument();
    expect(getLiveKitUsage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Calls on LiveKit Cloud: 4,583')).toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE_TEXT)).not.toBeInTheDocument();
    // Exactly one new request, not one per render.
    await new Promise((r) => setTimeout(r, 20));
    expect(getLiveKitUsage).toHaveBeenCalledTimes(2);
  });

  it('X-W8 the unavailable text never shows the error message', async () => {
    getLiveKitUsage.mockRejectedValueOnce(new ApiError('pg-internal-detail-7f3a', 500));
    renderCard();
    await screen.findByText(UNAVAILABLE_TEXT);
    expect(document.body.textContent).not.toContain('pg-internal-detail-7f3a');
  });
});

describe('LiveKitUsageCard: a 404 (amendment A6)', () => {
  it('A6 a 404 renders nothing: no title, no error panel, no Retry', async () => {
    getLiveKitUsage.mockRejectedValue(new ApiError('not_found', 404));
    const { container } = renderCard();
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('A6 a 500 still shows the unavailable panel with Retry', async () => {
    getLiveKitUsage.mockRejectedValue(new ApiError('internal', 500));
    renderCard();
    expect(await screen.findByText(UNAVAILABLE_TEXT)).toBeInTheDocument();
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('X-A6 a 400 is not silent: the unavailable panel shows', async () => {
    getLiveKitUsage.mockRejectedValue(new ApiError('bad_request', 400));
    renderCard();
    expect(await screen.findByText(UNAVAILABLE_TEXT)).toBeInTheDocument();
  });
});

describe('LiveKitUsageCard: bar colour follows the API percent (amendment A1)', () => {
  it('X-A1 SIP 89.9 % at level warn has a warning bar, not an error bar', async () => {
    getLiveKitUsage.mockResolvedValue({
      ...structuredClone(OK),
      level: 'warn',
      sip: { ...OK.sip, used_minutes: 4498, percent: 89.9 },
    });
    renderCard();
    await shown();
    const sip = meterBlock('SIP (phone-line) minutes', '4,498 of 5,000 (89%)', 'WebRTC minutes');
    expect(classesIn(sip)).toMatch(/warning/);
    expect(classesIn(sip)).not.toMatch(/error/);
  });
});
