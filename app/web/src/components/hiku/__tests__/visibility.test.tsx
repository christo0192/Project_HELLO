/**
 * Ruling R3: nothing of the chat is visible unless GET /api/me says `hiku: true` for an interviewer or
 * admin. With the field false or absent, or for a viewer or a shared viewer: no "Ask Hiku" nav item, and
 * `/ask-hiku` behaves exactly as before the chat existed: the app's catch-all (signed in: the dashboard;
 * signed out: the 404 page), with no Hiku request.
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from '../../Layout';
import { CatchAll, HikuGate } from '../../../App';
import { hikuEnabledFor } from '../../../lib/hiku/flag';
import type { MeResponse } from '../../../types';

const hikuCalls = vi.hoisted(() => vi.fn());

vi.mock('../../../api', () => ({
  api: new Proxy(
    {
      status: () => Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' }),
      listR1Queue: () => Promise.resolve({ r1_deployed: true, total: 0 }),
      getPhoneHaltState: () => Promise.resolve({ halted: false }),
      getPhoneHealth: () => Promise.resolve({ ok: true, enabled: true, status: 'ok', reasons: [] }),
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
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        if (prop.startsWith('hiku')) return (...args: unknown[]) => {
          hikuCalls(prop, ...args);
          return new Promise(() => {});
        };
        return undefined;
      },
    },
  ),
  ApiError: class extends Error {},
}));

let me: MeResponse | null;
let signedIn = true;
let roleLoading = false;
vi.mock('../../../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/auth')>()),
  useAuth: () => ({
    user: signedIn ? { id: 'u1', email: 'recruiter@example.com' } : null,
    signOut: vi.fn(),
    isAuthenticated: signedIn,
    isLoading: false,
    isRoleLoading: roleLoading,
    role: me?.role ?? null,
    principal: me?.principal ?? 'staff',
    me,
  }),
  useAuthMe: () => me,
  useAuthUserId: () => 'u1',
  useIsSharedViewer: () => me?.principal === 'shared_viewer',
}));

const ME = (over: Partial<MeResponse> = {}): MeResponse => ({ userId: 'u1', email: 'a@example.com', role: 'admin', active: true, ...over });

function renderShell(path = '/dashboard') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<HikuGate />}>
          <Route element={<Layout />}>
            <Route path="/ask-hiku" element={<h1>Chat page</h1>} />
          </Route>
        </Route>
        <Route element={<Layout />}>
          <Route path="/dashboard" element={<h1>Dashboard</h1>} />
        </Route>
        <Route path="*" element={<CatchAll />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  hikuCalls.mockReset();
  signedIn = true;
  roleLoading = false;
});

describe('hikuEnabledFor', () => {
  it('needs hiku: true AND an interviewer or admin who is staff', () => {
    expect(hikuEnabledFor(null)).toBe(false);
    expect(hikuEnabledFor(ME())).toBe(false);
    expect(hikuEnabledFor(ME({ hiku: false }))).toBe(false);
    expect(hikuEnabledFor(ME({ hiku: true }))).toBe(true);
    expect(hikuEnabledFor(ME({ hiku: true, role: 'interviewer' }))).toBe(true);
    expect(hikuEnabledFor(ME({ hiku: true, role: 'viewer' }))).toBe(false);
    expect(hikuEnabledFor(ME({ hiku: true, role: 'viewer', principal: 'shared_viewer' }))).toBe(false);
  });
});

describe('the Ask Hiku nav item and route', () => {
  const OFF: Array<[string, MeResponse]> = [
    ['hiku absent', ME()],
    ['hiku false', ME({ hiku: false })],
    ['a viewer with hiku true', ME({ hiku: true, role: 'viewer' })],
  ];
  for (const [name, answer] of OFF) {
    it(`${name}: no nav item, and /ask-hiku goes to the dashboard as any unknown path does`, () => {
      me = answer;
      const view = renderShell('/dashboard');
      expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Ask Hiku' })).toBeNull();
      expect(document.body.textContent).not.toMatch(/Ask Hiku/);
      view.unmount();
      renderShell('/ask-hiku');
      expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
      expect(screen.queryByText('Chat page')).toBeNull();
      expect(hikuCalls).not.toHaveBeenCalled();
    });
  }

  it('signed out: /ask-hiku is the 404 page, as any unknown path (not the sign-in page)', () => {
    signedIn = false;
    me = null;
    renderShell('/ask-hiku');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByText('Chat page')).toBeNull();
    expect(hikuCalls).not.toHaveBeenCalled();
  });

  it('the gate shows nothing while the session or /api/me is still being read', () => {
    me = null;
    roleLoading = true;
    const { container } = render(
      <MemoryRouter initialEntries={['/ask-hiku']}>
        <Routes>
          <Route element={<HikuGate />}>
            <Route path="/ask-hiku" element={<h1>Chat page</h1>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(container.textContent).toBe('');
  });

  it('hiku true: the item sits first, above Workspace, and the route opens in the shell', () => {
    me = ME({ hiku: true });
    renderShell('/ask-hiku');
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    const links = [...nav.querySelectorAll('a')].map((a) => a.textContent);
    expect(links[0]).toBe('Ask Hiku');
    expect(screen.getByRole('link', { name: 'Ask Hiku' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { name: 'Chat page' })).toBeInTheDocument();
    expect(document.title).toBe('Ask Hiku · HIKU');
  });
});
