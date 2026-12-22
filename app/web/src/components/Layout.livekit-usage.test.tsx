/**
 * Layout: the LiveKit Cloud usage line (PR-1 spec 5.1 / 5.2, rules R-W5 (failed reads), R-W6, R-W7).
 *
 * `useLiveKitUsageLine(role, pathname, prefix)` is modelled on the calling-halt
 * line: admins only, read on arrival, on a route change and when the tab comes
 * back, at most once per RECHECK_MIN_INTERVAL_MS (15 s), no polling. Unlike the
 * halt line, a failed read SAYS so ("could not be checked"): a broken meter must
 * never look like "below 70 %". 401/403 and (amendment A6) 404 say nothing. The line sits directly under
 * the halt line, on desktop in the sidebar and on a narrow screen under the top
 * bar, with role="status", coloured text-warning-text (tone warning) or
 * text-error-text (tone error).
 *
 * The shell is rendered without the query provider, as in Layout.test.tsx, so
 * every read reaches the api (no cache in between). Rule ids are in the test
 * names; cases the spec states without a rule are X-W.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Layout } from './Layout';
import { ApiError } from '../lib/api-client';
import { resetPhoneHaltReadForTests } from '../lib/phone-halt-read';

const mockListR1Queue = vi.hoisted(() => vi.fn());
const { getPhoneHealth, getPhoneHaltState, getLiveKitUsage } = vi.hoisted(() => ({
  getPhoneHealth: vi.fn(),
  getPhoneHaltState: vi.fn(),
  getLiveKitUsage: vi.fn(),
}));

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return {
    api: {
      status: () => Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' }),
      listR1Queue: (...args: unknown[]) => mockListR1Queue(...args),
      getPhoneHealth: (...args: unknown[]) => getPhoneHealth(...args),
      getPhoneHaltState: (...args: unknown[]) => getPhoneHaltState(...args),
      getLiveKitUsage: (...args: unknown[]) => getLiveKitUsage(...args),
    },
    ApiError: actual.ApiError,
  };
});

type MockAuth = {
  user: { id: string; email: string } | null;
  signOut: ReturnType<typeof vi.fn>;
  isAuthenticated: boolean;
  role: 'admin' | 'interviewer' | 'viewer' | null;
};

let mockAuth: MockAuth;

vi.mock('../lib/auth', () => ({
  useAuth: () => mockAuth,
}));

function setAuth(overrides: Partial<MockAuth> = {}) {
  mockAuth = {
    user: { id: 'u1', email: 'admin@example.com' },
    signOut: vi.fn(),
    isAuthenticated: true,
    role: 'admin',
    ...overrides,
  };
}

function renderLayout(initialEntry = '/dashboard') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Layout />
    </MemoryRouter>,
  );
}

function desktop() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
  });
}

const phoneHealth = (halted: boolean, haltReason: string | null = null) => ({
  ok: true,
  enabled: true,
  status: 'ok',
  reasons: [],
  admission: { control_present: true, halted, halt_reason: haltReason },
});

type Level = 'ok' | 'warn' | 'alert' | 'over';
function usage(level: Level, worst: 'sip' | 'webrtc' = 'sip', sipPercent = 58.8, webrtcPercent = 3.4) {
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
      used_minutes: (webrtcPercent / 100) * 150000,
      phone_minutes: (webrtcPercent / 100) * 150000,
      browser_minutes: 0,
      allowance_minutes: 150000,
      percent: webrtcPercent,
      projected_percent: null,
    },
    sip: { used_minutes: (sipPercent / 100) * 5000, allowance_minutes: 5000, percent: sipPercent, projected_percent: null },
    cloud_calls: 4583,
    live_calls: 0,
    startup_seconds: 19,
  };
}

const WARN_SIP = "LiveKit Cloud: SIP (phone-line) minutes at 72% of this month's 5,000.";
const ALERT_WEBRTC = "LiveKit Cloud: WebRTC minutes at 91% of this month's 150,000. Calls continue past 100%.";
const OVER_SIP = "LiveKit Cloud: SIP (phone-line) minutes are over this month's 5,000 (104%). Calls are not stopped.";
const UNCHECKED = 'LiveKit Cloud usage could not be checked.';
const PAUSED = 'Calling halted — operator pause';

/** Moves the clock past the shortest gap between two automatic reads (15 s). */
function pastTheGap() {
  const later = Date.now() + 16_000;
  vi.spyOn(Date, 'now').mockReturnValue(later);
}

beforeEach(() => {
  setAuth();
  mockListR1Queue.mockReset();
  mockListR1Queue.mockResolvedValue({ r1_deployed: false, total: 0, rounds: [] });
  getPhoneHealth.mockReset();
  getPhoneHealth.mockResolvedValue(phoneHealth(false));
  resetPhoneHaltReadForTests();
  getPhoneHaltState.mockReset();
  getPhoneHaltState.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404 }));
  getLiveKitUsage.mockReset();
  getLiveKitUsage.mockResolvedValue(usage('ok'));
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'matchMedia');
});

describe('R-W6 who is asked, and how often', () => {
  it.each(['interviewer', 'viewer'] as const)('R-W6 %s: no request, no line', async (role) => {
    setAuth({ role });
    getLiveKitUsage.mockResolvedValue(usage('over', 'sip', 104.6));
    renderLayout();
    expect(await screen.findByText('Online')).toBeInTheDocument();
    // Give any effect a chance to run.
    await new Promise((r) => setTimeout(r, 20));
    expect(getLiveKitUsage).not.toHaveBeenCalled();
    expect(screen.queryByText(/LiveKit Cloud/)).not.toBeInTheDocument();
  });

  it('X-W6 signed out (no role): no request, no line', async () => {
    setAuth({ role: null, user: null, isAuthenticated: false });
    renderLayout();
    await new Promise((r) => setTimeout(r, 20));
    expect(getLiveKitUsage).not.toHaveBeenCalled();
    expect(screen.queryByText(/LiveKit Cloud/)).not.toBeInTheDocument();
  });

  it('R-W6 admin: one request on mount; a route change within 15 s asks nothing; after 15 s one more', async () => {
    const user = userEvent.setup();
    renderLayout('/dashboard');
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('link', { name: /^Candidates$/ }));
    await waitFor(() => expect(document.title).toBe('Candidates · HIKU'));
    expect(getLiveKitUsage).toHaveBeenCalledTimes(1);

    pastTheGap();
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    await user.click(screen.getByRole('link', { name: /^Agents$/ }));
    expect(await screen.findByText(WARN_SIP)).toBeInTheDocument();
    expect(getLiveKitUsage).toHaveBeenCalledTimes(2);
  });

  it('X-W6 the tab coming back reads again past the gap, and not before it', async () => {
    renderLayout();
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));
    fireEvent.focus(window);
    await new Promise((r) => setTimeout(r, 20));
    expect(getLiveKitUsage).toHaveBeenCalledTimes(1);

    pastTheGap();
    getLiveKitUsage.mockResolvedValue(usage('alert', 'webrtc', 40, 91.2));
    fireEvent.focus(window);
    expect(await screen.findByText(ALERT_WEBRTC)).toBeInTheDocument();
    expect(getLiveKitUsage).toHaveBeenCalledTimes(2);
  });

  it('X-W6 no polling: no interval timer is set up for the read', async () => {
    const intervals = vi.spyOn(window, 'setInterval');
    renderLayout();
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));
    // Whatever intervals the shell keeps for itself, none of them reads the usage.
    for (const [fn] of intervals.mock.calls) {
      const before = getLiveKitUsage.mock.calls.length;
      pastTheGap();
      if (typeof fn === 'function') (fn as () => void)();
      await new Promise((r) => setTimeout(r, 0));
      expect(getLiveKitUsage.mock.calls.length).toBe(before);
    }
  });
});

describe('the line for each answer', () => {
  it('X-W level ok: no line', async () => {
    renderLayout();
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(screen.queryByText(/LiveKit Cloud/)).not.toBeInTheDocument();
  });

  it('X-W warn: the warning line, text-warning-text', async () => {
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    renderLayout();
    const line = await screen.findByText(WARN_SIP);
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveClass('text-warning-text');
    expect(line).not.toHaveClass('text-error-text');
  });

  it.each([
    ['alert', ALERT_WEBRTC, () => usage('alert', 'webrtc', 40, 91.2)],
    ['over', OVER_SIP, () => usage('over', 'sip', 104.6)],
  ])('X-W %s: the error line, text-error-text', async (_level, text, answer) => {
    getLiveKitUsage.mockResolvedValue(answer());
    renderLayout();
    const line = await screen.findByText(text);
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveClass('text-error-text');
    expect(line).not.toHaveClass('text-warning-text');
  });

  it('R-W5 state unavailable -> "could not be checked", warning', async () => {
    getLiveKitUsage.mockResolvedValue({
      state: 'unavailable',
      month_start: '2026-12-01',
      computed_at: '2026-12-22T09:00:00.000Z',
      reason: 'meter_error',
    });
    renderLayout();
    const line = await screen.findByText(UNCHECKED);
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveClass('text-warning-text');
  });

  it.each([
    ['a network failure', () => new TypeError('Failed to fetch')],
    ['a 500', () => new ApiError('internal', 500)],
    ['a 502', () => new ApiError('bad gateway', 502)],
    ['a 400', () => new ApiError('bad_request', 400)],
    ['a 429', () => new ApiError('rate_limited', 429)],
    ['an unparsable body', () => new SyntaxError('Unexpected token < in JSON at position 0')],
  ])('R-W5 a rejected read (%s) -> "could not be checked", warning', async (_label, error) => {
    getLiveKitUsage.mockRejectedValue(error());
    renderLayout();
    const line = await screen.findByText(UNCHECKED);
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveClass('text-warning-text');
  });

  it('A6 a 404 (the API not yet deployed) says nothing', async () => {
    getLiveKitUsage.mockRejectedValue(new ApiError('not_found', 404));
    renderLayout();
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/LiveKit Cloud/)).not.toBeInTheDocument();
  });

  it('X-A6 a 404 re-read takes a warning line down rather than saying "could not be checked"', async () => {
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    renderLayout();
    await screen.findByText(WARN_SIP);
    pastTheGap();
    getLiveKitUsage.mockRejectedValue(new ApiError('not_found', 404));
    fireEvent.focus(window);
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(WARN_SIP)).not.toBeInTheDocument());
    expect(screen.queryByText(UNCHECKED)).not.toBeInTheDocument();
  });

  it.each([
    ['A1 warn at 89.9 %', 'warn', 89.9, "LiveKit Cloud: SIP (phone-line) minutes at 89% of this month's 5,000.", 'text-warning-text'],
    ['A1 alert at 99.9 %', 'alert', 99.9, "LiveKit Cloud: SIP (phone-line) minutes at 99% of this month's 5,000. Calls continue past 100%.", 'text-error-text'],
  ] as const)('%s -> the sidebar line rounds down', async (_label, level, pct, text, cls) => {
    getLiveKitUsage.mockResolvedValue(usage(level, 'sip', pct));
    renderLayout();
    const line = await screen.findByText(text);
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveClass(cls);
  });

  it.each([401, 403])('X-W5 a %s says nothing', async (status) => {
    getLiveKitUsage.mockRejectedValue(new ApiError('denied', status));
    renderLayout();
    await waitFor(() => expect(getLiveKitUsage).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/LiveKit Cloud/)).not.toBeInTheDocument();
  });

  it('X-W5 unlike the halt line, a failed re-read replaces a warning with "could not be checked"', async () => {
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    renderLayout();
    await screen.findByText(WARN_SIP);
    pastTheGap();
    getLiveKitUsage.mockRejectedValue(new ApiError('internal', 500));
    fireEvent.focus(window);
    expect(await screen.findByText(UNCHECKED)).toBeInTheDocument();
    expect(screen.queryByText(WARN_SIP)).not.toBeInTheDocument();
  });

  it('X-W the line comes down when usage falls back under 70 % (a new month)', async () => {
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    renderLayout();
    await screen.findByText(WARN_SIP);
    pastTheGap();
    getLiveKitUsage.mockResolvedValue(usage('ok'));
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText(WARN_SIP)).not.toBeInTheDocument());
    expect(getLiveKitUsage).toHaveBeenCalledTimes(2);
  });

  it('X-W the usage line and the halt line are independent: each shows its own', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    getLiveKitUsage.mockRejectedValue(new ApiError('internal', 500));
    renderLayout();
    expect(await screen.findByText(PAUSED)).toBeInTheDocument();
    expect(await screen.findByText(UNCHECKED)).toBeInTheDocument();
  });
});

describe('R-W7 where the line sits', () => {
  /** True when `b` comes after `a` in document order. */
  const after = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  it('R-W7 desktop: in the sidebar, below the halt line, role="status"', async () => {
    desktop();
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    renderLayout();
    const halt = await screen.findByText(PAUSED);
    const lines = await screen.findAllByText(WARN_SIP);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toHaveAttribute('role', 'status');
    const sidebar = document.getElementById('app-sidebar');
    expect(sidebar).toContainElement(line);
    expect(after(halt, line)).toBe(true);
    // Under the navigation, like the halt line.
    const nav = sidebar!.querySelector('nav');
    expect(nav).not.toBeNull();
    expect(nav).not.toContainElement(line);
    expect(after(nav!, line)).toBe(true);
    // The same classes as the halt line, but its own colour.
    for (const cls of (halt.getAttribute('class') ?? '').split(/\s+/).filter((c) => c && c !== 'text-error-text')) {
      expect(line).toHaveClass(cls);
    }
    expect(line).toHaveClass('text-warning-text');
  });

  it('R-W7 narrow screen: under the header bar (not in the sidebar), below the halt line, role="status"', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    renderLayout();
    const halt = await screen.findByText(PAUSED);
    const lines = await screen.findAllByText(WARN_SIP);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toHaveAttribute('role', 'status');
    expect(document.getElementById('app-sidebar')).not.toContainElement(line);
    const header = document.querySelector('header');
    const main = document.getElementById('main-content');
    expect(header).not.toBeNull();
    expect(header).not.toContainElement(line);
    expect(after(header!, line)).toBe(true);
    expect(after(halt, line)).toBe(true);
    expect(main).not.toContainElement(line);
    expect(after(line, main!)).toBe(true);
    for (const cls of (halt.getAttribute('class') ?? '').split(/\s+/).filter((c) => c && c !== 'text-error-text')) {
      expect(line).toHaveClass(cls);
    }
  });

  it('X-W7 desktop with no halt: the line is still in the sidebar under the navigation', async () => {
    desktop();
    getLiveKitUsage.mockResolvedValue(usage('over', 'sip', 104.6));
    renderLayout();
    const line = await screen.findByText(OVER_SIP);
    const sidebar = document.getElementById('app-sidebar');
    expect(sidebar).toContainElement(line);
    expect(sidebar!.querySelector('nav')).not.toContainElement(line);
    expect(screen.getAllByText(OVER_SIP)).toHaveLength(1);
  });

  it('X-W7 narrow with no halt: the line is under the header, before the page', async () => {
    getLiveKitUsage.mockResolvedValue(usage('over', 'sip', 104.6));
    renderLayout();
    const line = await screen.findByText(OVER_SIP);
    const header = document.querySelector('header')!;
    const main = document.getElementById('main-content')!;
    expect(after(header, line)).toBe(true);
    expect(after(line, main)).toBe(true);
    expect(screen.getAllByText(OVER_SIP)).toHaveLength(1);
  });

  it('X-W7 has no axe violations with both lines up', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    getLiveKitUsage.mockResolvedValue(usage('warn', 'sip', 72.9));
    const { container } = renderLayout();
    await screen.findByText(PAUSED);
    await screen.findByText(WARN_SIP);
    await expect(container).toHaveNoViolations();
  });
});
