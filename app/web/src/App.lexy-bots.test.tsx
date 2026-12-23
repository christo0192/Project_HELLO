/**
 * S8: the two Lexy bot routes through the REAL route table (design v3 section 7.1):
 *
 *   /roles/lexy           -> pages/LexyBotsPage.tsx
 *   /roles/lexy/:botId    -> pages/LexyBotEditorPage.tsx
 *
 * Staff reach both inside the app shell (the pages decide what the `lexy_bots` flag shows); a
 * shared viewer is sent to the shared-only page from both (m11), as from every other staff page.
 * `/roles` still renders the Agents page. The pages are module-mocked: route-target assertions only,
 * as App.test.tsx does; their behaviour has its own suites.
 */
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed modules (design 7.1): named exports, as every other page ──
import App from './App';

type MockAuth = {
  isLoading: boolean;
  isAuthenticated: boolean;
  needsMfa: boolean;
  factors: Array<{ id: string; type: 'totp' }>;
  role: 'admin' | 'interviewer' | 'viewer' | null;
  principal?: 'staff' | 'shared_viewer' | null;
  me?: Record<string, unknown> | null;
};

let mockAuth: MockAuth;

vi.mock('./lib/auth', () => ({
  useAuth: () => mockAuth,
  useAuthUserId: () => 'user-1',
  useAuthMe: () => mockAuth.me ?? null,
  useAuthRole: () => (mockAuth.principal === 'shared_viewer' ? null : mockAuth.role),
  useIsSharedViewer: () => mockAuth.principal === 'shared_viewer',
  ALLOWED_EMAIL_DOMAINS: ['interviewkickstart.com', 'dexity.com'],
  COMPANY_EMAIL_DOMAINS_LABEL: '@interviewkickstart.com or @dexity.com',
  isCompanyEmail: () => false,
  getSsoProviders: () => [],
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('./api', () => ({
  api: {
    status: () => Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' }),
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

vi.mock('./pages/LexyBotsPage', () => ({
  LexyBotsPage: () => <div data-testid="page-lexy-bots">Lexy bots</div>,
}));
vi.mock('./pages/LexyBotEditorPage', () => ({
  LexyBotEditorPage: () => <div data-testid="page-lexy-bot-editor">Lexy bot editor</div>,
}));
vi.mock('./pages/RolesPage', () => ({
  RolesPage: () => <div data-testid="page-roles">Agents</div>,
}));
vi.mock('./pages/DashboardPage', () => ({
  DashboardPage: () => <div data-testid="page-dashboard">Dashboard</div>,
}));

const BOT = '22222222-2222-4222-8222-222222222222';

function renderApp(path: string) {
  window.history.pushState({}, '', path);
  return render(<App />);
}

function staff(role: 'admin' | 'interviewer', flag = true) {
  mockAuth = {
    isLoading: false,
    isAuthenticated: true,
    needsMfa: false,
    factors: [],
    role,
    principal: 'staff',
    me: { userId: 'user-1', email: 'a@example.com', role, active: true, principal: 'staff', lexy_bots: flag },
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
    me: { userId: 'shared-1', email: 'p@example.com', role: 'viewer', active: true, principal: 'shared_viewer' },
  };
}

beforeEach(() => {
  staff('admin');
});

describe('the Lexy bot routes for staff', () => {
  it('renders the bot list at /roles/lexy inside the app shell', async () => {
    renderApp('/roles/lexy');
    expect(await screen.findByTestId('page-lexy-bots', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
    expect(screen.queryByTestId('page-roles')).not.toBeInTheDocument();
  });

  it('renders the editor at /roles/lexy/:botId', async () => {
    renderApp(`/roles/lexy/${BOT}`);
    expect(await screen.findByTestId('page-lexy-bot-editor', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('page-lexy-bots')).not.toBeInTheDocument();
  });

  it('an interviewer reaches both too (the API decides which bots)', async () => {
    staff('interviewer');
    renderApp('/roles/lexy');
    expect(await screen.findByTestId('page-lexy-bots', {}, { timeout: 5000 })).toBeInTheDocument();
  });

  it('/roles still renders the Agents page, not the Lexy list', async () => {
    renderApp('/roles');
    expect(await screen.findByTestId('page-roles', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('page-lexy-bots')).not.toBeInTheDocument();
  });

  it('adds no nav item: the main navigation has no Lexy bots entry, flag on', async () => {
    renderApp('/roles/lexy');
    await screen.findByTestId('page-lexy-bots', {}, { timeout: 5000 });
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    const hrefs = Array.from(nav.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.filter((h) => h.startsWith('/roles/lexy'))).toEqual([]);
  });
});

describe('the Lexy bot routes for a shared viewer (m11)', () => {
  beforeEach(() => {
    sharedViewer();
  });

  it.each(['/roles/lexy', `/roles/lexy/${BOT}`])('sends a shared viewer at %s to the shared-only page', async (path) => {
    renderApp(path);
    expect(
      await screen.findByText(
        'You only have access to shared candidate links. Open the link you were sent.',
        {},
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/shared-only');
    expect(screen.queryByTestId('page-lexy-bots')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page-lexy-bot-editor')).not.toBeInTheDocument();
  });
});
