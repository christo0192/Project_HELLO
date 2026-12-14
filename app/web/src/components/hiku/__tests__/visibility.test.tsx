/**
 * Ruling R3: nothing of the chat is visible unless GET /api/me says `hiku: true` for an interviewer or
 * admin. With the field false or absent, or for a viewer or a shared viewer: no "Ask Hiku" nav item, and
 * `/ask-hiku` is the plain not-found page (no shell, no chat, no Hiku request).
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from '../../Layout';
import { HikuGate } from '../../../App';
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
vi.mock('../../../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/auth')>()),
  useAuth: () => ({
    user: { id: 'u1', email: 'recruiter@example.com' },
    signOut: vi.fn(),
    isAuthenticated: true,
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
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  hikuCalls.mockReset();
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
    it(`${name}: no nav item, and /ask-hiku is the not-found page`, () => {
      me = answer;
      const view = renderShell('/dashboard');
      expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Ask Hiku' })).toBeNull();
      expect(document.body.textContent).not.toMatch(/Ask Hiku/);
      view.unmount();
      renderShell('/ask-hiku');
      expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
      expect(screen.queryByText('Chat page')).toBeNull();
      expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull();
      expect(hikuCalls).not.toHaveBeenCalled();
    });
  }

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
