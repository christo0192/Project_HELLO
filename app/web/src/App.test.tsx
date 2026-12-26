/**
 * App — route wiring integration tests (integration lane).
 *
 * Verifies the premium coherent routing contract deterministically:
 *   - `/` lands on `/dashboard` (primary TA/HR landing)
 *   - `/dashboard`, `/candidates/:id`, `/sessions/:id` render their pages
 *   - `/admin` is a safe alias redirecting to `/mission-control`
 *   - Mission Control and R1 settings (`/admin/r1`) are admin-gated (non-admin → /unauthorized)
 *   - all legacy public routes still render (login)
 *   - unknown paths: authenticated → dashboard; unauthenticated → 404
 *   - lazy chunks resolve (React.lazy + Suspense) inside the app shell
 *
 * Heavy pages are module-mocked (route-target assertion, not page logic);
 * page logic has its own suites.
 * real main.tsx mounts — mirrored here.
 */

import { act, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import type { MeResponse } from './types';
import App from './App';
import { resetBotKnowledgeArmedCache } from './lib/bot-knowledge';
import { loadFirstPage } from './lib/first-page';

// ── Mocks ──────────────────────────────────────────────────────────────

type MockAuth = {
  isLoading: boolean;
  isAuthenticated: boolean;
  needsMfa: boolean;
  factors: Array<{ id: string; type: 'totp' }>;
  role: 'admin' | 'interviewer' | 'viewer' | null;
  /** M039: absent on the staff fixtures, as on an older provider. */
  principal?: 'staff' | 'shared_viewer' | null;
  /** The GET /api/me answer, where a gate reads more than the role. */
  me?: MeResponse | null;
};

let mockAuth: MockAuth;
// M057: the Bot knowledge overview (admin shell, route gate). `{armed: false}` unless a test says otherwise.
const getBotKnowledgeOverview = vi.hoisted(() => vi.fn());

vi.mock('./lib/auth', () => ({
  useAuth: () => mockAuth,
  useAuthUserId: () => 'user-1',
  useIsSharedViewer: () => true,
  ALLOWED_EMAIL_DOMAINS: ['interviewkickstart.com', 'dexity.com'],
  COMPANY_EMAIL_DOMAINS_LABEL: '@interviewkickstart.com or @dexity.com',
  isCompanyEmail: () => false,
  getSsoProviders: () => [],
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('./api', () => ({
  api: {
    getBotKnowledgeOverview: (...args: unknown[]) => getBotKnowledgeOverview(...args),
    status: () =>
      Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' }),
    // 0232: the shell's LiveKit usage read for admins; below the 70% line, so no line.
    getLiveKitUsage: () =>
      Promise.resolve({
        state: 'ok',
        month_start: '2026-12-01',
        computed_at: '2026-12-10T12:00:00.000Z',
        plan_label: 'ship',
        warn_percent: 70,
        alert_percent: 90,
        level: 'ok',
        worst_meter: 'sip',
        webrtc: { used_minutes: 5113, phone_minutes: 5113, browser_minutes: 0, allowance_minutes: 150000, percent: 3.4, projected_percent: 10.5 },
        sip: { used_minutes: 2942, allowance_minutes: 5000, percent: 58.8, projected_percent: 85.3 },
        cloud_calls: 4583,
        live_calls: 0,
        startup_seconds: 19,
      }),
  },
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

// Route-target assertions only — page internals are covered by their own
// suites; these mocks keep ECharts/motion-heavy pages out of route tests.
vi.mock('./pages/DashboardPage', () => ({
  DashboardPage: () => <div data-testid="page-dashboard">Dashboard</div>,
}));
// The staff route mounts the module's keyed wrapper (one page per candidate); the shared viewer's shell
// mounts the page itself. The stub stands in for both.
vi.mock('./pages/CandidateDetailPage', () => {
  const Stub = () => <div data-testid="page-candidate-detail">Candidate detail</div>;
  return { CandidateDetailPage: Stub, CandidateDetailRoute: Stub };
});
vi.mock('./pages/SessionDetailPage', () => ({
  SessionDetailPage: () => <div data-testid="page-session-detail">Session detail</div>,
}));
vi.mock('./pages/MissionControlPage', () => ({
  MissionControlPage: () => <div data-testid="page-mission-control">Mission Control</div>,
}));
vi.mock('./pages/R1SettingsPage', () => ({
  R1SettingsPage: () => <div data-testid="page-r1-settings">R1 settings</div>,
}));
vi.mock('./pages/PhoneCalendarPage', () => ({
  PhoneCalendarPage: () => <div data-testid="page-phone-calendar">Phone calendar</div>,
}));
vi.mock('./pages/WhatsAppPage', () => ({
  WhatsAppPage: () => <div data-testid="page-whatsapp">WhatsApp</div>,
}));
vi.mock('./pages/BusinessImpactPage', () => ({
  BusinessImpactPage: () => <div data-testid="page-impact">Business impact</div>,
}));
vi.mock('./pages/BotKnowledgePage', () => ({
  BotKnowledgePage: () => <div data-testid="page-bot-knowledge">Bot knowledge</div>,
}));
vi.mock('./pages/CalibrationPage', () => ({
  CalibrationPage: () => <div data-testid="page-calibration">Calibration rows</div>,
}));
vi.mock('./pages/AshbyMissionControlPage', () => ({
  AshbyMissionControlPage: () => <div data-testid="page-ashby-live-jobs">Ashby Live Jobs</div>,
}));
vi.mock('./pages/R1MeetBookingsPage', () => ({
  R1MeetBookingsPage: () => <div data-testid="page-meet-bookings">Meet bookings</div>,
}));
// As above: the staff route mounts the keyed wrapper (one page per round), the shared shell the page.
vi.mock('./pages/R1ReviewPage', () => {
  const Stub = () => <div data-testid="page-r1-review">R1 review</div>;
  return { R1ReviewPage: Stub, R1ReviewRoute: Stub };
});

/** The one page whose file waits until a test lets it through. */
const rolesFile = vi.hoisted(() => {
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  return { arrive: () => arrive(), arrived };
});
vi.mock('./pages/RolesPage', async () => {
  await rolesFile.arrived;
  return { RolesPage: () => <div data-testid="page-roles">Agents</div> };
});

function renderApp(initialEntry = '/dashboard') {
  // App owns its <BrowserRouter>; drive the URL through the history API.
  window.history.pushState({}, '', initialEntry);
  return render(<App />);
}

function authedAdmin() {
  mockAuth = {
    isLoading: false,
    isAuthenticated: true,
    needsMfa: false,
    factors: [],
    role: 'admin',
  };
}

function authedInterviewer() {
  mockAuth = {
    isLoading: false,
    isAuthenticated: true,
    needsMfa: false,
    factors: [],
    role: 'interviewer',
  };
}

function authedViewer() {
  mockAuth = {
    isLoading: false,
    isAuthenticated: true,
    needsMfa: false,
    factors: [],
    role: 'viewer',
  };
}

function sharedViewer() {
  mockAuth = {
    isLoading: false,
    isAuthenticated: true,
    needsMfa: false,
    factors: [],
    role: null,
    principal: 'shared_viewer',
  };
}

function unauthenticated() {
  mockAuth = {
    isLoading: false,
    isAuthenticated: false,
    needsMfa: false,
    factors: [],
    role: null,
  };
}

beforeEach(() => {
  authedAdmin();
  resetBotKnowledgeArmedCache();
  getBotKnowledgeOverview.mockReset();
  getBotKnowledgeOverview.mockResolvedValue({ armed: false });
});

describe('App route wiring: Bot knowledge (M057)', () => {
  it('/bot-knowledge is the catch-all while the arm is off', async () => {
    renderApp('/bot-knowledge');
    expect(await screen.findByTestId('page-dashboard', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('page-bot-knowledge')).not.toBeInTheDocument();
  });

  it('renders the page for an admin when armed', async () => {
    getBotKnowledgeOverview.mockResolvedValue({ armed: true, deployed: true, role: 'admin' });
    renderApp('/bot-knowledge');
    expect(await screen.findByTestId('page-bot-knowledge', {}, { timeout: 5000 })).toBeInTheDocument();
    // Inside the shell, with the sidebar entry.
    expect(await screen.findByRole('link', { name: 'Bot knowledge' })).toHaveAttribute('aria-current', 'page');
  });

  it('an interviewer gets the page only when the overview answers (ta_access on) and the catch-all on 403', async () => {
    authedInterviewer();
    getBotKnowledgeOverview.mockResolvedValue({ armed: true, deployed: true, role: 'interviewer' });
    const first = renderApp('/bot-knowledge');
    expect(await screen.findByTestId('page-bot-knowledge', {}, { timeout: 5000 })).toBeInTheDocument();
    // No sidebar entry for an interviewer, even with access.
    expect(screen.queryByRole('link', { name: 'Bot knowledge' })).not.toBeInTheDocument();
    first.unmount();

    resetBotKnowledgeArmedCache();
    getBotKnowledgeOverview.mockRejectedValue(Object.assign(new Error('admin_only'), { status: 403 }));
    renderApp('/bot-knowledge');
    expect(await screen.findByTestId('page-dashboard', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('page-bot-knowledge')).not.toBeInTheDocument();
  });

  it('an overview failure that is not a refusal lets the admin in, where the page says so', async () => {
    getBotKnowledgeOverview.mockRejectedValue(Object.assign(new Error('busy'), { status: 503 }));
    renderApp('/bot-knowledge');
    expect(await screen.findByTestId('page-bot-knowledge', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('page-dashboard')).not.toBeInTheDocument();
  });

  it('a viewer gets the catch-all with no request', async () => {
    authedViewer();
    renderApp('/bot-knowledge');
    expect(await screen.findByTestId('page-dashboard', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(getBotKnowledgeOverview).not.toHaveBeenCalled();
  });
});

describe('App route wiring', () => {
  it('redirects / to the dashboard landing', async () => {
    renderApp('/');
    // First test in the file pays the cold lazy-chunk import; under host
    // load that can exceed the 1s default.
    expect(await screen.findByTestId('page-dashboard', {}, { timeout: 5000 })).toBeInTheDocument();
  });

  it('renders the dashboard at /dashboard', async () => {
    renderApp('/dashboard');
    expect(await screen.findByTestId('page-dashboard')).toBeInTheDocument();
  });

  it('renders candidate detail at /candidates/:id', async () => {
    renderApp('/candidates/c-123');
    expect(await screen.findByTestId('page-candidate-detail')).toBeInTheDocument();
  });

  it('renders session detail at /sessions/:id', async () => {
    renderApp('/sessions/s-456');
    expect(await screen.findByTestId('page-session-detail')).toBeInTheDocument();
  });

  it('renders Mission Control for admins at /mission-control', async () => {
    renderApp('/mission-control');
    expect(await screen.findByTestId('page-mission-control')).toBeInTheDocument();
  });

  it('aliases /admin to /mission-control for admins', async () => {
    renderApp('/admin');
    expect(await screen.findByTestId('page-mission-control')).toBeInTheDocument();
  });

  it('renders R1 settings for admins at /admin/r1, beside (not instead of) the /admin alias', async () => {
    renderApp('/admin/r1');
    expect(await screen.findByTestId('page-r1-settings')).toBeInTheDocument();
  });

  it('gates R1 settings for non-admins (→ /unauthorized)', async () => {
    authedInterviewer();
    renderApp('/admin/r1');
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByTestId('page-r1-settings')).not.toBeInTheDocument();
  });

  it('keeps /admin itself an alias for Mission Control', async () => {
    renderApp('/admin');
    expect(await screen.findByTestId('page-mission-control')).toBeInTheDocument();
    expect(screen.queryByTestId('page-r1-settings')).not.toBeInTheDocument();
  });

  it('gates Mission Control for non-admins (→ /unauthorized)', async () => {
    authedInterviewer();
    renderApp('/mission-control');
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
  });

  /*
    The phone calendar is authenticated but NOT role-gated at the route.
    `ProtectedRoute`'s gate is exact equality, so `requireRole="admin"` would
    lock out the interviewers the API is happy to serve, and there is no
    "interviewer or above" gate to use instead. All three authenticated roles
    therefore REACH the route, and the page itself tells them apart — which is
    what lets a viewer be shown a truthful panel instead of a redirect, with
    no phone request made. `PhoneCalendarPage.test.tsx` covers that gating.
  */
  // M052: the WhatsApp page, reached by every staff role like the phone calendar; the page gates.
  it('renders the WhatsApp page at /whatsapp for an admin, an interviewer and a viewer', async () => {
    const first = renderApp('/whatsapp');
    expect(await screen.findByTestId('page-whatsapp')).toBeInTheDocument();
    first.unmount();
    authedInterviewer();
    const second = renderApp('/whatsapp');
    expect(await screen.findByTestId('page-whatsapp')).toBeInTheDocument();
    second.unmount();
    authedViewer();
    renderApp('/whatsapp');
    expect(await screen.findByTestId('page-whatsapp')).toBeInTheDocument();
  });

  it('renders the phone calendar at /phone-calendar for an admin', async () => {
    renderApp('/phone-calendar');
    expect(await screen.findByTestId('page-phone-calendar')).toBeInTheDocument();
  });

  it('renders the phone calendar at /phone-calendar for an interviewer', async () => {
    authedInterviewer();
    renderApp('/phone-calendar');
    expect(await screen.findByTestId('page-phone-calendar')).toBeInTheDocument();
  });

  it('lets a viewer reach the route so the PAGE can gate them, not a redirect', async () => {
    authedViewer();
    renderApp('/phone-calendar');
    expect(await screen.findByTestId('page-phone-calendar')).toBeInTheDocument();
  });

  it('sends an unauthenticated visitor to /login, like every protected route', async () => {
    unauthenticated();
    renderApp('/phone-calendar');
    expect(await screen.findByText(/Recruiter sign-in/i)).toBeInTheDocument();
    expect(screen.queryByTestId('page-phone-calendar')).not.toBeInTheDocument();
  });

  it('renders the phone calendar inside the app shell, with the nav', async () => {
    renderApp('/phone-calendar');
    await screen.findByTestId('page-phone-calendar');
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
  });

  /*
    Business impact (M031): every signed-in role reaches the route, so that a viewer and an interviewer get
    the page's own words and not a redirect; `BusinessImpactPage.test.tsx` covers the page's gate (admins).
  */
  it.each([
    ['an admin', authedAdmin],
    ['an interviewer, so the page can gate them', authedInterviewer],
    ['a viewer, so the page can gate them', authedViewer],
  ])('renders Business impact at /impact for %s', async (_who, sign) => {
    sign();
    renderApp('/impact?weeks=4');
    expect(await screen.findByTestId('page-impact')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
  });

  it('sends an unauthenticated visitor at /impact to /login', async () => {
    unauthenticated();
    renderApp('/impact');
    expect(await screen.findByText(/Recruiter sign-in/i)).toBeInTheDocument();
    expect(screen.queryByTestId('page-impact')).not.toBeInTheDocument();
  });

  /*
    Meet bookings (M034): every staff role, as R1 interviews is, and the API decides which bookings. It
    sits above the review's `:roundId`, so the path is this page's and not a review of a round so named.
  */
  it.each([
    ['an admin', authedAdmin],
    ['an interviewer', authedInterviewer],
    ['a viewer', authedViewer],
  ])('renders Meet bookings at /interviews/meet-bookings for %s, and not the review', async (_who, sign) => {
    sign();
    renderApp('/interviews/meet-bookings?status=blocked');
    expect(await screen.findByTestId('page-meet-bookings')).toBeInTheDocument();
    expect(screen.queryByTestId('page-r1-review')).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
  });

  it('still renders the review of a round at /interviews/:roundId', async () => {
    renderApp('/interviews/round-1');
    expect(await screen.findByTestId('page-r1-review')).toBeInTheDocument();
    expect(screen.queryByTestId('page-meet-bookings')).not.toBeInTheDocument();
  });

  it('sends an unauthenticated visitor at /interviews/meet-bookings to /login', async () => {
    unauthenticated();
    renderApp('/interviews/meet-bookings');
    expect(await screen.findByText(/Recruiter sign-in/i)).toBeInTheDocument();
    expect(screen.queryByTestId('page-meet-bookings')).not.toBeInTheDocument();
  });

  /*
    Calibration: the flag decides whether the route exists at all, and inside it the page is an admin's
    (owner, 2026-12-22). An interviewer is told so in the shell; the page is not rendered, so it asks nothing.
  */
  describe('Calibration at /calibration', () => {
    const meAs = (role: MeResponse['role'], calibration?: boolean): MeResponse => ({
      userId: 'user-1', email: 'person@example.com', role, active: true, ...(calibration === undefined ? {} : { calibration }),
    });

    it('renders the page for an admin with the flag', async () => {
      mockAuth.me = meAs('admin', true);
      renderApp('/calibration');
      expect(await screen.findByTestId('page-calibration')).toBeInTheDocument();
      expect(screen.queryByText('Not available to your role')).not.toBeInTheDocument();
    });

    it('tells an interviewer it is not available to their role, inside the shell, without the page', async () => {
      authedInterviewer();
      mockAuth.me = meAs('interviewer', true);
      renderApp('/calibration');
      expect(await screen.findByText('Not available to your role')).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 1, name: 'Calibration' })).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
      expect(screen.queryByTestId('page-calibration')).not.toBeInTheDocument();
      expect(window.location.pathname).toBe('/calibration');
    });

    it.each([
      ['an admin without the flag', authedAdmin, meAs('admin')],
      ['an interviewer without the flag', authedInterviewer, meAs('interviewer')],
      ['a viewer', authedViewer, meAs('viewer', true)],
    ])('is any unknown path for %s', async (_who, sign, me) => {
      sign();
      mockAuth.me = me;
      renderApp('/calibration');
      expect(await screen.findByTestId('page-dashboard')).toBeInTheDocument();
      expect(screen.queryByTestId('page-calibration')).not.toBeInTheDocument();
      expect(screen.queryByText('Not available to your role')).not.toBeInTheDocument();
    });
  });

  it.each(['/mission-control', '/admin', '/admin/r1', '/ashby-mission-control'])(
    'still refuses an interviewer at %s, an admin page',
    async (path) => {
      authedInterviewer();
      renderApp(path);
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(window.location.pathname).toBe('/unauthorized');
      for (const page of ['page-mission-control', 'page-r1-settings', 'page-ashby-live-jobs']) {
        expect(screen.queryByTestId(page)).not.toBeInTheDocument();
      }
    },
  );

  it('renders Ashby Live Jobs for an admin', async () => {
    renderApp('/ashby-mission-control');
    expect(await screen.findByTestId('page-ashby-live-jobs')).toBeInTheDocument();
  });

  it('redirects unknown protected paths to /dashboard when authenticated', async () => {
    renderApp('/does-not-exist');
    expect(await screen.findByTestId('page-dashboard')).toBeInTheDocument();
  });

  it('renders a truthful 404 for unknown paths when unauthenticated', async () => {
    unauthenticated();
    renderApp('/does-not-exist');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Dashboard' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to sign-in' })).toBeInTheDocument();
  });

  it('redirects protected pages to /login when unauthenticated', async () => {
    unauthenticated();
    renderApp('/dashboard');
    expect(await screen.findByText(/Recruiter sign-in/i)).toBeInTheDocument();
  });

  it('renders the legacy login page at /login', async () => {
    unauthenticated();
    renderApp('/login');
    expect(await screen.findByText(/Recruiter sign-in/i)).toBeInTheDocument();
  });

  it('renders the app shell (aside, main, skip link) around routed pages', async () => {
    renderApp('/dashboard');
    await screen.findByTestId('page-dashboard');
    expect(document.querySelector('aside#app-sidebar')).toBeInTheDocument();
    expect(document.querySelector('main#main-content')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Skip to main content' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Candidates$/ })).toBeInTheDocument();
  });

  it('keeps the panel of the access check until the files of the first page are here, then shows both at once', async () => {
    loadFirstPage('/roles');
    renderApp('/roles');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.getByText('Checking access…')).toBeInTheDocument();
    expect(document.querySelector('aside#app-sidebar')).toBeNull();
    await act(async () => { rolesFile.arrive(); });
    expect(await screen.findByTestId('page-roles')).toBeInTheDocument();
    expect(document.querySelector('aside#app-sidebar')).toBeInTheDocument();
    expect(screen.queryByText('Checking access…')).not.toBeInTheDocument();
  });

  it('has no axe violations on the dashboard shell', async () => {
    const { container } = renderApp('/dashboard');
    await screen.findByTestId('page-dashboard');
    await expect(container).toHaveNoViolations();
  });
});

/**
 * M039: a shared viewer through the real route table. Only the two shared links
 * render a page, the REAL candidate page and R1 review, never inside the app
 * shell; every other address, the catch-all and the sign-in page's own redirect
 * included, ends on /shared-only.
 */
describe('App route wiring: the shared viewer (M039)', () => {
  const UUID = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    sharedViewer();
  });

  function expectNoShell() {
    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).not.toBeInTheDocument();
    expect(document.querySelector('aside#app-sidebar')).toBeNull();
  }

  it.each([
    [`/candidates/${UUID}`, 'page-candidate-detail'],
    [`/interviews/${UUID}`, 'page-r1-review'],
    [`/candidates/${UUID}/`, 'page-candidate-detail'],
    [`/interviews/${UUID}/`, 'page-r1-review'],
    [`/candidates/${UUID}?tab=phone`, 'page-candidate-detail'],
  ])('renders the real page at %s, outside the app shell', async (path, testId) => {
    renderApp(path);
    expect(await screen.findByTestId(testId, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(document.querySelector('[data-shared-viewer-shell]')).not.toBeNull();
    expectNoShell();
  });

  it.each([
    '/dashboard',
    '/candidates',
    '/impact',
    '/roles',
    // Structured Lexy bots (m11): the builder is staff only, so a shared viewer is sent away from both pages.
    '/roles/lexy',
    `/roles/lexy/${UUID}`,
    '/phone-calendar',
    '/interviews',
    '/interviews/meet-bookings',
    `/ashby/review/${UUID}`,
    '/mission-control',
    '/admin',
    '/admin/r1',
    '/bot-knowledge',
    '/does-not-exist',
    '/login',
    '/candidates/c-123',
    `/candidates/${UUID}//`,
    `/candidates/${UUID}/extra`,
    `/interviews/${UUID}/x/`,
    `/sessions/${UUID}`,
    `/screening/${UUID}`,
  ])('sends a shared viewer at %s to the shared-only page', async (path) => {
    renderApp(path);
    expect(
      await screen.findByText('You only have access to shared candidate links. Open the link you were sent.'),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/shared-only');
    expectNoShell();
    expect(screen.queryByTestId('page-candidate-detail')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page-r1-review')).not.toBeInTheDocument();
  });

  it('lands a shared viewer at / on "Shared with you", which says the same line when nothing is shared', async () => {
    renderApp('/');
    expect(
      await screen.findByText('You only have access to shared candidate links. Open the link you were sent.', {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/buckets');
    expectNoShell();
  });

  it.each([`/candidates/${UUID}`, `/candidates/${UUID}/`])('keeps staff on their pages at %s (unchanged)', async (path) => {
    authedViewer();
    renderApp(path);
    expect(await screen.findByTestId('page-candidate-detail')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
    expect(document.querySelector('[data-shared-viewer-shell]')).toBeNull();
  });
});
